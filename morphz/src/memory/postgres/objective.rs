use super::*;

pub(in crate::memory::postgres) const OBJECTIVE_SELECT: &str = r#"SELECT model_alias, reasoning_effort, id, agent_id, context_id,
    coordinator_session_id, delivery_session_id, parent_objective_id, source_event_id,
    initiating_principal_id, stated_objective, revision, generation, status, status_reason, wait_condition_json, completion_intent_json, active_evaluation_id,
    evaluation_lease_expires_at, continuation_sequence, token_budget, tokens_used,
    time_used_seconds, created_at, updated_at
    FROM objectives"#;

pub(super) async fn validate_new_objective(
    store: &PostgresStore,
    objective: &NewObjective,
) -> Result<(String, Option<i64>), StoreError> {
    let stated_objective = validate_stated_objective(&objective.stated_objective)?.to_string();
    let context_agent =
        sqlx::query_scalar::<_, String>("SELECT agent_id FROM cognitive_contexts WHERE id = $1")
            .bind(&objective.context_id)
            .fetch_optional(&store.pool)
            .await?
            .ok_or_else(|| format!("Objective Context '{}' 不存在", objective.context_id))?;
    let coordinator = sqlx::query("SELECT agent_id, context_id FROM sessions WHERE id = $1")
        .bind(&objective.coordinator_session_id)
        .fetch_optional(&store.pool)
        .await?
        .ok_or_else(|| {
            format!(
                "Objective 协调 Session '{}' 不存在",
                objective.coordinator_session_id
            )
        })?;
    let delivery = sqlx::query("SELECT agent_id, context_id FROM sessions WHERE id = $1")
        .bind(&objective.delivery_session_id)
        .fetch_optional(&store.pool)
        .await?
        .ok_or_else(|| {
            format!(
                "Objective 交付 Session '{}' 不存在",
                objective.delivery_session_id
            )
        })?;
    if context_agent != objective.agent_id
        || coordinator.get::<String, _>("agent_id") != objective.agent_id
        || delivery.get::<String, _>("agent_id") != objective.agent_id
        || coordinator.get::<String, _>("context_id") != objective.context_id
        || delivery.get::<String, _>("context_id") != objective.context_id
    {
        return Err("Objective 的 Agent/Context/Session 路由不一致".into());
    }
    if let Some(parent_id) = objective.parent_objective_id.as_deref() {
        let parent_agent =
            sqlx::query_scalar::<_, String>("SELECT agent_id FROM objectives WHERE id = $1")
                .bind(parent_id)
                .fetch_optional(&store.pool)
                .await?
                .ok_or_else(|| format!("父 Objective '{parent_id}' 不存在"))?;
        if parent_agent != objective.agent_id {
            return Err(format!(
                "父 Objective '{parent_id}' 属于 Agent '{parent_agent}'，不能挂到 Agent '{}'",
                objective.agent_id
            )
            .into());
        }
    }
    Ok((
        stated_objective,
        objective.token_budget.map(i64::try_from).transpose()?,
    ))
}

pub(super) async fn insert_new_objective_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    objective: &NewObjective,
    stated_objective: &str,
    token_budget: Option<i64>,
) -> Result<(), StoreError> {
    let now = now_text();
    sqlx::query(
        r#"INSERT INTO objectives
           (model_alias, reasoning_effort, id, agent_id, context_id, coordinator_session_id, delivery_session_id,
            parent_objective_id, source_event_id, initiating_principal_id, stated_objective, revision, status,
            wait_condition_json, active_evaluation_id, evaluation_lease_expires_at,
            continuation_sequence, token_budget, tokens_used, time_used_seconds,
            created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, 'active',
                   NULL, NULL, NULL, 0, $12, 0, 0, $13, $13)"#,
    )
    .bind(&objective.model_alias)
    .bind(&objective.reasoning_effort)
    .bind(&objective.id)
    .bind(&objective.agent_id)
    .bind(&objective.context_id)
    .bind(&objective.coordinator_session_id)
    .bind(&objective.delivery_session_id)
    .bind(&objective.parent_objective_id)
    .bind(&objective.source_event_id)
    .bind(&objective.initiating_principal_id)
    .bind(stated_objective)
    .bind(token_budget)
    .bind(&now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(in crate::memory::postgres) async fn objective_wait_dependency_generation_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    kind: SchedulerDependencyKind,
    dependency_id: &str,
    fallback_generation: u64,
) -> Result<u64, StoreError> {
    if kind != SchedulerDependencyKind::ThreadGroup {
        return Ok(fallback_generation.max(1));
    }
    let generation =
        sqlx::query_scalar::<_, i64>("SELECT generation FROM thread_groups WHERE id = $1")
            .bind(dependency_id)
            .fetch_optional(&mut **tx)
            .await?
            .unwrap_or(1);
    Ok(u64::try_from(generation)?)
}

pub(in crate::memory::postgres) async fn insert_objective_wait_dependency_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    objective_id: &str,
    objective_generation: u64,
    wait: &ObjectiveWaitCondition,
    fallback_dependency_generation: u64,
    now: &str,
    provenance: ObjectiveWaitProvenance<'_>,
) -> Result<(), StoreError> {
    let (kind, dependency_id) = objective_wait_dependency_key(wait);
    let dependency_generation = objective_wait_dependency_generation_in_tx(
        tx,
        kind,
        &dependency_id,
        fallback_dependency_generation,
    )
    .await?;
    let id = stable_scheduler_dependency_id(
        SchedulerDependencyOwnerKind::Objective,
        objective_id,
        objective_generation,
        kind,
        &dependency_id,
        dependency_generation,
    );
    sqlx::query(
        r#"INSERT INTO scheduler_dependencies
           (id, owner_kind, owner_id, owner_generation,
            dependency_kind, dependency_id, dependency_generation,
            required, status, metadata_json, created_at, updated_at)
           VALUES ($1, 'objective', $2, $3, $4, $5, $6,
                   TRUE, 'pending', $7, $8, $8)
           ON CONFLICT(id) DO NOTHING"#,
    )
    .bind(id)
    .bind(objective_id)
    .bind(i64::try_from(objective_generation)?)
    .bind(kind.as_str())
    .bind(dependency_id)
    .bind(i64::try_from(dependency_generation)?)
    .bind(serde_json::json!({"source": provenance.source, "wait": wait, "cause_event_id": provenance.cause_event_id}))
    .bind(now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(in crate::memory::postgres) async fn cancel_objective_wait_dependencies_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    objective_id: &str,
    objective_generation: u64,
    now: &str,
) -> Result<(), StoreError> {
    sqlx::query(
        r#"UPDATE scheduler_dependencies
           SET status = 'cancelled', updated_at = $1
           WHERE owner_kind = 'objective' AND owner_id = $2
             AND owner_generation = $3 AND status = 'pending'"#,
    )
    .bind(now)
    .bind(objective_id)
    .bind(i64::try_from(objective_generation)?)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[async_trait::async_trait]
impl ObjectiveStore for PostgresStore {
    async fn count_context_objectives_by_status(
        &self,
        context_id: &str,
    ) -> Result<std::collections::BTreeMap<String, u64>, Box<dyn std::error::Error + Send + Sync>>
    {
        let mut query = sqlx::QueryBuilder::<sqlx::Postgres>::new(
            "SELECT status,COUNT(*) AS count FROM objectives WHERE context_id=",
        );
        query.push_bind(context_id).push(" GROUP BY status LIMIT 7");
        let rows = query.build().fetch_all(&self.pool).await?;
        if rows.len() > 6
            || rows.iter().any(|row| {
                !matches!(
                    row.get::<String, _>("status").as_str(),
                    "active" | "paused" | "blocked" | "completed" | "cancelled" | "failed"
                )
            })
        {
            return Err("Objective status aggregate contains an invalid status".into());
        }
        rows.iter()
            .map(|row| {
                Ok((
                    row.get::<String, _>("status"),
                    u64::try_from(row.get::<i64, _>("count"))?,
                ))
            })
            .collect()
    }

    async fn create_objective(
        &self,
        objective: NewObjective,
    ) -> Result<ObjectiveRecord, StoreError> {
        let (stated_objective, token_budget) = validate_new_objective(self, &objective).await?;
        let mut tx = self.pool.begin().await?;
        insert_new_objective_in_tx(&mut tx, &objective, &stated_objective, token_budget).await?;
        tx.commit().await?;
        self.get_objective(&objective.id)
            .await?
            .ok_or_else(|| "Objective 创建后无法读取".into())
    }

    async fn create_objective_with_events(
        &self,
        objective: NewObjective,
        events: Vec<Event>,
    ) -> Result<ObjectiveRecord, StoreError> {
        let (stated_objective, token_budget) = validate_new_objective(self, &objective).await?;
        let mut tx = self.pool.begin().await?;
        insert_new_objective_in_tx(&mut tx, &objective, &stated_objective, token_budget).await?;
        for event in &events {
            append_event_in_tx(&mut tx, event).await?;
        }
        tx.commit().await?;
        self.get_objective(&objective.id)
            .await?
            .ok_or_else(|| "Objective 与初始化事件提交后无法读取".into())
    }

    async fn get_objective_preview(
        &self,
        id: &str,
    ) -> Result<Option<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut q = sqlx::QueryBuilder::<sqlx::Postgres>::new("SELECT ");
        q.push(crate::memory::activity_page::metadata_columns(
            crate::memory::activity_page::ActivityCollection::Objectives,
            true,
        ))
        .push(" FROM objectives source WHERE source.id=")
        .push_bind(id.to_owned());
        q.build()
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(objective_from_row)
            .transpose()
    }
    async fn get_objective(&self, id: &str) -> Result<Option<ObjectiveRecord>, StoreError> {
        sqlx::query(&format!("{OBJECTIVE_SELECT} WHERE id = $1"))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(objective_from_row)
            .transpose()
    }

    async fn list_objectives_by_ids(
        &self,
        context_id: &str,
        objective_ids: &[String],
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        let mut records = Vec::new();
        for objective_ids in objective_ids.chunks(500) {
            let mut query = QueryBuilder::<Postgres>::new(OBJECTIVE_SELECT);
            query.push(" WHERE context_id = ").push_bind(context_id);
            query.push(" AND id IN (");
            {
                let mut values = query.separated(", ");
                for objective_id in objective_ids {
                    values.push_bind(objective_id);
                }
            }
            query.push(") ORDER BY updated_at DESC, id");
            records.extend(
                query
                    .build()
                    .fetch_all(&self.pool)
                    .await?
                    .iter()
                    .map(objective_from_row)
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        records.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(records)
    }

    async fn list_context_objectives(
        &self,
        context_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        let sql = if include_terminal {
            format!("{OBJECTIVE_SELECT} WHERE context_id = $1 ORDER BY updated_at DESC")
        } else {
            format!(
                "{OBJECTIVE_SELECT} WHERE context_id = $1 AND status IN ('active', 'paused', 'blocked') ORDER BY updated_at DESC"
            )
        };
        let rows = sqlx::query(&sql)
            .bind(context_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn list_session_objectives(
        &self,
        context_id: &str,
        session_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        let lifecycle = if include_terminal {
            ""
        } else {
            " AND status IN ('active', 'paused', 'blocked')"
        };
        let rows = sqlx::query(&format!(
            "{OBJECTIVE_SELECT} WHERE context_id = $1 AND (coordinator_session_id = $2 OR delivery_session_id = $2){lifecycle} ORDER BY updated_at DESC"
        ))
        .bind(context_id)
        .bind(session_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn list_context_objectives_bounded(
        &self,
        context_id: &str,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let predicate = if include_terminal {
            "context_id = $1"
        } else {
            "context_id = $1 AND status IN ('active', 'paused', 'blocked')"
        };
        let rows = sqlx::query(&format!(
            "{OBJECTIVE_SELECT} WHERE {predicate} ORDER BY updated_at DESC, id LIMIT $2"
        ))
        .bind(context_id)
        .bind(i64::try_from(limit)?)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn count_context_objective_readiness(
        &self,
        context_id: &str,
        now: DateTime<Utc>,
    ) -> Result<ObjectiveReadinessCounts, StoreError> {
        let now = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let row = sqlx::query(
            r#"SELECT
                 COUNT(*) AS live_objectives,
                 COALESCE(SUM(CASE WHEN objective.status = 'active'
                   AND NOT (
                     objective.active_evaluation_id IS NOT NULL
                     AND (objective.evaluation_lease_expires_at IS NULL
                       OR objective.evaluation_lease_expires_at > $1)
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM scheduler_dependencies dependency
                     WHERE dependency.owner_kind = 'objective'
                       AND dependency.owner_id = objective.id
                       AND dependency.owner_generation = objective.generation
                       AND dependency.required = TRUE
                       AND dependency.status = 'pending'
                   ) THEN 1 ELSE 0 END), 0) AS runnable_objectives,
                 COALESCE(SUM(CASE WHEN objective.status = 'active' AND (
                   (objective.active_evaluation_id IS NOT NULL
                    AND (objective.evaluation_lease_expires_at IS NULL
                      OR objective.evaluation_lease_expires_at > $1))
                   OR EXISTS (
                     SELECT 1 FROM scheduler_dependencies dependency
                     WHERE dependency.owner_kind = 'objective'
                       AND dependency.owner_id = objective.id
                       AND dependency.owner_generation = objective.generation
                       AND dependency.required = TRUE
                       AND dependency.status = 'pending'
                   )
                 ) THEN 1 ELSE 0 END), 0) AS waiting_objectives
               FROM objectives objective
               WHERE objective.context_id = $2
                 AND objective.status IN ('active', 'paused', 'blocked')"#,
        )
        .bind(now)
        .bind(context_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(ObjectiveReadinessCounts {
            live_objectives: usize::try_from(row.get::<i64, _>("live_objectives"))?,
            runnable_objectives: usize::try_from(row.get::<i64, _>("runnable_objectives"))?,
            waiting_objectives: usize::try_from(row.get::<i64, _>("waiting_objectives"))?,
        })
    }

    async fn list_recoverable_objectives(&self) -> Result<Vec<ObjectiveRecord>, StoreError> {
        let rows = sqlx::query(&format!(
            "{OBJECTIVE_SELECT} WHERE status IN ('active', 'paused', 'blocked') OR active_evaluation_id IS NOT NULL ORDER BY updated_at"
        ))
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn list_recoverable_objectives_bounded(
        &self,
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(&format!(
            "{OBJECTIVE_SELECT} WHERE status IN ('active', 'paused', 'blocked') OR active_evaluation_id IS NOT NULL ORDER BY updated_at DESC LIMIT $1"
        ))
        .bind(i64::try_from(limit)?)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn list_recoverable_objectives_for_contexts(
        &self,
        context_ids: &[String],
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        if context_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut query: QueryBuilder<'_, Postgres> = QueryBuilder::new(OBJECTIVE_SELECT);
        query.push(
            " WHERE (status IN ('active', 'paused', 'blocked') OR active_evaluation_id IS NOT NULL) AND context_id IN (",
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
            .map(objective_from_row)
            .collect()
    }

    async fn list_recoverable_objectives_page(
        &self,
        after: Option<&ObjectiveRecoveryCursor>,
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut query: QueryBuilder<'_, Postgres> = QueryBuilder::new(OBJECTIVE_SELECT);
        query.push(
            " WHERE (status IN ('active', 'paused', 'blocked') OR active_evaluation_id IS NOT NULL)",
        );
        if let Some(after) = after {
            let created_at = after
                .created_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
            query
                .push(" AND (created_at > ")
                .push_bind(created_at.clone())
                .push(" OR (created_at = ")
                .push_bind(created_at)
                .push(" AND id > ")
                .push_bind(after.id.clone())
                .push("))");
        }
        query
            .push(" ORDER BY created_at, id LIMIT ")
            .push_bind(i64::try_from(limit)?);
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(objective_from_row)
            .collect()
    }

    async fn edit_objective(
        &self,
        id: &str,
        expected_revision: u64,
        stated_objective: &str,
    ) -> Result<ObjectiveMutation, StoreError> {
        let stated_objective = validate_stated_objective(stated_objective)?;
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        if current.status.is_terminal() {
            return Err(format!("终态 Objective '{id}' 不能再修改目标").into());
        }
        let result = sqlx::query(
            r#"UPDATE objectives SET stated_objective = $1,
               completion_intent_json = NULL,
               revision = revision + 1, updated_at = $2
               WHERE id = $3 AND revision = $4"#,
        )
        .bind(stated_objective)
        .bind(now_text())
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective 更新后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn amend_objective_with_signal(
        &self,
        id: &str,
        expected_revision: u64,
        stated_objective: &str,
        event: &Event,
        thread: &NewThread,
    ) -> Result<ObjectiveMutation, StoreError> {
        let stated_objective = validate_stated_objective(stated_objective)?;
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        if current.status.is_terminal() {
            return Err(format!("终态 Objective '{id}' 不能再修改目标").into());
        }
        let expected_root =
            crate::memory::objective_primary_execution_root_id(id, current.generation);
        if event.payload.get("context_id").and_then(JsonValue::as_str)
            != Some(current.context_id.as_str())
            || event.payload.get("session_id").and_then(JsonValue::as_str)
                != Some(current.coordinator_session_id.as_str())
            || event
                .payload
                .get("objective_id")
                .and_then(JsonValue::as_str)
                != Some(id)
            || event
                .payload
                .get("objective_generation")
                .and_then(JsonValue::as_u64)
                != Some(current.generation)
            || event
                .payload
                .get("objective_revision")
                .and_then(JsonValue::as_u64)
                != Some(expected_revision.saturating_add(1))
            || event
                .payload
                .get("root_turn_id")
                .and_then(JsonValue::as_str)
                != Some(expected_root.as_str())
            || thread.root_turn_id != expected_root
            || thread.context_id != current.context_id
            || thread.session_id != current.coordinator_session_id
        {
            return Err(format!("Objective '{id}' amendment Event 路由不一致").into());
        }
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            r#"UPDATE objectives SET stated_objective = $1,
               completion_intent_json = NULL,
               revision = revision + 1, updated_at = $2
               WHERE id = $3 AND revision = $4
                 AND status NOT IN ('completed', 'failed', 'cancelled')"#,
        )
        .bind(stated_objective)
        .bind(now_text())
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(match self.get_objective(id).await? {
                Some(current) => ObjectiveMutation::Conflict { current },
                None => ObjectiveMutation::NotFound,
            });
        }
        let thread = thread::ensure_thread_in_tx(&mut tx, thread).await?;
        append_event_in_tx(&mut tx, event).await?;
        append_direct_thread_signal_in_tx(&mut tx, event, &thread.id).await?;
        tx.commit().await?;
        Ok(ObjectiveMutation::Updated(
            self.get_objective(id)
                .await?
                .ok_or("Objective amendment + Signal 提交后无法读取")?,
        ))
    }

    async fn update_objective_state(
        &self,
        id: &str,
        expected_revision: u64,
        status: ObjectiveStatus,
        wait_condition: Option<ObjectiveWaitCondition>,
        reason: Option<&str>,
        cause_event_id: Option<&str>,
    ) -> Result<ObjectiveMutation, StoreError> {
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        if !current.status.can_transition_to(status) {
            return Err(format!(
                "Objective '{id}' 不允许从 '{}' 迁移到 '{}'",
                current.status.as_str(),
                status.as_str()
            )
            .into());
        }
        if status != ObjectiveStatus::Active && wait_condition.is_some() {
            return Err("只有 active Objective 可以携带等待条件".into());
        }
        let wait_condition_json = wait_condition
            .as_ref()
            .map(serde_json::to_value)
            .transpose()?;
        let resume_new_generation =
            current.status != ObjectiveStatus::Active && status == ObjectiveStatus::Active;
        let next_generation = current.generation + u64::from(resume_new_generation);
        let mut wait_changed = resume_new_generation
            || current.status != status
            || current.wait_condition != wait_condition;
        let now = now_text();
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            r#"UPDATE objectives
               SET status = $1, status_reason = $2, wait_condition_json = $3,
                   completion_intent_json = NULL,
                   generation = generation + $4,
                   revision = revision + 1, updated_at = $5
               WHERE id = $6 AND revision = $7"#,
        )
        .bind(status.as_str())
        .bind(reason)
        .bind(wait_condition_json)
        .bind(if resume_new_generation { 1_i64 } else { 0_i64 })
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() == 1 {
            // The Objective row lock held by the successful CAS serializes
            // cause replacement with other state transitions.
            if !wait_changed
                && status == ObjectiveStatus::Active
                && matches!(
                    wait_condition,
                    Some(ObjectiveWaitCondition::ResourceAvailable { .. })
                )
            {
                if let Some(wait) = wait_condition.as_ref() {
                    let (kind, dependency_id) = objective_wait_dependency_key(wait);
                    let metadata: Option<serde_json::Value> = sqlx::query_scalar(
                        "SELECT metadata_json FROM scheduler_dependencies WHERE owner_kind = 'objective' AND owner_id = $1 AND owner_generation = $2 AND dependency_kind = $3 AND dependency_id = $4 AND required = TRUE AND status = 'pending' ORDER BY dependency_generation DESC LIMIT 1",
                    ).bind(id).bind(i64::try_from(current.generation)?)
                        .bind(kind.as_str()).bind(dependency_id).fetch_optional(&mut *tx).await?;
                    wait_changed = metadata
                        .as_ref()
                        .and_then(|value| value.get("cause_event_id"))
                        .and_then(serde_json::Value::as_str)
                        != cause_event_id;
                }
            }
            if status != ObjectiveStatus::Active {
                sqlx::query(
                    r#"UPDATE schedules
                       SET status = 'cancelled', revision = revision + 1, updated_at = $1
                       WHERE status IN ('queued', 'paused')
                         AND thread_id IN (
                           SELECT id FROM threads
                           WHERE supervisor_kind = 'objective'
                             AND supervisor_id = $2
                             AND supervision_generation = $3
                         )"#,
                )
                .bind(&now)
                .bind(id)
                .bind(i64::try_from(current.generation)?)
                .execute(&mut *tx)
                .await?;
            }
            if wait_changed
                && !(status == ObjectiveStatus::Active
                    && !resume_new_generation
                    && user_input::has_pending_question(&mut tx, id, current.generation).await?)
                && !(status == ObjectiveStatus::Active
                    && user_input::is_consumed_reply_in_tx(
                        &mut tx,
                        id,
                        current.generation,
                        cause_event_id,
                    )
                    .await?)
            {
                cancel_objective_wait_dependencies_in_tx(&mut tx, id, current.generation, &now)
                    .await?;
                if status != ObjectiveStatus::Paused {
                    user_input::cancel_objective_questions(&mut tx, id, current.generation, &now)
                        .await?;
                }
            }
            if wait_changed && status == ObjectiveStatus::Active {
                if let Some(wait) = wait_condition.as_ref() {
                    insert_objective_wait_dependency_in_tx(
                        &mut tx,
                        id,
                        next_generation,
                        wait,
                        expected_revision + 1,
                        &now,
                        ObjectiveWaitProvenance {
                            source: "objective_state_transition",
                            cause_event_id,
                        },
                    )
                    .await?;
                }
            }
            tx.commit().await?;
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective 状态更新后无法读取")?,
            ));
        }
        tx.rollback().await?;
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn prepare_objective_completion(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        activation_id: &str,
        reason: &str,
        evidence_refs: &[String],
    ) -> Result<ObjectiveMutation, StoreError> {
        let evaluation_id = evaluation_id.trim();
        let activation_id = activation_id.trim();
        let reason = reason.trim();
        if evaluation_id.is_empty() || activation_id.is_empty() || reason.is_empty() {
            return Err("Objective 完成意图必须包含 Evaluation、Activation 与原因".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        let same_intent = current.completion_intent.as_ref().is_some_and(|intent| {
            intent.evaluation_id == evaluation_id
                && intent.activation_id == activation_id
                && intent.reason == reason
                && intent.evidence_refs == evidence_refs
        });
        if same_intent {
            return Ok(ObjectiveMutation::Updated(current));
        }
        if current.revision != expected_revision
            || current.status != ObjectiveStatus::Active
            || current.wait_condition.is_some()
            || current.active_evaluation_id.as_deref() != Some(evaluation_id)
            || current.completion_intent.is_some()
        {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let intent = ObjectiveCompletionIntent {
            evaluation_id: evaluation_id.to_string(),
            activation_id: activation_id.to_string(),
            reason: reason.to_string(),
            evidence_refs: evidence_refs.to_vec(),
            requested_at: Utc::now(),
        };
        let result = sqlx::query(
            r#"UPDATE objectives
               SET completion_intent_json = $1, revision = revision + 1, updated_at = $2
               WHERE id = $3 AND revision = $4 AND status = 'active'
                 AND wait_condition_json IS NULL AND completion_intent_json IS NULL
                 AND active_evaluation_id = $5"#,
        )
        .bind(serde_json::to_value(&intent)?)
        .bind(
            intent
                .requested_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        )
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .bind(evaluation_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective 完成意图提交后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn get_objective_approval_wait(
        &self,
        objective_id: &str,
    ) -> Result<Option<ObjectiveApprovalWait>, Box<dyn std::error::Error + Send + Sync>> {
        self.objective_approval_wait(objective_id).await
    }

    async fn admit_objective_activation(
        &self,
        request: ObjectiveActivationAdmission,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>> {
        self.admit_approval_objective(request)
            .await
            .map_err(objective_approval_wait::ownership_error)
    }

    async fn claim_objective_evaluation(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() {
            return Err("Objective Evaluation ID 不能为空".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision
            || current.status != ObjectiveStatus::Active
            || current.completion_intent.is_some()
            || current
                .evaluation_lease_expires_at
                .is_some_and(|expires_at| expires_at > Utc::now())
        {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let now = now_text();
        let result = sqlx::query(
            r#"UPDATE objectives
               SET active_evaluation_id = $1, evaluation_lease_expires_at = $2,
                   continuation_sequence = continuation_sequence + 1,
                   revision = revision + 1, updated_at = $3
               WHERE id = $4 AND revision = $5 AND status = 'active'
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = objectives.generation
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                 )
                 AND (active_evaluation_id IS NULL OR evaluation_lease_expires_at <= $3)"#,
        )
        .bind(evaluation_id)
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective Evaluation 租约提交后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn claim_objective_interrupt_evaluation(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
        pending_dependency_id: &str,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() || pending_dependency_id.trim().is_empty() {
            return Err("Objective interrupt claim 必须包含 Evaluation 与 dependency ID".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision
            || current.status != ObjectiveStatus::Active
            || current.completion_intent.is_some()
            || current
                .evaluation_lease_expires_at
                .is_some_and(|expires_at| expires_at > Utc::now())
        {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let now = now_text();
        let result = sqlx::query(
            r#"UPDATE objectives
               SET active_evaluation_id = $1, evaluation_lease_expires_at = $2,
                   continuation_sequence = continuation_sequence + 1,
                   revision = revision + 1, updated_at = $3
               WHERE id = $4 AND revision = $5 AND status = 'active'
                 AND EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.id = $6
                     AND dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = $7
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = $7
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                     AND dependency.id <> $6
                 )
                 AND (active_evaluation_id IS NULL OR evaluation_lease_expires_at <= $3)"#,
        )
        .bind(evaluation_id)
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .bind(pending_dependency_id)
        .bind(i64::try_from(current.generation)?)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective interrupt Evaluation 租约提交后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn claim_objective_evaluation_with_signal(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
        event: &Event,
        thread: &NewThread,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() {
            return Err("Objective Evaluation ID 不能为空".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision
            || current.status != ObjectiveStatus::Active
            || current.completion_intent.is_some()
            || current
                .evaluation_lease_expires_at
                .is_some_and(|expires_at| expires_at > Utc::now())
        {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let event_context_id = event.payload.get("context_id").and_then(JsonValue::as_str);
        let event_session_id = event.payload.get("session_id").and_then(JsonValue::as_str);
        let event_objective_id = event
            .payload
            .get("objective_id")
            .and_then(JsonValue::as_str);
        let event_evaluation_id = event
            .payload
            .get("objective_evaluation_id")
            .and_then(JsonValue::as_str);
        let event_root_turn_id = event
            .payload
            .get("root_turn_id")
            .and_then(JsonValue::as_str);
        if event_context_id != Some(current.context_id.as_str())
            || event_session_id != Some(current.coordinator_session_id.as_str())
            || event_objective_id != Some(id)
            || event_evaluation_id != Some(evaluation_id)
            || event_root_turn_id != Some(thread.root_turn_id.as_str())
        {
            return Err(format!("Objective '{id}' continuation Event 路由不一致").into());
        }
        let now = now_text();
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            r#"UPDATE objectives
               SET active_evaluation_id = $1, evaluation_lease_expires_at = $2,
                   continuation_sequence = continuation_sequence + 1,
                   revision = revision + 1, updated_at = $3
               WHERE id = $4 AND revision = $5 AND status = 'active'
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = objectives.generation
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM threads input_thread
                   JOIN thread_signals input ON input.thread_id = input_thread.id
                   WHERE input_thread.root_turn_id = $6
                     AND input.thread_generation = input_thread.generation
                     AND input_thread.status = 'open'
                     AND input.kind = 'chat/steering' AND input.status IN ('pending', 'claimed')
                 )
                 AND (active_evaluation_id IS NULL OR evaluation_lease_expires_at <= $3)"#,
        )
        .bind(evaluation_id)
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .bind(&thread.root_turn_id)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(match self.get_objective(id).await? {
                Some(current) => ObjectiveMutation::Conflict { current },
                None => ObjectiveMutation::NotFound,
            });
        }
        let thread = thread::ensure_thread_in_tx(&mut tx, thread).await?;
        append_event_in_tx(&mut tx, event).await?;
        append_direct_thread_signal_in_tx(&mut tx, event, &thread.id).await?;
        tx.commit().await?;
        Ok(ObjectiveMutation::Updated(
            self.get_objective(id)
                .await?
                .ok_or("Objective Evaluation + Signal 提交后无法读取")?,
        ))
    }

    async fn record_objective_evaluation_usage(
        &self,
        id: &str,
        evaluation_id: &str,
        prompt_tokens_used: u64,
    ) -> Result<ObjectiveMutation, StoreError> {
        let result = sqlx::query(
            r#"UPDATE objectives
               SET tokens_used = tokens_used + $1, updated_at = $2
               WHERE id = $3 AND status = 'active' AND active_evaluation_id = $4"#,
        )
        .bind(i64::try_from(prompt_tokens_used)?)
        .bind(now_text())
        .bind(id)
        .bind(evaluation_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective Evaluation 记账后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn renew_objective_evaluation(
        &self,
        id: &str,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() {
            return Err("Objective Evaluation ID 不能为空".into());
        }
        if lease_expires_at <= Utc::now() {
            return Err("Objective Evaluation 续租时间必须在未来".into());
        }
        let result = sqlx::query(
            r#"UPDATE objectives
               SET evaluation_lease_expires_at = $1, updated_at = $2
               WHERE id = $3 AND status = 'active' AND wait_condition_json IS NULL
                 AND active_evaluation_id = $4
                 AND NOT EXISTS (SELECT 1 FROM objective_approval_waits w WHERE w.objective_id = objectives.id)"#,
        )
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(now_text())
        .bind(id)
        .bind(evaluation_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective Evaluation 续租后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn renew_objective_interrupt_evaluation(
        &self,
        id: &str,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
        pending_dependency_id: &str,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() || pending_dependency_id.trim().is_empty() {
            return Err("Objective interrupt renew 必须包含 Evaluation 与 dependency ID".into());
        }
        if lease_expires_at <= Utc::now() {
            return Err("Objective Evaluation 续租时间必须在未来".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        let result = sqlx::query(
            r#"UPDATE objectives
               SET evaluation_lease_expires_at = $1, updated_at = $2
               WHERE id = $3 AND status = 'active' AND active_evaluation_id = $4
                 AND NOT EXISTS (SELECT 1 FROM objective_approval_waits w WHERE w.objective_id = objectives.id)
                 AND EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.id = $5
                     AND dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = $6
                     AND dependency.owner_generation = objectives.generation
                     AND dependency.required = TRUE
                     AND (dependency.status = 'pending'
                          OR (dependency.status = 'satisfied' AND objectives.wait_condition_json IS NULL))
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = $6
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                     AND dependency.id <> $5
                 )"#,
        )
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(now_text())
        .bind(id)
        .bind(evaluation_id)
        .bind(pending_dependency_id)
        .bind(i64::try_from(current.generation)?)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective interrupt Evaluation 续租后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn finish_objective_evaluation(
        &self,
        id: &str,
        evaluation_id: &str,
        tokens_used: u64,
        time_used_seconds: u64,
    ) -> Result<ObjectiveMutation, StoreError> {
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.active_evaluation_id.as_deref() != Some(evaluation_id) {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let result = sqlx::query(
            r#"UPDATE objectives
               SET active_evaluation_id = NULL, evaluation_lease_expires_at = NULL,
                   completion_intent_json = NULL,
                   tokens_used = tokens_used + $1,
                   time_used_seconds = time_used_seconds + $2,
                   revision = revision + 1, updated_at = $3
               WHERE id = $4 AND revision = $5 AND active_evaluation_id = $6"#,
        )
        .bind(i64::try_from(tokens_used)?)
        .bind(i64::try_from(time_used_seconds)?)
        .bind(now_text())
        .bind(id)
        .bind(i64::try_from(current.revision)?)
        .bind(evaluation_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective Evaluation 结束后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }
}
