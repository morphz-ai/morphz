use super::*;
use crate::orchestrator::context::cognitive_version::{pg as branch, writable, writable_index};

#[cfg(test)]
mod activation_tail_tests;

// Match only the takeover point read. New predicates must stay on the full
// query builder unless explicitly accounted for here.
fn activation_call_key(filter: &QueryFilter) -> Option<[&str; 4]> {
    let QueryFilter {
        context_id: Some(context),
        session_id: Some(session),
        topic: Some(topic),
        activation_id: Some(activation),
        latest_k: Some(1),
        main_conversation_only: false,
        main_presentation_only: false,
        lane_id: None,
        event_id: None,
        event_ids,
        excluded_event_ids,
        sequence: None,
        session_ids,
        include_context_wide: false,
        after_sequence: None,
        before_sequence: None,
        through_sequence: None,
        event_visibility_snapshot: None,
        start_time: None,
        end_time: None,
        actors,
        types,
        topics,
        excluded_topics,
        thread_id: None,
        root_turn_id: None,
        attempt_id: None,
        objective_id: None,
        top_k: None,
    } = filter
    else {
        return None;
    };
    if topic != "chat/assistant_call"
        || !event_ids.is_empty()
        || !excluded_event_ids.is_empty()
        || !session_ids.is_empty()
        || !actors.is_empty()
        || !types.is_empty()
        || !topics.is_empty()
        || !excluded_topics.is_empty()
    {
        return None;
    }
    Some([context, session, topic, activation])
}

fn event_from_row(row: PgRow) -> Result<Event, StoreError> {
    let payload = row.get::<JsonValue, _>("payload");
    Ok(Event {
        id: row.get("id"),
        sequence: u64::try_from(row.get::<i64, _>("sequence")).ok(),
        timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
        actor: row.get("actor"),
        event_type: row.get("type"),
        topic: row.get("topic"),
        payload: payload
            .as_object()
            .cloned()
            .ok_or("PostgreSQL Event payload 必须是 JSON object")?,
    })
}

#[async_trait::async_trait]
impl EventStore for PostgresStore {
    async fn prior_recall_end(
        &self,
        read: &crate::memory::PriorRecall<'_>,
    ) -> Result<Option<usize>, Box<dyn std::error::Error + Send + Sync>> {
        let end: Option<i64> = sqlx::query_scalar(
            "SELECT MAX((payload->'recall_page'->>'end')::bigint)
            FROM events e
            WHERE e.context_id=$1 AND e.thread_id=$2 AND e.root_turn_id=$3
              AND e.type='tool_output' AND e.topic='chat/tool_output'
              AND e.sequence<=$4 AND payload->'recall_page'->>'id'=$5
              AND (payload->'recall_page'->>'start')::bigint<=$6 AND (payload->'recall_page'->>'end')::bigint>=$7
              AND ($8::text IS NULL OR pg_visible_in_snapshot((e.xmin::text)::xid8, CAST($8::text AS pg_snapshot)))
              AND EXISTS(SELECT 1 FROM thread_activations a WHERE a.id=$9
                  AND a.session_id=e.session_id AND a.context_id=e.context_id AND a.root_turn_id=e.root_turn_id
                  AND payload->'thread_generation'=to_jsonb(a.generation))"
        )
            .bind(read.context)
            .bind(&read.route.thread_id)
            .bind(&read.route.root_turn_id)
            .bind(i64::try_from(read.through)?)
            .bind(read.reference)
            .bind(i64::try_from(read.offset)?)
            .bind(i64::try_from(read.end)?)
            .bind(read.visibility)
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
            r#"SELECT COUNT(*), COUNT(*) FILTER (WHERE payload->'calls' @> '[{"name":"context_tx"}]'::jsonb)
               FROM events WHERE context_id=$1 AND thread_id=$2
               AND type='runtime_control' AND topic='runtime/tool_calls_selected'
               AND session_id=$3 AND root_turn_id=$4
               AND payload->'thread_generation'=to_jsonb($5::bigint) AND sequence<=$6"#,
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
        crate::memory::recall_replies::postgres(&self.pool, read).await
    }

    async fn mind_source_sequences(
        &self,
        context_id: &str,
        ids: &[String],
        through: u64,
        visibility: Option<String>,
    ) -> Result<Vec<(String, u64)>, StoreError> {
        if ids.len() > 256 || ids.iter().any(|id| id.len() > 512) {
            return Err("Invalid PostgreSQL source reference page".into());
        }
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let rows=sqlx::query(
            "SELECT id,sequence FROM events
             WHERE id=ANY($1::text[]) AND context_id=$2 AND sequence <= $3
              AND ($4::text IS NULL OR pg_visible_in_snapshot((events.xmin::text)::xid8, CAST($4::text AS pg_snapshot)))
              AND ((type IN ('session_message','user_message') AND topic='chat/user_message') OR
                   (type='agent_call' AND topic='chat/reply') OR
                   (type='tool_output' AND topic='chat/tool_output' AND
                    COALESCE(payload->>'tool_name','') <> 'context_tx'))
             LIMIT 256",
        ).bind(ids).bind(context_id).bind(i64::try_from(through).unwrap_or(i64::MAX))
         .bind(visibility).fetch_all(&self.pool).await?;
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
        crate::memory::thread_cache::postgres(&self.pool, context, thread).await
    }

    async fn event_input_previews(
        &self,
        context: &str,
        ids: &[String],
    ) -> Result<Vec<(String, String)>, StoreError> {
        crate::memory::event_tail::input_previews!(sqlx::Postgres, &self.pool, context, ids, true)
    }
    async fn event_tail_checkpoint(
        &self,
    ) -> Result<crate::memory::event_tail::EventTailCursor, StoreError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await?;
        let transactions = sqlx::query_scalar::<_, String>(
            "SELECT CAST(pg_snapshot_xip(pg_current_snapshot()) AS TEXT) LIMIT 1025",
        )
        .fetch_all(&mut *tx)
        .await?;
        if transactions.len() > 1024 {
            return Err("Event snapshot exceeds transaction budget".into());
        }
        let sequence: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(sequence),0) FROM events")
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(crate::memory::event_tail::EventTailCursor {
            sequence: u64::try_from(sequence)?,
            transactions: transactions
                .into_iter()
                .map(|id| {
                    Ok(crate::memory::event_tail::PendingTransaction {
                        id: id.parse()?,
                        after: 0,
                    })
                })
                .collect::<Result<Vec<_>, StoreError>>()?,
        })
    }
    async fn read_event_tail_page(
        &self,
        cursor: &crate::memory::event_tail::EventTailCursor,
        limit: usize,
    ) -> Result<crate::memory::event_tail::EventTailPage, StoreError> {
        use crate::memory::event_tail::*;
        validate(cursor, limit)?;
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await?;
        let active = sqlx::query_scalar::<_, String>(
            "SELECT CAST(pg_snapshot_xip(pg_current_snapshot()) AS TEXT) LIMIT 1025",
        )
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|id| id.parse::<u64>())
        .collect::<Result<std::collections::HashSet<_>, _>>()?;
        if active.len() > 1024 {
            return Err("Event snapshot exceeds transaction budget".into());
        }
        let mut next = cursor.clone();
        for id in &active {
            if !next.transactions.iter().any(|t| t.id == *id) {
                next.transactions
                    .push(PendingTransaction { id: *id, after: 0 });
            }
        }
        if next.transactions.len() > 1024 {
            return Err("Event snapshot exceeds retained transaction budget".into());
        }
        let ready = next
            .transactions
            .iter()
            .position(|t| !active.contains(&t.id));
        let mut rows = if let Some(index) = ready {
            let pending = &next.transactions[index];
            sqlx::query("SELECT id,sequence FROM events WHERE append_xid=CAST(CAST($1 AS TEXT) AS xid8) AND sequence>$2 AND sequence<=$3 ORDER BY sequence LIMIT $4").bind(pending.id.to_string()).bind(i64::try_from(pending.after)?).bind(i64::try_from(cursor.sequence)?).bind((limit+1) as i64).fetch_all(&mut *tx).await?
        } else {
            sqlx::query(
                "SELECT id,sequence FROM events WHERE sequence>$1 ORDER BY sequence LIMIT $2",
            )
            .bind(i64::try_from(cursor.sequence)?)
            .bind((limit + 1) as i64)
            .fetch_all(&mut *tx)
            .await?
        };
        let more = rows.len() > limit;
        rows.truncate(limit);
        let mut records = Vec::new();
        for row in rows {
            let id: String = row.get("id");
            if id.len() > 512 {
                return Err("Event locator exceeds byte budget".into());
            }
            records.push(EventLocator {
                id,
                sequence: u64::try_from(row.get::<i64, _>("sequence"))?,
            });
        }
        if let Some(index) = ready {
            if more {
                next.transactions[index].after = records
                    .last()
                    .ok_or("Event locator page did not advance")?
                    .sequence;
            } else {
                next.transactions.remove(index);
            }
        } else if let Some(last) = records.last() {
            next.sequence = last.sequence;
        }
        tx.commit().await?;
        Ok(EventTailPage {
            records,
            next,
            has_more: ready.is_some() || more,
        })
    }

    fn subscribe_event_changes(&self) -> Result<tokio::sync::watch::Receiver<u64>, StoreError> {
        Ok(self.event_change_notify.subscribe())
    }
    async fn append(&self, event: Event) -> Result<(), StoreError> {
        self.append_batch(vec![EventAppend { event }]).await
    }

    async fn append_to_thread(&self, event: Event, thread_id: &str) -> Result<(), StoreError> {
        let mut tx = self.pool.begin().await?;
        append_event_in_tx(&mut tx, &event).await?;
        append_direct_thread_signal_in_tx(&mut tx, &event, thread_id).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn append_batch(&self, entries: Vec<EventAppend>) -> Result<(), StoreError> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        for entry in &entries {
            append_event_in_tx(&mut tx, &entry.event).await?;
        }
        tx.commit().await?;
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
        let mut query = sqlx::QueryBuilder::<sqlx::Postgres>::new(
            "SELECT DISTINCT COALESCE(session_id,payload->>'session_id') AS session_id FROM events WHERE COALESCE(context_id,payload->>'context_id')=",
        );
        query
            .push_bind(context_id)
            .push(" AND COALESCE(session_id,payload->>'session_id') IS NOT NULL AND id IN (");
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

    async fn query(&self, filter: QueryFilter) -> Result<Vec<Event>, StoreError> {
        let branch_context = filter
            .context_id
            .as_ref()
            .filter(|id| writable::is_branch(id))
            .cloned();
        if let Some([context, session, topic, activation]) = activation_call_key(&filter) {
            // OFFSET 0 prevents a generic plan from pushing the Session
            // predicates into the Activation seek and sorting a long Session.
            // Scope is still applied in PostgreSQL before the single-row limit.
            return sqlx::query(
                "SELECT sequence,id,timestamp,actor,type,topic,payload
                 FROM (SELECT sequence,id,timestamp,actor,type,topic,payload,context_id,session_id
                       FROM events WHERE activation_id=$4 AND topic=$3
                       ORDER BY sequence DESC OFFSET 0) AS scoped
                 WHERE context_id=$1 AND session_id=$2 ORDER BY sequence DESC LIMIT $5",
            )
            .bind(context)
            .bind(session)
            .bind(topic)
            .bind(activation)
            .bind(1_i64)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(event_from_row)
            .collect();
        }
        let forward_by_sequence = filter.after_sequence.is_some();
        let mut builder = QueryBuilder::<Postgres>::new(
            "SELECT sequence, id, timestamp, actor, type, topic, payload FROM events WHERE TRUE",
        );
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
            builder.push(" AND id = ").push_bind(event_id);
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
            builder
                .push(" AND sequence = ")
                .push_bind(i64::try_from(sequence).unwrap_or(i64::MAX));
        }
        if let Some(context_id) = filter.context_id {
            builder.push(" AND context_id = ").push_bind(context_id);
        }
        if let Some(session_id) = filter.session_id {
            builder.push(" AND session_id = ").push_bind(session_id);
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
        if let Some(after) = filter.after_sequence {
            builder
                .push(" AND sequence > ")
                .push_bind(i64::try_from(after).unwrap_or(i64::MAX));
        }
        if let Some(before) = filter.before_sequence {
            builder
                .push(" AND sequence < ")
                .push_bind(i64::try_from(before).unwrap_or(i64::MAX));
        }
        if let Some(through) = filter.through_sequence {
            builder
                .push(" AND sequence <= ")
                .push_bind(i64::try_from(through).unwrap_or(i64::MAX));
        }
        if let Some(snapshot) = filter.event_visibility_snapshot {
            builder.push(" AND pg_visible_in_snapshot((events.xmin::text)::xid8, CAST(");
            builder.push_bind(snapshot);
            builder.push(" AS pg_snapshot))");
        }
        if let Some(start) = filter.start_time {
            builder
                .push(" AND timestamp >= ")
                .push_bind(start.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        }
        if let Some(end) = filter.end_time {
            builder
                .push(" AND timestamp <= ")
                .push_bind(end.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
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
            for event_type in &filter.types {
                separated.push_bind(event_type);
            }
            builder.push(")");
        }
        if let Some(topic) = filter.topic {
            if topic != "*" {
                if let Some(prefix) = topic.strip_suffix("/*") {
                    builder
                        .push(" AND topic LIKE ")
                        .push_bind(format!("{prefix}/%"));
                } else {
                    builder.push(" AND topic = ").push_bind(topic);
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
                builder.push(" AND FALSE");
            } else if let Some(prefix) = topic.strip_suffix("/*") {
                builder
                    .push(" AND topic NOT LIKE ")
                    .push_bind(format!("{prefix}/%"));
            } else {
                builder.push(" AND topic != ").push_bind(topic);
            }
        }
        if let Some(thread_id) = filter.thread_id {
            builder.push(" AND thread_id = ").push_bind(thread_id);
        }
        if let Some(activation_id) = filter.activation_id {
            builder
                .push(" AND activation_id = ")
                .push_bind(activation_id);
        }
        if let Some(root_turn_id) = filter.root_turn_id {
            builder.push(" AND root_turn_id = ").push_bind(root_turn_id);
        }
        if let Some(attempt_id) = filter.attempt_id {
            builder
                .push(" AND payload->>'attempt_id' = ")
                .push_bind(attempt_id);
        }
        if let Some(objective_id) = filter.objective_id {
            builder.push(" AND objective_id = ").push_bind(objective_id);
        }
        let latest_k = filter.latest_k;
        if latest_k.is_some() {
            builder.push(" ORDER BY sequence DESC");
        } else if forward_by_sequence {
            builder.push(" ORDER BY sequence ASC");
        } else {
            builder.push(" ORDER BY timestamp ASC, sequence ASC");
        }
        if let Some(limit) = latest_k.or(filter.top_k) {
            builder
                .push(" LIMIT ")
                .push_bind(i64::try_from(limit).unwrap_or(i64::MAX));
        }
        let rows = builder.build().fetch_all(&self.pool).await?;
        let mut events = rows
            .into_iter()
            .map(event_from_row)
            .collect::<Result<Vec<_>, StoreError>>()?;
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
    ) -> Result<Option<Vec<Event>>, StoreError> {
        use crate::memory::prompt_cache_page::{postgres_query, Chunks};
        use futures_util::TryStreamExt;
        let mut read = read;
        let mut chunks = Chunks::default();
        loop {
            let mut query = postgres_query(read);
            let mut rows = query.build().fetch(&self.pool);
            while let Some(row) = rows.try_next().await? {
                if row.try_get::<i32, _>("fits")? == 0 {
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
                    timestamp: parse_time(row.try_get::<&str, _>("timestamp")?)?,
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
    ) -> Result<Vec<Event>, StoreError> {
        let pairs = crate::memory::thread_sources::pairs(thread_ids, topics);
        let limit = per_thread_limit.clamp(1, 129);
        let mut sources = crate::memory::thread_sources::Sources::new(limit);
        for batch in pairs.chunks(crate::memory::thread_sources::PAIR_BATCH) {
            let mut builder = postgres_thread_source_query(context_id, batch, event_type, limit);
            let rows = builder.build().fetch_all(&self.pool).await?;
            for row in rows {
                let sequence: i64 = row.get("sequence");
                let payload: JsonValue = row.get("payload");
                sources.insert(
                    row.get("thread_id"),
                    sequence,
                    Event {
                        id: row.get("id"),
                        sequence: u64::try_from(sequence).ok(),
                        timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                        actor: row.get("actor"),
                        event_type: row.get("type"),
                        topic: row.get("topic"),
                        payload: payload
                            .as_object()
                            .cloned()
                            .ok_or("PostgreSQL Event payload must be an object")?,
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
    ) -> Result<(), StoreError> {
        // Legacy payloads are source records. The mutable Event columns are a
        // query projection and are filled lazily once per inspected Thread so
        // a Dashboard poll never falls back to JSON/substring scans.
        //
        // Callers invoke this before every read, because a Thread that spans
        // the projection upgrade has both projected and legacy rows and a
        // non-empty query is therefore no evidence that the fill already ran.
        // Settle that common case with a keyed read so a poll never opens a
        // write transaction once the Thread has been filled.
        let filled = sqlx::query_scalar::<_, bool>(
            r#"SELECT EXISTS(
                 SELECT 1 FROM event_causal_projection_backfills
                 WHERE context_id = $1 AND session_id = $2 AND thread_id = $3 AND topic = $4
               )"#,
        )
        .bind(context_id)
        .bind(session_id)
        .bind(thread_id)
        .bind(topic)
        .fetch_one(&self.pool)
        .await?;
        if filled {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        let claimed = sqlx::query(
            r#"INSERT INTO event_causal_projection_backfills
               (context_id, session_id, thread_id, topic, completed_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT DO NOTHING"#,
        )
        .bind(context_id)
        .bind(session_id)
        .bind(thread_id)
        .bind(topic)
        .bind(now_text())
        .execute(&mut *tx)
        .await?;
        if claimed.rows_affected() == 0 {
            tx.rollback().await?;
            return Ok(());
        }
        sqlx::query(
            r#"UPDATE events
               SET thread_id = COALESCE(
                       thread_id,
                       payload->>'thread_id',
                       payload #>> '{route,thread_id}'
                   ),
                   activation_id = COALESCE(
                       activation_id,
                       payload->>'activation_id',
                       payload #>> '{route,activation_id}'
                   ),
                   root_turn_id = COALESCE(
                       root_turn_id,
                       payload->>'root_turn_id',
                       payload #>> '{route,root_turn_id}'
                   ),
                   objective_id = COALESCE(
                       objective_id,
                       payload->>'objective_id',
                       payload #>> '{route,objective_id}'
                   )
               WHERE context_id = $1 AND session_id = $2 AND topic = $3
                 AND thread_id IS NULL
                 AND COALESCE(
                       payload->>'thread_id',
                       payload #>> '{route,thread_id}'
                   ) = $4"#,
        )
        .bind(context_id)
        .bind(session_id)
        .bind(topic)
        .bind(thread_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn list_attention_acknowledgements(
        &self,
        context_id: &str,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, StoreError> {
        let rows = sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = $1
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
                    acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at"))?,
                })
            })
            .collect()
    }

    async fn get_attention_acknowledgement(
        &self,
        context_id: &str,
        key: &str,
    ) -> Result<Option<AttentionAcknowledgementRecord>, StoreError> {
        sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = $1 AND key = $2"#,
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
                acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at"))?,
            })
        })
        .transpose()
    }

    async fn list_attention_acknowledgements_bounded(
        &self,
        context_id: &str,
        limit: usize,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = $1
               ORDER BY acknowledged_at DESC, event_sequence DESC
               LIMIT $2"#,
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
                    acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at"))?,
                })
            })
            .collect()
    }

    async fn list_attention_acknowledgements_after(
        &self,
        context_id: &str,
        after_event_sequence: u64,
        limit: usize,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = $1 AND event_sequence > $2
               ORDER BY event_sequence, key
               LIMIT $3"#,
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
                    acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at"))?,
                })
            })
            .collect()
    }
}

pub(in crate::memory::postgres) fn pg_recall_kind(
    value: &str,
) -> Result<RecallDocumentKind, StoreError> {
    match value {
        "event" => Ok(RecallDocumentKind::Event),
        "frame" => Ok(RecallDocumentKind::Frame),
        other => Err(format!("未知 Recall document kind: {other}").into()),
    }
}

pub(in crate::memory::postgres) async fn postgres_recall_capability(
    pool: &PgPool,
) -> Result<RecallIndexCapability, StoreError> {
    let indexed = sqlx::query_scalar::<_, bool>(
        r#"SELECT EXISTS(
                    SELECT 1 FROM pg_indexes
                    WHERE indexname = 'idx_pg_recall_documents_terms'
                  )"#,
    )
    .fetch_one(pool)
    .await?;
    Ok(RecallIndexCapability {
        mode: if indexed {
            crate::memory::LexicalSearchMode::PostgresGinSegmented
        } else {
            crate::memory::LexicalSearchMode::ExactDocumentOnly
        },
        indexed,
        unicode_normalization: "nfkc+lowercase".to_string(),
        segmenter: crate::memory::RECALL_SEGMENTER.to_string(),
        detail: if indexed {
            "PostgreSQL GIN term-array index over whole Runtime-segmented documents".to_string()
        } else {
            "PostgreSQL Recall index unavailable; exact Recall document id only".to_string()
        },
    })
}

#[derive(Debug)]
pub(in crate::memory::postgres) struct PgRecallOutboxClaim {
    pub(in crate::memory::postgres) context_id: String,
    pub(in crate::memory::postgres) document_kind: RecallDocumentKind,
    pub(in crate::memory::postgres) document_id: String,
    pub(in crate::memory::postgres) generation: u64,
    pub(in crate::memory::postgres) document_json: JsonValue,
    pub(in crate::memory::postgres) claim_token: String,
}

pub(in crate::memory::postgres) async fn claim_pg_recall_outbox(
    pool: &PgPool,
    worker_id: &str,
    limit: usize,
) -> Result<Vec<PgRecallOutboxClaim>, StoreError> {
    let now = Utc::now();
    let now_text = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let lease_text =
        (now + chrono::Duration::seconds(30)).to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let mut tx = pool.begin().await?;
    let rows = sqlx::query(
        r#"SELECT context_id, document_kind, document_id, generation, document_json
           FROM recall_projection_outbox
           WHERE (status = 'pending' AND available_at <= $1)
              OR (status = 'processing' AND claim_expires_at <= $1)
           ORDER BY updated_at ASC, context_id, document_kind, document_id
           LIMIT $2
           FOR UPDATE SKIP LOCKED"#,
    )
    .bind(&now_text)
    .bind(i64::try_from(limit.clamp(1, 64))?)
    .fetch_all(&mut *tx)
    .await?;
    let mut claims = Vec::with_capacity(rows.len());
    for (index, row) in rows.into_iter().enumerate() {
        let context_id = row.get::<String, _>("context_id");
        let kind_text = row.get::<String, _>("document_kind");
        let document_id = row.get::<String, _>("document_id");
        let generation = u64::try_from(row.get::<i64, _>("generation"))?;
        let claim_token = format!("{worker_id}:{now_text}:{index}");
        sqlx::query(
            r#"UPDATE recall_projection_outbox
               SET status = 'processing', claimed_by = $1, claim_expires_at = $2, updated_at = $3
               WHERE context_id = $4 AND document_kind = $5 AND document_id = $6
                 AND generation = $7"#,
        )
        .bind(&claim_token)
        .bind(&lease_text)
        .bind(&now_text)
        .bind(&context_id)
        .bind(&kind_text)
        .bind(&document_id)
        .bind(i64::try_from(generation)?)
        .execute(&mut *tx)
        .await?;
        claims.push(PgRecallOutboxClaim {
            context_id,
            document_kind: pg_recall_kind(&kind_text)?,
            document_id,
            generation,
            document_json: row.get("document_json"),
            claim_token,
        });
    }
    tx.commit().await?;
    Ok(claims)
}

pub(in crate::memory::postgres) async fn materialize_pg_recall_claim(
    pool: &PgPool,
    claim: &PgRecallOutboxClaim,
) -> Result<Option<RecallDocument>, StoreError> {
    match claim.document_kind {
        RecallDocumentKind::Frame => Ok(Some(crate::memory::canonicalize_recall_document(
            serde_json::from_value(claim.document_json.clone())?,
        ))),
        RecallDocumentKind::Event => {
            let Some(row) = sqlx::query(
                r#"SELECT sequence, id, timestamp, actor, type, topic, payload
                   FROM events WHERE id = $1 AND context_id = $2"#,
            )
            .bind(&claim.document_id)
            .bind(&claim.context_id)
            .fetch_optional(pool)
            .await?
            else {
                return Ok(None);
            };
            let payload = row.get::<JsonValue, _>("payload");
            let event = Event {
                id: row.get("id"),
                sequence: u64::try_from(row.get::<i64, _>("sequence")).ok(),
                timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                actor: row.get("actor"),
                event_type: row.get("type"),
                topic: row.get("topic"),
                payload: payload
                    .as_object()
                    .cloned()
                    .ok_or("PostgreSQL Event payload 必须是 JSON object")?,
            };
            if !crate::memory::event_has_recall_value(&event) {
                return Ok(None);
            }
            let retired = claim
                .document_json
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

pub(in crate::memory::postgres) async fn finish_pg_recall_claim(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    claim: &PgRecallOutboxClaim,
    document: Option<&RecallDocument>,
) -> Result<bool, StoreError> {
    // Lock the exact generation before materializing it. A plain MVCC
    // `SELECT EXISTS` allowed a newer generation to be enqueued and projected
    // between this check and the document upsert; Frame documents deliberately
    // permit same-recency replacement, so that race could let the older worker
    // become the last writer. The row lock serializes generation replacement
    // with this finish transaction, matching SQLite's Writer boundary.
    let current = sqlx::query_scalar::<_, i64>(
        r#"SELECT 1::BIGINT FROM recall_projection_outbox
           WHERE context_id = $1 AND document_kind = $2 AND document_id = $3
             AND generation = $4 AND status = 'processing' AND claimed_by = $5
           FOR UPDATE"#,
    )
    .bind(&claim.context_id)
    .bind(claim.document_kind.as_str())
    .bind(&claim.document_id)
    .bind(i64::try_from(claim.generation)?)
    .bind(&claim.claim_token)
    .fetch_optional(&mut **tx)
    .await?
    .is_some();
    if !current {
        return Ok(false);
    }
    if let Some(document) = document {
        upsert_recall_document_in_tx(tx, document).await?;
    }
    sqlx::query(
        r#"DELETE FROM recall_projection_outbox
           WHERE context_id = $1 AND document_kind = $2 AND document_id = $3
             AND generation = $4 AND claimed_by = $5"#,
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
impl CognitiveClockStore for PostgresStore {
    async fn get_context_cognitive_clock(
        &self,
        context_id: &str,
    ) -> Result<ContextCognitiveClock, StoreError> {
        let row = sqlx::query(
            "SELECT tick, last_signal_batch_id, revision FROM context_cognitive_clocks WHERE context_id = $1",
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

pub(in crate::memory::postgres) fn push_postgres_recall_residency_exclusions<'a>(
    query: &mut QueryBuilder<'a, Postgres>,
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

pub(in crate::memory::postgres) fn push_postgres_recall_visibility_boundary<'a>(
    query: &mut QueryBuilder<'a, Postgres>,
    request: &'a RecallDocumentSearchRequest,
) -> Result<(), StoreError> {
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
    if let Some(snapshot) = &request.event_visibility_snapshot {
        query.push(
            " AND (d.document_kind <> 'event' OR (e.id IS NOT NULL AND pg_visible_in_snapshot((e.xmin::text)::xid8, CAST(",
        );
        query.push_bind(snapshot);
        query.push(" AS pg_snapshot))))");
    }
    Ok(())
}

#[async_trait::async_trait]
impl RecallProjectionStore for PostgresStore {
    async fn recall_index_capability(&self) -> Result<RecallIndexCapability, StoreError> {
        postgres_recall_capability(&self.pool).await
    }

    async fn search_recall_documents(
        &self,
        context_id: &str,
        normalized_query: &str,
        limit: usize,
    ) -> Result<Vec<RecallSearchHit>, StoreError> {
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
    ) -> Result<Vec<RecallSearchHit>, StoreError> {
        if request
            .start_time
            .zip(request.end_time)
            .is_some_and(|(start, end)| start >= end)
        {
            return Err("Recall start_time 必须早于 end_time".into());
        }
        let limit = request.limit.clamp(1, 100);
        let candidate_limit = (limit.saturating_mul(8)).clamp(64, 512);
        let capability = postgres_recall_capability(&self.pool).await?;
        // The index stores Runtime-segmented terms, so the query is segmented
        // the same way and matched whole. A quoted query asks for adjacency;
        // ordinary queries use web-search OR syntax to build a broad candidate
        // set, followed by backend-independent coverage ranking.
        let normalized_query = request
            .normalized_query
            .as_deref()
            .map(str::trim)
            .filter(|query| !query.is_empty());
        let (requested, phrase) = normalized_query
            .map(crate::memory::recall_phrase_request)
            .unwrap_or(("", false));
        let terms = crate::memory::segment_recall_terms(requested);
        let mut seen = std::collections::HashSet::new();
        let distinct_terms = terms
            .iter()
            .filter(|term| seen.insert(term.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        let term_keys =
            crate::memory::lexical::recall_term_keys(distinct_terms.iter().map(String::as_str));
        let segmented_query = terms.join(" ");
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
        let rows = if capability.indexed && !terms.is_empty() {
            let mut query = QueryBuilder::<Postgres>::new(
                r#"SELECT d.document_kind, d.document_id, d.revision, d.retired,
                          d.preview, d.searchable_text, "#,
            );
            query.push("d.updated_sequence, e.timestamp, CASE WHEN d.document_id = ");
            query.push_bind(normalized_query.unwrap_or_default());
            query.push(" THEN 1000000.0::double precision ELSE 1.0::double precision END AS score");
            query.push(
                r#" FROM recall_documents d
                   LEFT JOIN events e ON d.document_kind = 'event'
                    AND e.id = d.document_id AND e.context_id = d.context_id
                   WHERE d.context_id = "#,
            );
            query.push_bind(&request.context_id);
            query.push(" AND d.search_term_keys ");
            query.push(if phrase { " @> " } else { " && " });
            query.push_bind(&term_keys);
            if phrase {
                query.push(" AND strpos(' ' || d.searchable_text || ' ', ");
                query.push_bind(format!(" {segmented_query} "));
                query.push(") > 0");
            }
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
            push_postgres_recall_visibility_boundary(&mut query, &request)?;
            push_postgres_recall_residency_exclusions(&mut query, &request);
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
            let mut query = QueryBuilder::<Postgres>::new(
                r#"SELECT d.document_kind, d.document_id, d.revision, d.retired,
                          d.preview, d.searchable_text, d.updated_sequence, e.timestamp,
                          1.0::double precision AS score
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
            push_postgres_recall_visibility_boundary(&mut query, &request)?;
            push_postgres_recall_residency_exclusions(&mut query, &request);
            query.push(" ORDER BY d.updated_sequence DESC, d.document_id ASC LIMIT ");
            query.push_bind(i64::try_from(limit)?);
            query.build().fetch_all(&self.pool).await?
        } else {
            let normalized_query = normalized_query.unwrap_or_default();
            let mut query = QueryBuilder::<Postgres>::new(
                r#"SELECT d.document_kind, d.document_id, d.revision, d.retired, d.preview,
                          d.searchable_text, d.updated_sequence, e.timestamp,
                          CASE WHEN d.document_id = "#,
            );
            query.push_bind(normalized_query);
            query.push(
                r#" THEN 1000000.0 ELSE 1.0::double precision END AS score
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
            push_postgres_recall_visibility_boundary(&mut query, &request)?;
            push_postgres_recall_residency_exclusions(&mut query, &request);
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
                        document_kind: pg_recall_kind(&row.get::<String, _>("document_kind"))?,
                        document_id: row.get("document_id"),
                        revision: u64::try_from(row.get::<i64, _>("revision"))?,
                        retired: row.get("retired"),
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
                            .map(|timestamp| parse_time(&timestamp))
                            .transpose()?,
                    },
                })
            })
            .collect::<Result<Vec<_>, StoreError>>()?;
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
    ) -> Result<RecallIndexAudit, StoreError> {
        if documents
            .iter()
            .any(|document| document.context_id != context_id)
        {
            return Err("Recall rebuild document 属于错误的 Context".into());
        }
        let mut tx = self.pool.begin().await?;
        // The rebuild input was assembled before this transaction. Preserve
        // transactional Outbox intents committed after that snapshot so the
        // derived index converges to current Event/Mind state. Reapplying an
        // older intent is safe because document sequence and Outbox generation
        // fencing reject stale overwrites.
        sqlx::query("DELETE FROM recall_documents WHERE context_id = $1")
            .bind(context_id)
            .execute(&mut *tx)
            .await?;
        for document in documents {
            if writable_index::shared_doc(document) {
                continue;
            }
            upsert_recall_document_in_tx(&mut tx, document).await?;
        }
        tx.commit().await?;
        self.inspect_recall_index(context_id).await
    }

    async fn inspect_recall_index(&self, context_id: &str) -> Result<RecallIndexAudit, StoreError> {
        let rows = sqlx::query(
            r#"SELECT document_kind, COUNT(*) AS count
               FROM recall_documents WHERE context_id = $1 GROUP BY document_kind"#,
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
            capability: postgres_recall_capability(&self.pool).await?,
            event_documents,
            frame_documents,
        })
    }

    async fn project_recall_outbox_batch(
        &self,
        worker_id: &str,
        limit: usize,
    ) -> Result<RecallProjectionBatch, StoreError> {
        let claims = claim_pg_recall_outbox(&self.pool, worker_id, limit).await?;
        let mut result = RecallProjectionBatch {
            claimed: claims.len(),
            ..RecallProjectionBatch::default()
        };
        for claim in claims {
            match materialize_pg_recall_claim(&self.pool, &claim).await {
                Ok(document) => {
                    let mut tx = self.pool.begin().await?;
                    if finish_pg_recall_claim(&mut tx, &claim, document.as_ref()).await? {
                        if document.is_some() {
                            result.projected += 1;
                        } else {
                            result.skipped += 1;
                        }
                    } else {
                        result.skipped += 1;
                    }
                    tx.commit().await?;
                }
                Err(error) => {
                    let attempts = sqlx::query_scalar::<_, i64>(
                        r#"SELECT attempts FROM recall_projection_outbox
                           WHERE context_id = $1 AND document_kind = $2 AND document_id = $3
                             AND generation = $4 AND claimed_by = $5"#,
                    )
                    .bind(&claim.context_id)
                    .bind(claim.document_kind.as_str())
                    .bind(&claim.document_id)
                    .bind(i64::try_from(claim.generation)?)
                    .bind(&claim.claim_token)
                    .fetch_optional(&self.pool)
                    .await?
                    .unwrap_or(0);
                    let now = Utc::now();
                    let backoff_secs = 1_i64 << u32::try_from(attempts.clamp(0, 6))?;
                    sqlx::query(
                        r#"UPDATE recall_projection_outbox
                           SET status = 'pending', attempts = attempts + 1,
                               available_at = $1, claimed_by = NULL, claim_expires_at = NULL,
                               last_error = $2, updated_at = $3
                           WHERE context_id = $4 AND document_kind = $5 AND document_id = $6
                             AND generation = $7 AND claimed_by = $8"#,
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

pub(in crate::memory::postgres) fn postgres_thread_source_query<'a>(
    context_id: &'a str,
    pairs: &'a [(String, String)],
    event_type: &'a str,
    limit: usize,
) -> QueryBuilder<'a, Postgres> {
    let mut builder = QueryBuilder::<Postgres>::new("WITH selected_sources(thread_id,topic) AS (");
    builder.push_values(pairs, |mut row, (thread, topic)| {
        row.push_bind(thread.as_str()).push_bind(topic.as_str());
    });
    builder.push(") SELECT e.sequence,e.thread_id,e.id,e.timestamp,e.actor,e.type,e.topic,e.payload \
                FROM selected_sources AS selected CROSS JOIN LATERAL (\
                SELECT sequence,thread_id,id,timestamp,actor,type,topic,payload FROM events WHERE context_id = ")
                .push_bind(context_id)
                .push(" AND thread_id = selected.thread_id AND type = ").push_bind(event_type)
                .push(" AND topic = selected.topic ORDER BY sequence DESC LIMIT ").push_bind(limit.clamp(1,129) as i64)
                .push(") AS e");
    builder
}
