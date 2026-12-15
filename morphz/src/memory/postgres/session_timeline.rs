use super::*;
use crate::orchestrator::context::cognitive_version::{pg as branch, writable};

#[async_trait::async_trait]
impl crate::memory::SessionTimelineStore for PostgresStore {
    async fn lane_message_chunk(
        &self,
        session: &str,
        principal: Option<&str>,
        lane: &str,
        entry: &str,
        event: &str,
        offset: i64,
    ) -> Result<Option<crate::lane::MessageChunk>, Box<dyn std::error::Error + Send + Sync>> {
        if self.session_lane(session, principal, lane).await?.is_none() {
            return Err(crate::steering::conflict(
                "Lane is unavailable in this scope",
            ));
        }
        read_lane_chunk(&self.pool, session, lane, entry, event, offset).await
    }
    async fn session_event_sequence(
        &self,
        session_id: &str,
    ) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(sqlx::query_scalar::<_, i64>(
            "SELECT sequence FROM events WHERE session_id = $1 ORDER BY sequence DESC LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?
        .map(u64::try_from)
        .transpose()?)
    }
    async fn lane_root_route(
        &self,
        session_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<crate::lane::LaneRootRoute>, Box<dyn std::error::Error + Send + Sync>> {
        read_lane_root_route(&self.pool, session_id, root_turn_id).await
    }

    async fn query_scoped_session_timeline(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        scope: &crate::lane::TimelineScope,
        before: Option<&crate::memory::SessionTimelineCursor>,
        limit: usize,
        text_only: bool,
    ) -> Result<Vec<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        if let crate::lane::TimelineScope::Lane { id } = scope {
            if self
                .session_lane(session_id, principal_id, id)
                .await?
                .is_none()
            {
                return Err(crate::steering::conflict(
                    "Lane is unavailable in this Principal/Session scope",
                ));
            }
        }
        self.session_timeline_page(
            session_id,
            before,
            limit.clamp(1, crate::lane::MAX_PAGE_ROWS + 1),
            None,
            text_only,
            Some(scope),
        )
        .await
    }

    async fn session_lane(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        lane_id: &str,
    ) -> Result<Option<crate::lane::LaneDescriptor>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(read_lane_descriptors(
            &self.pool,
            session_id,
            principal_id,
            None,
            Some(lane_id),
            None,
            1,
        )
        .await?
        .pop())
    }

    async fn session_lanes(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        source_key: Option<&str>,
        before: Option<&crate::lane::LaneCursor>,
        limit: usize,
    ) -> Result<Vec<crate::lane::LaneDescriptor>, Box<dyn std::error::Error + Send + Sync>> {
        if let Some(key) = source_key {
            if key.is_empty() || key.len() > 512 {
                return Err("A bounded source key is required".into());
            }
        }
        read_lane_descriptors(
            &self.pool,
            session_id,
            principal_id,
            source_key,
            None,
            before,
            limit,
        )
        .await
    }

    async fn session_timeline_entry(
        &self,
        session_id: &str,
        entry_id: &str,
    ) -> Result<Option<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        Ok(self
            .session_timeline_page(session_id, None, 1, Some(entry_id), false, None)
            .await?
            .pop())
    }

    async fn query_session_timeline(
        &self,
        session_id: &str,
        before: Option<&crate::memory::SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        self.session_timeline_page(session_id, before, limit, None, false, None)
            .await
    }
    async fn query_session_text_timeline(
        &self,
        session_id: &str,
        before: Option<&crate::memory::SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        self.session_timeline_page(session_id, before, limit, None, true, None)
            .await
    }
}

pub(in crate::memory::postgres) fn session_timeline_page_statement(
    entry_id: bool,
    has_before: bool,
    text_only: bool,
) -> String {
    let statement = if entry_id {
        "SELECT t.entry_id, t.visible_at_micros, t.root_turn_id, t.attempt_id, \
                    t.display_kind, t.is_final, e.sequence AS event_sequence, e.id, \
                    e.timestamp, e.actor, e.type, e.topic, e.payload, \
                    r.sequence AS root_event_sequence, r.id AS root_event_id, \
                    r.timestamp AS root_timestamp, r.actor AS root_actor, \
                    r.type AS root_type, r.topic AS root_topic, r.payload AS root_payload \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id \
             WHERE t.session_id = $1 AND t.entry_id = $2 LIMIT $3"
    } else if has_before {
        "SELECT t.entry_id, t.visible_at_micros, t.root_turn_id, t.attempt_id, \
                    t.display_kind, t.is_final, e.sequence AS event_sequence, e.id, \
                    e.timestamp, e.actor, e.type, e.topic, e.payload, \
                    r.sequence AS root_event_sequence, r.id AS root_event_id, \
                    r.timestamp AS root_timestamp, r.actor AS root_actor, \
                    r.type AS root_type, r.topic AS root_topic, r.payload AS root_payload \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id \
             WHERE t.session_id = $1 AND \
               (t.visible_at_micros, t.entry_id) < ($2, $3) \
             ORDER BY t.visible_at_micros DESC, t.entry_id DESC LIMIT $4"
    } else {
        "SELECT t.entry_id, t.visible_at_micros, t.root_turn_id, t.attempt_id, \
                    t.display_kind, t.is_final, e.sequence AS event_sequence, e.id, \
                    e.timestamp, e.actor, e.type, e.topic, e.payload, \
                    r.sequence AS root_event_sequence, r.id AS root_event_id, \
                    r.timestamp AS root_timestamp, r.actor AS root_actor, \
                    r.type AS root_type, r.topic AS root_topic, r.payload AS root_payload \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id \
             WHERE t.session_id = $1 \
             ORDER BY t.visible_at_micros DESC, t.entry_id DESC LIMIT $2"
    };
    if text_only {
        let parent = if entry_id {
            "SELECT * FROM session_message_timeline WHERE NOT metadata_only AND session_id = $1 AND entry_id = $2 LIMIT $3"
        } else if has_before {
            "SELECT * FROM session_message_timeline WHERE NOT metadata_only AND session_id = $1 AND (visible_at_micros, entry_id) < ($2, $3) ORDER BY visible_at_micros DESC, entry_id DESC LIMIT $4"
        } else {
            "SELECT * FROM session_message_timeline WHERE NOT metadata_only AND session_id = $1 ORDER BY visible_at_micros DESC, entry_id DESC LIMIT $2"
        };
        // LIMIT belongs to the ordered parent seek, before payload joins.
        // Each related root is an independent exact read, never a Session scan.
        statement
            .replace("FROM session_message_timeline t", &format!("FROM ({parent}) t"))
            .replace("JOIN events e ON e.id = t.source_event_id",
                "JOIN LATERAL (SELECT * FROM events WHERE id = t.source_event_id LIMIT 1) e ON TRUE")
            .replace("LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id",
                "LEFT JOIN LATERAL (SELECT * FROM events WHERE id = t.root_turn_id AND session_id = t.session_id AND id <> e.id LIMIT 1) r ON TRUE")
    } else {
        statement.to_owned()
    }
}

impl PostgresStore {
    pub(in crate::memory::postgres) async fn session_timeline_page(
        &self,
        session_id: &str,
        before: Option<&crate::memory::SessionTimelineCursor>,
        limit: usize,
        entry_id: Option<&str>,
        text_only: bool,
        scope: Option<&crate::lane::TimelineScope>,
    ) -> Result<Vec<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        let limit = i64::try_from(limit.clamp(1, 1_000))?;
        let (limit, earlier_omitted) = if let Some(crate::lane::TimelineScope::Lane { id }) = scope
        {
            lane_page_budget(&self.pool, session_id, id, before, limit, text_only).await?
        } else {
            (limit, false)
        };
        if limit == 0 {
            return Ok(Vec::new());
        }
        let statement = if let Some(scope) = scope {
            if entry_id.is_some() {
                return Err("An exact entry read cannot also select a lane page".into());
            }
            crate::memory::lanes::scoped_timeline_statement(
                &session_timeline_page_statement(false, before.is_some(), false),
                before.is_some(),
                scope,
                true,
                text_only,
            )
        } else {
            session_timeline_page_statement(entry_id.is_some(), before.is_some(), text_only)
        };
        let mut query = sqlx::query(&statement).bind(session_id);
        if let Some(crate::lane::TimelineScope::Lane { id }) = scope {
            query = query.bind(id);
        }
        if let Some(entry_id) = entry_id {
            query = query.bind(entry_id);
        }
        if let Some(before) = before {
            query = query.bind(before.visible_at_micros).bind(&before.entry_id);
        }
        let rows = query.bind(limit).fetch_all(&self.pool).await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let micros = row.get::<i64, _>("visible_at_micros");
            let payload = row.get::<JsonValue, _>("payload");
            let root_event = row
                .get::<Option<String>, _>("root_event_id")
                .map(|id| {
                    let payload = row
                        .get::<Option<JsonValue>, _>("root_payload")
                        .ok_or("Missing timeline root payload")?;
                    Ok::<_, Box<dyn std::error::Error + Send + Sync>>(Event {
                        id,
                        sequence: row
                            .get::<Option<i64>, _>("root_event_sequence")
                            .and_then(|sequence| u64::try_from(sequence).ok()),
                        timestamp: parse_time(
                            &row.get::<Option<String>, _>("root_timestamp")
                                .ok_or("Missing timeline root timestamp")?,
                        )?,
                        actor: row
                            .get::<Option<String>, _>("root_actor")
                            .ok_or("Missing timeline root actor")?,
                        event_type: row
                            .get::<Option<String>, _>("root_type")
                            .ok_or("Missing timeline root type")?,
                        topic: row
                            .get::<Option<String>, _>("root_topic")
                            .ok_or("Missing timeline root topic")?,
                        payload: payload
                            .as_object()
                            .cloned()
                            .ok_or("Timeline root payload must be a JSON object")?,
                    })
                })
                .transpose()?;
            items.push(crate::memory::SessionTimelineItem {
                earlier_omitted: false,
                entry_id: row.get("entry_id"),
                visible_at: DateTime::<Utc>::from_timestamp_micros(micros)
                    .ok_or("Invalid Session timeline timestamp")?,
                visible_at_micros: micros,
                root_turn_id: row.get("root_turn_id"),
                attempt_id: row.get("attempt_id"),
                display_kind: row.get("display_kind"),
                final_event: row.get("is_final"),
                event: Event {
                    id: row.get("id"),
                    sequence: u64::try_from(row.get::<i64, _>("event_sequence")).ok(),
                    timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                    actor: row.get("actor"),
                    event_type: row.get("type"),
                    topic: row.get("topic"),
                    payload: payload
                        .as_object()
                        .cloned()
                        .ok_or("Event payload must be a JSON object")?,
                },
                root_event,
                input_event: None,
            });
        }
        items.reverse();
        if let Some(first) = items.first_mut() {
            first.earlier_omitted = earlier_omitted;
        }
        Ok(items)
    }
}

#[async_trait::async_trait]
impl SessionProjectionStore for PostgresStore {
    async fn delegation_projection(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> Result<Vec<Event>, Box<dyn std::error::Error + Send + Sync>> {
        use futures_util::TryStreamExt;
        // One complete live projection or explicit refusal. No lifetime
        // event scan and no success with a partially inherited Inbox.
        let mut rows=sqlx::query("SELECT p.event_sequence,e.id,e.timestamp,e.actor,e.type,e.topic,
            CASE WHEN octet_length(e.payload::text)<=8388608 THEN e.payload::text END AS body
            FROM session_projections p LEFT JOIN events e ON e.id=p.event_id AND e.session_id=p.session_id AND e.context_id=p.context_id
            WHERE p.context_id=$1 AND p.session_id=$2 ORDER BY p.event_sequence LIMIT 4097")
            .bind(context_id).bind(session_id).fetch(&self.pool);
        let mut out = Vec::new();
        let mut remaining = 16usize * 1024 * 1024;
        while let Some(row) = rows.try_next().await? {
            let body = row
                .try_get::<Option<String>, _>("body")?
                .ok_or("missing or oversized delegation observation")?;
            remaining = remaining
                .checked_sub(body.len())
                .ok_or("DELEGATION_CONTEXT_LIMIT_EXCEEDED: projection bytes")?;
            if out.len() == 4096 {
                return Err("DELEGATION_CONTEXT_LIMIT_EXCEEDED: projection rows".into());
            }
            out.push(Event {
                id: row.try_get("id")?,
                sequence: Some(row.try_get::<i64, _>("event_sequence")?.try_into()?),
                timestamp: parse_time(&row.try_get::<String, _>("timestamp")?)?,
                actor: row.try_get("actor")?,
                event_type: row.try_get("type")?,
                topic: row.try_get("topic")?,
                payload: serde_json::from_str(&body)?,
            });
        }
        drop(rows);
        if writable::is_branch(context_id) {
            branch::hydrate(&mut *self.pool.acquire().await?, context_id, &mut out).await?;
            if out
                .iter()
                .filter_map(|e| e.payload.get("text")?.as_str())
                .map(str::len)
                .sum::<usize>()
                > remaining
            {
                return Err("DELEGATION_CONTEXT_LIMIT_EXCEEDED: projection bytes".into());
            }
        }
        Ok(out)
    }
    async fn query_session_projections(
        &self,
        context_id: &str,
        session_ids: &[String],
        include_context_wide: bool,
    ) -> Result<Vec<Event>, StoreError> {
        let mut builder = QueryBuilder::<Postgres>::new(
            r#"SELECT projection.event_sequence AS sequence, e.id, e.timestamp,
                      e.actor, e.type, e.topic, e.payload
               FROM session_projections projection
               JOIN events e ON e.id = projection.event_id
               WHERE projection.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(" AND (");
        if include_context_wide {
            builder.push("projection.session_id IS NULL");
            if !session_ids.is_empty() {
                builder.push(" OR ");
            }
        }
        if !session_ids.is_empty() {
            builder.push("projection.session_id IN (");
            let mut separated = builder.separated(", ");
            for session_id in session_ids {
                separated.push_bind(session_id);
            }
            builder.push(")");
        } else if !include_context_wide {
            builder.push("FALSE");
        }
        builder.push(") ORDER BY projection.event_sequence ASC");
        let mut events = builder
            .build()
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| {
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
            .collect::<Result<Vec<_>, Box<dyn std::error::Error + Send + Sync>>>()?;
        if writable::is_branch(context_id) {
            branch::hydrate(&mut *self.pool.acquire().await?, context_id, &mut events).await?;
        }
        Ok(events)
    }

    async fn read_context_encoding_state_snapshot(
        &self,
        context_id: &str,
        session_ids: &[String],
        include_context_wide: bool,
        known_context_state_revision: Option<u64>,
    ) -> Result<ContextEncodingStateSnapshot, StoreError> {
        let known_revision_i64 = known_context_state_revision
            .map(i64::try_from)
            .transpose()?;
        let mut builder = QueryBuilder::<Postgres>::new(
            r#"SELECT snapshot.row_kind, snapshot.event_sequence,
                      snapshot.event_id, snapshot.event_timestamp,
                      snapshot.event_actor, snapshot.event_type,
                      snapshot.event_topic, snapshot.event_payload,
                      snapshot.mind_context_id, snapshot.mind_revision,
                      snapshot.mind_state_json, snapshot.mind_state_hash,
                      snapshot.mind_head_event_id, snapshot.mind_updated_at,
                      snapshot.event_visibility_snapshot
               FROM ("#,
        );
        builder.push(
            r#"SELECT 0 AS sort_key, 'mind'::TEXT AS row_kind,
                        NULL::BIGINT AS event_sequence,
                        NULL::TEXT AS event_id, NULL::TEXT AS event_timestamp,
                        NULL::TEXT AS event_actor, NULL::TEXT AS event_type,
                        NULL::TEXT AS event_topic, NULL::JSONB AS event_payload,
                        context_db.context_id AS mind_context_id,
                        runtime_head.revision AS mind_revision,
                        CASE WHEN runtime_head.revision = "#,
        );
        builder.push_bind(known_revision_i64);
        builder.push(
            r#" THEN NULL::JSONB ELSE jsonb_build_object(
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
                        ) END AS mind_state_json,
                        runtime_head.state_hash AS mind_state_hash,
                        runtime_head.head_event_id AS mind_head_event_id,
                        runtime_head.updated_at AS mind_updated_at,
                        NULL::TEXT AS event_visibility_snapshot
                 FROM contextdb_contexts context_db
                 JOIN contextdb_runtime_heads runtime_head
                   ON runtime_head.context_id = context_db.context_id
                 WHERE context_db.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(" AND context_db.schema_version = 1");
        builder.push(
            r#"
                 UNION ALL
                 SELECT 1 AS sort_key, 'event'::TEXT AS row_kind,
                        e.sequence AS event_sequence, e.id AS event_id,
                        e.timestamp AS event_timestamp, e.actor AS event_actor,
                        e.type AS event_type, e.topic AS event_topic,
                        e.payload AS event_payload,
                        NULL::TEXT AS mind_context_id,
                        NULL::BIGINT AS mind_revision,
                        NULL::JSONB AS mind_state_json,
                        NULL::TEXT AS mind_state_hash,
                        NULL::TEXT AS mind_head_event_id,
                        NULL::TEXT AS mind_updated_at,
                        NULL::TEXT AS event_visibility_snapshot
               FROM session_projections projection
               JOIN events e ON e.id = projection.event_id
               WHERE projection.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(" AND (");
        if include_context_wide {
            builder.push("projection.session_id IS NULL");
            if !session_ids.is_empty() {
                builder.push(" OR ");
            }
        }
        if !session_ids.is_empty() {
            builder.push("projection.session_id IN (");
            let mut separated = builder.separated(", ");
            for session_id in session_ids {
                separated.push_bind(session_id);
            }
            builder.push(")");
        } else if !include_context_wide {
            builder.push("FALSE");
        }
        builder.push(
            r#")
                 UNION ALL
                 SELECT 2 AS sort_key, 'frontier'::TEXT AS row_kind,
                        COALESCE(MAX(e.sequence), 0)::BIGINT AS event_sequence,
                        NULL::TEXT AS event_id, NULL::TEXT AS event_timestamp,
                        NULL::TEXT AS event_actor, NULL::TEXT AS event_type,
                        NULL::TEXT AS event_topic, NULL::JSONB AS event_payload,
                        NULL::TEXT AS mind_context_id,
                        NULL::BIGINT AS mind_revision,
                        NULL::JSONB AS mind_state_json,
                        NULL::TEXT AS mind_state_hash,
                        NULL::TEXT AS mind_head_event_id,
                        NULL::TEXT AS mind_updated_at,
                        pg_current_snapshot()::TEXT AS event_visibility_snapshot
                 FROM events e WHERE e.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(") snapshot ORDER BY snapshot.sort_key, snapshot.event_sequence ASC");
        let mut consistent = if writable::is_branch(context_id) {
            Some(branch::begin_read(&self.pool).await?)
        } else {
            None
        };
        let rows = if let Some(tx) = consistent.as_deref_mut() {
            builder.build().fetch_all(tx).await?
        } else {
            builder.build().fetch_all(&self.pool).await?
        };
        let mut context_state_head = None;
        let mut context_state = None;
        let mut events = Vec::with_capacity(rows.len().saturating_sub(2));
        let mut event_sequence_upper_bound = 0;
        let mut event_visibility_snapshot = None;
        for row in rows {
            match row.get::<String, _>("row_kind").as_str() {
                "mind" => {
                    let context_id = row
                        .get::<Option<String>, _>("mind_context_id")
                        .ok_or("Mind Projection snapshot 缺少 context_id")?;
                    let revision = u64::try_from(
                        row.get::<Option<i64>, _>("mind_revision")
                            .ok_or("Mind Projection snapshot 缺少 revision")?,
                    )?;
                    let updated_at = parse_time(
                        &row.get::<Option<String>, _>("mind_updated_at")
                            .ok_or("Mind Projection snapshot 缺少 updated_at")?,
                    )?;
                    let state_hash = row
                        .get::<Option<String>, _>("mind_state_hash")
                        .ok_or("Context state snapshot 缺少 state_hash")?;
                    let head_event_id: Option<String> = row.get("mind_head_event_id");
                    context_state_head = Some(ContextStateHead {
                        context_id: context_id.clone(),
                        revision,
                        state_hash: state_hash.clone(),
                        head_event_id: head_event_id.clone(),
                        updated_at,
                    });
                    if let Some(value) = row.get::<Option<JsonValue>, _>("mind_state_json") {
                        context_state = if writable::is_branch(&context_id) {
                            branch::decode_branch(
                                consistent.as_deref_mut().ok_or("fork read view missing")?,
                                &context_id,
                                value,
                                context_state_head.as_ref().ok_or("missing branch head")?,
                            )
                            .await?
                        } else {
                            self.context_db.decode_context_state_snapshot_value(value)?
                        };
                    }
                }
                "event" => events.push(Event {
                    id: row
                        .get::<Option<String>, _>("event_id")
                        .ok_or("Context Encoding snapshot Event 缺少 id")?,
                    sequence: Some(u64::try_from(
                        row.get::<Option<i64>, _>("event_sequence")
                            .ok_or("Context Encoding snapshot Event 缺少 sequence")?,
                    )?),
                    timestamp: parse_time(
                        &row.get::<Option<String>, _>("event_timestamp")
                            .ok_or("Context Encoding snapshot Event 缺少 timestamp")?,
                    )?,
                    actor: row
                        .get::<Option<String>, _>("event_actor")
                        .ok_or("Context Encoding snapshot Event 缺少 actor")?,
                    event_type: row
                        .get::<Option<String>, _>("event_type")
                        .ok_or("Context Encoding snapshot Event 缺少 type")?,
                    topic: row
                        .get::<Option<String>, _>("event_topic")
                        .ok_or("Context Encoding snapshot Event 缺少 topic")?,
                    payload: serde_json::from_value(
                        row.get::<Option<JsonValue>, _>("event_payload")
                            .ok_or("Context Encoding snapshot Event 缺少 payload")?,
                    )?,
                }),
                "frontier" => {
                    event_sequence_upper_bound = u64::try_from(
                        row.get::<Option<i64>, _>("event_sequence")
                            .ok_or("Context Encoding snapshot 缺少 Event frontier")?,
                    )?;
                    event_visibility_snapshot = row.get("event_visibility_snapshot");
                }
                other => {
                    return Err(format!("未知 Context Encoding snapshot row kind '{other}'").into())
                }
            }
        }
        if let Some(mut tx) = consistent.take() {
            branch::hydrate(&mut tx, context_id, &mut events).await?;
            tx.commit().await?;
        }
        crate::context_store::ensure_context_head_matches_state(
            context_state_head.as_ref(),
            context_state.as_ref(),
        )?;
        if context_state.is_none()
            && context_state_head
                .as_ref()
                .is_some_and(|head| Some(head.revision) != known_context_state_revision)
        {
            return Err(
                "ContextStore encoding state snapshot omitted a non-matching state payload".into(),
            );
        }
        Ok(ContextEncodingStateSnapshot {
            context_state_head,
            context_state,
            events,
            event_sequence_upper_bound,
            event_visibility_snapshot,
        })
    }
}
