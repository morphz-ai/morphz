use super::*;

pub(super) async fn insert_objective_group_dependency_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    objective_id: &str,
    objective_generation: u64,
    group_id: &str,
    group_generation: u64,
    event_id: &str,
    now: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let id = stable_scheduler_dependency_id(
        SchedulerDependencyOwnerKind::Objective,
        objective_id,
        objective_generation,
        SchedulerDependencyKind::ThreadGroup,
        group_id,
        group_generation,
    );
    sqlx::query(
        r#"INSERT INTO scheduler_dependencies
           (id, owner_kind, owner_id, owner_generation,
            dependency_kind, dependency_id, dependency_generation,
            required, status, metadata_json, created_at, updated_at)
           VALUES (?, 'objective', ?, ?, 'thread_group', ?, ?, 1, 'pending', ?, ?, ?)
           ON CONFLICT(id) DO NOTHING"#,
    )
    .bind(id)
    .bind(objective_id)
    .bind(i64::try_from(objective_generation)?)
    .bind(group_id)
    .bind(i64::try_from(group_generation)?)
    .bind(
        serde_json::json!({"source": "schedule_transaction", "causation_event_id": event_id})
            .to_string(),
    )
    .bind(now)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn objective_wait_dependency_generation_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    kind: SchedulerDependencyKind,
    dependency_id: &str,
    fallback_generation: u64,
) -> Result<u64, Box<dyn std::error::Error + Send + Sync>> {
    if kind != SchedulerDependencyKind::ThreadGroup {
        return Ok(fallback_generation.max(1));
    }
    let generation =
        sqlx::query_scalar::<_, i64>("SELECT generation FROM thread_groups WHERE id = ?")
            .bind(dependency_id)
            .fetch_optional(&mut **tx)
            .await?
            .unwrap_or(1);
    u64::try_from(generation).map_err(|_| "ThreadGroup generation 不能为负数".into())
}

pub(super) async fn insert_objective_wait_dependency_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    objective_id: &str,
    objective_generation: u64,
    wait: &ObjectiveWaitCondition,
    fallback_dependency_generation: u64,
    now: &str,
    provenance: ObjectiveWaitProvenance<'_>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (kind, dependency_id) = objective_wait_dependency_key(wait);
    let dependency_generation = objective_wait_dependency_generation_in_transaction(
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
           VALUES (?, 'objective', ?, ?, ?, ?, ?, 1, 'pending', ?, ?, ?)
           ON CONFLICT(id) DO NOTHING"#,
    )
    .bind(id)
    .bind(objective_id)
    .bind(i64::try_from(objective_generation)?)
    .bind(kind.as_str())
    .bind(dependency_id)
    .bind(i64::try_from(dependency_generation)?)
    .bind(
        serde_json::json!({"source": provenance.source, "wait": wait, "cause_event_id": provenance.cause_event_id})
            .to_string(),
    )
    .bind(now)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn cancel_objective_wait_dependencies_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    objective_id: &str,
    objective_generation: u64,
    now: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    sqlx::query(
        r#"UPDATE scheduler_dependencies
           SET status = 'cancelled', updated_at = ?
           WHERE owner_kind = 'objective' AND owner_id = ?
             AND owner_generation = ? AND status = 'pending'"#,
    )
    .bind(now)
    .bind(objective_id)
    .bind(i64::try_from(objective_generation)?)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn backfill_objective_wait_dependencies(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut tx = begin_immediate_sqlite_transaction(pool).await?;
    let rows = sqlx::query(
        r#"SELECT id, revision, generation, wait_condition_json
           FROM objectives
           WHERE status = 'active' AND wait_condition_json IS NOT NULL"#,
    )
    .fetch_all(&mut *tx)
    .await?;
    if rows.is_empty() {
        return Ok(());
    }
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    for row in rows {
        let objective_id: String = row.get("id");
        let objective_revision = u64::try_from(row.get::<i64, _>("revision"))?;
        let objective_generation = u64::try_from(row.get::<i64, _>("generation"))?;
        let encoded: String = row.get("wait_condition_json");
        let wait = serde_json::from_str::<ObjectiveWaitCondition>(&encoded)?;
        let (kind, dependency_id) = objective_wait_dependency_key(&wait);
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM scheduler_dependencies WHERE owner_kind = 'objective' AND owner_id = ? AND owner_generation = ? AND dependency_kind = ? AND dependency_id = ?)")
            .bind(&objective_id).bind(i64::try_from(objective_generation)?)
            .bind(kind.as_str()).bind(&dependency_id).fetch_one(&mut *tx).await?;
        if exists {
            // Structured facts, including satisfied/cancelled edges, are
            // authoritative. A newer display revision is not a new wait.
            let has_pending_or_satisfied: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM scheduler_dependencies WHERE owner_kind = 'objective' AND owner_id = ? AND owner_generation = ? AND dependency_kind = ? AND dependency_id = ? AND status != 'cancelled')")
                .bind(&objective_id).bind(i64::try_from(objective_generation)?)
                .bind(kind.as_str()).bind(&dependency_id).fetch_one(&mut *tx).await?;
            if !has_pending_or_satisfied {
                tracing::warn!(objective_id, objective_generation, dependency_id,
                    event_code = "objective.wait_backfill.cancelled_dependency_only",
                    "Objective wait display has only cancelled dependencies; preserving structural facts for operator diagnosis");
            }
            continue;
        }
        insert_objective_wait_dependency_in_transaction(
            &mut tx,
            &objective_id,
            objective_generation,
            &wait,
            objective_revision,
            &now,
            ObjectiveWaitProvenance {
                source: "legacy_wait_backfill",
                cause_event_id: None,
            },
        )
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

#[async_trait::async_trait]
impl ScheduleStore for SqliteStore {
    async fn ensure_schedule(
        &self,
        intent: NewSchedule,
    ) -> Result<ScheduleRecord, Box<dyn std::error::Error + Send + Sync>> {
        let interval_seconds = intent
            .interval_seconds
            .map(i64::try_from)
            .transpose()
            .map_err(|_| "Schedule interval 超出 SQLite INTEGER 范围")?;
        let not_before = intent
            .not_before
            .map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let dependencies = serde_json::to_string(&intent.dependency_thread_ids)?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            r#"INSERT OR IGNORE INTO schedules
               (reasoning_effort, id, revision, thread_id, source_turn_id, intent, model_alias, status,
                not_before, interval_seconds, dependency_thread_ids_json,
                created_at, updated_at)
               VALUES (?, ?, 1, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)"#,
        )
        .bind(&intent.reasoning_effort)
        .bind(&intent.id)
        .bind(&intent.thread_id)
        .bind(&intent.source_turn_id)
        .bind(&intent.intent)
        .bind(&intent.model_alias)
        .bind(not_before)
        .bind(interval_seconds)
        .bind(&dependencies)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        for dependency_thread_id in &intent.dependency_thread_ids {
            sqlx::query(
                r#"INSERT OR IGNORE INTO schedule_dependencies
                   (schedule_id, dependency_thread_id)
                   SELECT ?, ?
                   WHERE EXISTS (
                     SELECT 1 FROM schedules
                     WHERE id = ? AND dependency_thread_ids_json = ?
                   )"#,
            )
            .bind(&intent.id)
            .bind(dependency_thread_id)
            .bind(&intent.id)
            .bind(&dependencies)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        let row = sqlx::query("SELECT * FROM schedules WHERE id = ?")
            .bind(&intent.id)
            .fetch_one(&self.pool)
            .await?;
        schedule_from_row(&row)
    }

    async fn get_schedule(
        &self,
        id: &str,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM schedules WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(schedule_from_row)
            .transpose()
    }

    async fn inspect_schedule(
        &self,
        id: &str,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        self.get_schedule(id).await
    }

    async fn pause_schedule(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        let revision = i64::try_from(expected_revision)
            .map_err(|_| "Schedule revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut rows = sqlx::query(
            r#"UPDATE schedules
               SET status = 'paused', revision = revision + 1, updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'queued'
               RETURNING *"#,
        )
        .bind(now)
        .bind(id)
        .bind(revision)
        .fetch_all(&self.pool)
        .await?;
        if let Some(row) = rows.pop() {
            return Ok(ScheduleMutation::Updated(schedule_from_row(&row)?));
        }
        schedule_mutation_failure(self, id, expected_revision, "只有 queued Schedule 可以暂停")
            .await
    }

    async fn resume_schedule(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        let revision = i64::try_from(expected_revision)
            .map_err(|_| "Schedule revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut rows = sqlx::query(
            r#"UPDATE schedules
               SET status = 'queued', revision = revision + 1, updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'paused'
               RETURNING *"#,
        )
        .bind(now)
        .bind(id)
        .bind(revision)
        .fetch_all(&self.pool)
        .await?;
        if let Some(row) = rows.pop() {
            return Ok(ScheduleMutation::Updated(schedule_from_row(&row)?));
        }
        schedule_mutation_failure(self, id, expected_revision, "只有 paused Schedule 可以恢复")
            .await
    }

    async fn reschedule_schedule_with_model_selection(
        &self,
        id: &str,
        expected_revision: u64,
        not_before: Option<DateTime<Utc>>,
        interval_seconds: Option<u64>,
        mut model_selection: crate::model_selection::ModelSelection,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        model_selection.normalize()?;
        let revision = i64::try_from(expected_revision)
            .map_err(|_| "Schedule revision 超出 SQLite INTEGER 范围")?;
        let interval_seconds = interval_seconds
            .map(i64::try_from)
            .transpose()
            .map_err(|_| "Schedule interval 超出 SQLite INTEGER 范围")?;
        if interval_seconds == Some(0) {
            return Err("Schedule interval 必须大于 0".into());
        }
        let not_before =
            not_before.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        // Paused rules keep their paused lifecycle while their timing rule is
        // edited. A dispatched one-shot is deliberately immutable: its wake
        // Event/Signal already exists and cannot be revoked by rewriting the
        // owner row. Dependency JSON and the reverse index are not touched by
        // this timing-only CAS, hence they cannot diverge through partial
        // writes.
        let mut rows = sqlx::query(
            r#"UPDATE schedules
               SET not_before = ?, interval_seconds = ?,
                   model_alias = COALESCE(?, model_alias), reasoning_effort = COALESCE(?, reasoning_effort),
                   revision = revision + 1, updated_at = ?
               WHERE id = ? AND revision = ?
                 AND status IN ('queued', 'paused')
               RETURNING *"#,
        )
        .bind(not_before)
        .bind(interval_seconds)
        .bind(model_selection.model)
        .bind(model_selection.reasoning_effort)
        .bind(now)
        .bind(id)
        .bind(revision)
        .fetch_all(&self.pool)
        .await?;
        if let Some(row) = rows.pop() {
            return Ok(ScheduleMutation::Updated(schedule_from_row(&row)?));
        }
        schedule_mutation_failure(
            self,
            id,
            expected_revision,
            "只有尚未派发的 queued/paused Schedule 可以重新调度",
        )
        .await
    }

    async fn cancel_schedule(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        let revision = i64::try_from(expected_revision)
            .map_err(|_| "Schedule revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut rows = sqlx::query(
            r#"UPDATE schedules
               SET status = 'cancelled', revision = revision + 1, updated_at = ?
               WHERE id = ? AND revision = ?
                 AND status IN ('queued', 'paused')
               RETURNING *"#,
        )
        .bind(now)
        .bind(id)
        .bind(revision)
        .fetch_all(&self.pool)
        .await?;
        if let Some(row) = rows.pop() {
            return Ok(ScheduleMutation::Updated(schedule_from_row(&row)?));
        }
        schedule_mutation_failure(
            self,
            id,
            expected_revision,
            "只有尚未派发的 queued/paused Schedule 可以取消",
        )
        .await
    }

    async fn commit_schedule_transaction(
        &self,
        objectives: &[NewScheduledObjective],
        objective_waits: &[ScheduledObjectiveWaitBinding],
        threads: &[NewThread],
        intents: &[NewSchedule],
        groups: &[NewThreadGroupPlan],
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut validated_objectives = Vec::with_capacity(objectives.len());
        for scheduled in objectives {
            validated_objectives.push(validate_new_objective(self, &scheduled.objective).await?);
        }
        let mut tx = self.pool.begin().await?;
        for (scheduled, (stated_objective, token_budget)) in
            objectives.iter().zip(validated_objectives.iter())
        {
            insert_new_objective_in_transaction(
                &mut tx,
                &scheduled.objective,
                stated_objective,
                *token_budget,
            )
            .await?;
        }
        for thread in threads {
            thread.supervision.validate(thread.kind)?;
            let completion_contract_json =
                serde_json::to_string(&thread.supervision.completion_contract)?;
            sqlx::query(
                r#"INSERT OR IGNORE INTO threads
                   (response_annotations, model_alias, reasoning_effort, id, revision, agent_id, context_id, session_id, initiating_principal_id, root_turn_id,
                    kind, status, executor_kind, executor_id, target_id,
                    lifetime, supervisor_kind, supervisor_id, supervision_generation,
                    origin_evaluation_id, parent_thread_id, thread_group_id, completion_contract_json,
                    delivery_status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                           'none', ?, ?)"#,
            )
            .bind(thread.response_annotations.as_str())
            .bind(&thread.model_alias)
            .bind(&thread.reasoning_effort)
            .bind(&thread.id)
            .bind(&thread.agent_id)
            .bind(&thread.context_id)
            .bind(&thread.session_id)
            .bind(&thread.initiating_principal_id)
            .bind(&thread.root_turn_id)
            .bind(thread.kind.as_str())
            .bind(&thread.executor_kind)
            .bind(&thread.executor_id)
            .bind(&thread.target_id)
            .bind(thread.supervision.lifetime.as_str())
            .bind(thread.supervision.supervisor_kind.as_str())
            .bind(&thread.supervision.supervisor_id)
            .bind(i64::try_from(thread.supervision.generation)?)
            .bind(&thread.supervision.origin_evaluation_id)
            .bind(&thread.supervision.parent_thread_id)
            .bind(&thread.supervision.thread_group_id)
            .bind(&completion_contract_json)
            .bind(&now)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            if thread.supervision.supervisor_kind == ThreadSupervisorKind::Objective {
                // The INSERT above already acquired SQLite's writer. Validate
                // the owner in the same atomic boundary before publishing work.
                let generation = sqlx::query_scalar::<_, i64>(
                    "SELECT generation FROM objectives WHERE id = ? AND status = 'active' AND agent_id = ? AND context_id = ? AND coordinator_session_id = ?",
                )
                .bind(&thread.supervision.supervisor_id)
                .bind(&thread.agent_id)
                .bind(&thread.context_id)
                .bind(&thread.session_id)
                .fetch_optional(&mut *tx)
                .await?;
                if generation != Some(i64::try_from(thread.supervision.generation)?) {
                    return Err(format!(
                        "Thread '{}' does not match its active Objective owner/generation (requested {}, current {:?})",
                        thread.id, thread.supervision.generation, generation
                    ).into());
                }
            }
        }
        for plan in groups {
            if plan.group.generation == 0 {
                return Err("Thread Group generation 必须大于 0".into());
            }
            if plan.members.is_empty() {
                return Err(format!("Thread Group '{}' 没有成员", plan.group.id).into());
            }
            if matches!(
                plan.group.supervisor_kind,
                ThreadSupervisorKind::None | ThreadSupervisorKind::Legacy
            ) {
                return Err(format!(
                    "Thread Group '{}' 必须绑定父 Thread、Objective 或 Runtime supervisor",
                    plan.group.id
                )
                .into());
            }
            let required_count = plan.members.iter().filter(|member| member.required).count();
            if required_count == 0 {
                return Err(format!("Thread Group '{}' 没有 required 成员", plan.group.id).into());
            }
            let completion_contract = serde_json::to_string(&plan.group.completion_contract)?;
            sqlx::query(
                r#"INSERT OR IGNORE INTO thread_groups
                   (id, revision, context_id, session_id, supervisor_kind, supervisor_id,
                    generation, policy, required_count, terminal_count, successful_count,
                    status, completion_contract_json, terminal_summary_json,
                    created_at, updated_at)
                   VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'open', ?, '{}', ?, ?)"#,
            )
            .bind(&plan.group.id)
            .bind(&plan.group.context_id)
            .bind(&plan.group.session_id)
            .bind(plan.group.supervisor_kind.as_str())
            .bind(&plan.group.supervisor_id)
            .bind(i64::try_from(plan.group.generation)?)
            .bind(plan.group.policy.as_str())
            .bind(i64::try_from(required_count)?)
            .bind(&completion_contract)
            .bind(&now)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            for member in &plan.members {
                let thread = sqlx::query(
                    "SELECT context_id, session_id, supervisor_kind, supervisor_id, supervision_generation, thread_group_id FROM threads WHERE id = ?",
                )
                .bind(&member.thread_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| {
                    format!(
                        "Thread Group '{}' 成员 Thread '{}' 不存在",
                        plan.group.id, member.thread_id
                    )
                })?;
                let group_id: Option<String> = thread.get("thread_group_id");
                let member_context_id: String = thread.get("context_id");
                let member_session_id: String = thread.get("session_id");
                let member_supervisor_kind: String = thread.get("supervisor_kind");
                let member_supervisor_id: Option<String> = thread.get("supervisor_id");
                if group_id.as_deref() != Some(plan.group.id.as_str())
                    || member_context_id != plan.group.context_id
                    || member_session_id != plan.group.session_id
                    || member_supervisor_kind != plan.group.supervisor_kind.as_str()
                    || member_supervisor_id.as_deref() != Some(plan.group.supervisor_id.as_str())
                    || u64::try_from(thread.get::<i64, _>("supervision_generation"))?
                        != plan.group.generation
                {
                    return Err(format!(
                        "Thread Group '{}' 与成员 Thread '{}' 的监督路由不一致",
                        plan.group.id, member.thread_id
                    )
                    .into());
                }
                sqlx::query(
                    r#"INSERT OR IGNORE INTO thread_group_members
                       (group_id, thread_id, ordinal, required, status, created_at, updated_at)
                       VALUES (?, ?, ?, ?, 'pending', ?, ?)"#,
                )
                .bind(&plan.group.id)
                .bind(&member.thread_id)
                .bind(i64::try_from(member.ordinal)?)
                .bind(if member.required { 1_i64 } else { 0_i64 })
                .bind(&now)
                .bind(&now)
                .execute(&mut *tx)
                .await?;
            }
        }
        for scheduled in objectives {
            let wait_json = serde_json::to_string(&scheduled.initial_wait_condition)?;
            match &scheduled.initial_wait_condition {
                ObjectiveWaitCondition::ThreadGroup { group_id } => {
                    let row = sqlx::query(
                        "SELECT supervisor_kind, supervisor_id, generation FROM thread_groups WHERE id = ?",
                    )
                    .bind(group_id)
                    .fetch_optional(&mut *tx)
                    .await?
                    .ok_or_else(|| {
                        format!(
                            "Objective '{}' 的初始等待 Thread Group '{}' 不存在",
                            scheduled.objective.id, group_id
                        )
                    })?;
                    if row.get::<String, _>("supervisor_kind") != "objective"
                        || row.get::<String, _>("supervisor_id") != scheduled.objective.id
                    {
                        return Err(format!(
                            "Objective '{}' 的初始等待 Thread Group '{}' 未由该 Objective 监督",
                            scheduled.objective.id, group_id
                        )
                        .into());
                    }
                    insert_objective_group_dependency_in_transaction(
                        &mut tx,
                        &scheduled.objective.id,
                        1,
                        group_id,
                        u64::try_from(row.get::<i64, _>("generation"))?,
                        &scheduled.created_event.id,
                        &now,
                    )
                    .await?;
                }
                other => {
                    return Err(format!(
                        "schedule_tx 创建 Objective 只能以 Thread 或 Thread Group 作为初始等待，收到 {other:?}"
                    )
                    .into());
                }
            }
            sqlx::query(
                r#"UPDATE objectives
                   SET wait_condition_json = ?, status_reason = ?, updated_at = ?
                   WHERE id = ? AND revision = 1 AND status = 'active'"#,
            )
            .bind(&wait_json)
            .bind(scheduled.status_reason.trim())
            .bind(&now)
            .bind(&scheduled.objective.id)
            .execute(&mut *tx)
            .await?;
            append_event_in_transaction(&mut tx, &scheduled.created_event).await?;
        }
        for binding in objective_waits {
            let ObjectiveWaitCondition::ThreadGroup { group_id } = &binding.wait_condition else {
                return Err(format!(
                    "现有 Objective '{}' 的 schedule_tx 等待只能绑定 Thread Group",
                    binding.objective_id
                )
                .into());
            };
            let group = sqlx::query(
                "SELECT supervisor_kind, supervisor_id, generation FROM thread_groups WHERE id = ?",
            )
            .bind(group_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                format!(
                    "Objective '{}' 的等待 Thread Group '{}' 不存在",
                    binding.objective_id, group_id
                )
            })?;
            if group.get::<String, _>("supervisor_kind") != "objective"
                || group.get::<String, _>("supervisor_id") != binding.objective_id
            {
                return Err(format!(
                    "Thread Group '{}' 未由 Objective '{}' 监督",
                    group_id, binding.objective_id
                )
                .into());
            }
            let objective_generation = sqlx::query_scalar::<_, i64>(
                "SELECT generation FROM objectives WHERE id = ? AND revision = ? AND status = 'active'",
            )
            .bind(&binding.objective_id)
            .bind(i64::try_from(binding.expected_revision)?)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                format!(
                    "Objective '{}' revision 或生命周期已变化",
                    binding.objective_id
                )
            })?;
            let expected_revision = i64::try_from(binding.expected_revision)
                .map_err(|_| "Objective revision 超出 SQLite INTEGER 范围")?;
            let wait_json = serde_json::to_string(&binding.wait_condition)?;
            let updated = sqlx::query(
                r#"UPDATE objectives
                   SET wait_condition_json = ?, status_reason = ?,
                       revision = revision + 1, updated_at = ?
                   WHERE id = ? AND revision = ? AND status = 'active'
                     AND wait_condition_json IS NULL"#,
            )
            .bind(&wait_json)
            .bind(binding.status_reason.trim())
            .bind(&now)
            .bind(&binding.objective_id)
            .bind(expected_revision)
            .execute(&mut *tx)
            .await?;
            if updated.rows_affected() != 1 {
                let current = sqlx::query("SELECT * FROM objectives WHERE id = ?")
                    .bind(&binding.objective_id)
                    .fetch_optional(&mut *tx)
                    .await?;
                let idempotent = current
                    .as_ref()
                    .map(objective_from_row)
                    .transpose()?
                    .is_some_and(|objective| {
                        objective.status == ObjectiveStatus::Active
                            && objective.wait_condition.as_ref() == Some(&binding.wait_condition)
                    });
                if !idempotent {
                    return Err(format!(
                        "Objective '{}' revision 或等待状态已变化，拒绝提交未受监督的 durable Thread",
                        binding.objective_id
                    )
                    .into());
                }
            }
            insert_objective_group_dependency_in_transaction(
                &mut tx,
                &binding.objective_id,
                u64::try_from(objective_generation)?,
                group_id,
                u64::try_from(group.get::<i64, _>("generation"))?,
                &binding.bound_event.id,
                &now,
            )
            .await?;
            append_event_in_transaction(&mut tx, &binding.bound_event).await?;
        }
        for intent in intents {
            let target = sqlx::query("SELECT status FROM threads WHERE id = ?")
                .bind(&intent.thread_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| format!("Schedule '{}' 的目标 Thread 不存在", intent.id))?;
            let target_status: String = target.get("status");
            if matches!(target_status.as_str(), "failed" | "cancelled") {
                return Err(format!(
                    "Schedule '{}' 不能写入状态为 '{}' 的 Thread",
                    intent.id, target_status
                )
                .into());
            }
            let interval_seconds = intent
                .interval_seconds
                .map(i64::try_from)
                .transpose()
                .map_err(|_| "Schedule interval 超出 SQLite INTEGER 范围")?;
            let not_before = intent
                .not_before
                .map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
            let dependencies = serde_json::to_string(&intent.dependency_thread_ids)?;
            sqlx::query(
                r#"INSERT INTO schedules
                   (reasoning_effort, id, revision, thread_id, source_turn_id, intent, model_alias, status,
                    not_before, interval_seconds, dependency_thread_ids_json,
                    created_at, updated_at)
                   VALUES (?, ?, 1, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO NOTHING"#,
            )
            .bind(&intent.reasoning_effort)
            .bind(&intent.id)
            .bind(&intent.thread_id)
            .bind(&intent.source_turn_id)
            .bind(&intent.intent)
            .bind(&intent.model_alias)
            .bind(not_before)
            .bind(interval_seconds)
            .bind(&dependencies)
            .bind(&now)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            for dependency_thread_id in &intent.dependency_thread_ids {
                sqlx::query(
                    r#"INSERT OR IGNORE INTO schedule_dependencies
                       (schedule_id, dependency_thread_id)
                       SELECT ?, ?
                       WHERE EXISTS (
                         SELECT 1 FROM schedules
                         WHERE id = ? AND dependency_thread_ids_json = ?
                       )"#,
                )
                .bind(&intent.id)
                .bind(dependency_thread_id)
                .bind(&intent.id)
                .bind(&dependencies)
                .execute(&mut *tx)
                .await?;
            }
        }
        let mut records = Vec::with_capacity(intents.len());
        for intent in intents {
            let row = sqlx::query("SELECT * FROM schedules WHERE id = ?")
                .bind(&intent.id)
                .fetch_one(&mut *tx)
                .await?;
            let record = schedule_from_row(&row)?;
            if record.status == ScheduleStatus::Queued && record.spawns_detached(threads) {
                Self::write_timer(&mut *tx, &record.timer()).await?;
            }
            records.push(record);
        }
        tx.commit().await?;
        Ok(records)
    }

    async fn promote_attached_thread(
        &self,
        request: ThreadPromotionRequest,
    ) -> Result<ThreadPromotionMutation, Box<dyn std::error::Error + Send + Sync>> {
        if request.target_group.members.len() != 1
            || request.target_group.members[0].thread_id != request.thread_id
            || !request.target_group.members[0].required
        {
            return Err("Thread 升格必须创建恰好包含目标 Thread 的 required 单成员 Group".into());
        }
        if request.target_group.group.supervisor_kind != ThreadSupervisorKind::Objective
            || request.target_group.group.supervisor_id != request.objective_id
        {
            return Err("Thread 升格目标 Group 必须由目标 Objective 监督".into());
        }
        if request.target_group.group.generation == 0 {
            return Err("Thread 升格目标 generation 必须大于 0".into());
        }
        if request.new_objective.is_some() != request.expected_objective_revision.is_none() {
            return Err(
                "Thread 升格必须在 new_objective 与 expected_objective_revision 中恰好选择一个"
                    .into(),
            );
        }

        let validated_new_objective = if let Some(scheduled) = request.new_objective.as_ref() {
            if scheduled.objective.id != request.objective_id {
                return Err("Thread 升格的新 Objective ID 与目标监督者不一致".into());
            }
            if scheduled.initial_wait_condition
                != (ObjectiveWaitCondition::ThreadGroup {
                    group_id: request.target_group.group.id.clone(),
                })
            {
                return Err("Thread 升格创建的 Objective 必须等待目标 Thread Group".into());
            }
            Some(validate_new_objective(self, &scheduled.objective).await?)
        } else {
            None
        };
        let expected_thread_revision = i64::try_from(request.expected_thread_revision)
            .map_err(|_| "Thread revision 超出 SQLite INTEGER 范围")?;
        let target_generation = i64::try_from(request.target_group.group.generation)
            .map_err(|_| "Thread supervision generation 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;

        // The first statement is the revision-fenced ownership transfer. On
        // SQLite this also acquires the writer before any dependent reads,
        // avoiding a deferred read->write upgrade race.
        let promoted = sqlx::query(
            r#"UPDATE threads
               SET revision = revision + 1,
                   lifetime = 'durable',
                   supervisor_kind = 'objective',
                   supervisor_id = ?,
                   supervision_generation = ?,
                   thread_group_id = ?,
                   updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'open'
                 AND lifetime = 'attached' AND supervisor_kind IN ('thread', 'evaluation')
                 AND thread_group_id = ?"#,
        )
        .bind(&request.objective_id)
        .bind(target_generation)
        .bind(&request.target_group.group.id)
        .bind(&now)
        .bind(&request.thread_id)
        .bind(expected_thread_revision)
        .bind(&request.source_group_id)
        .execute(&mut *tx)
        .await?;
        if promoted.rows_affected() != 1 {
            tx.rollback().await?;
            let Some(current_thread) = self.get_thread(&request.thread_id).await? else {
                return Ok(ThreadPromotionMutation::NotFound);
            };
            let current_objective = self.get_objective(&request.objective_id).await?;
            if current_thread.revision != request.expected_thread_revision {
                return Ok(ThreadPromotionMutation::Conflict {
                    current_thread,
                    current_objective,
                });
            }
            return Ok(ThreadPromotionMutation::Rejected {
                current_thread,
                reason: "Thread 不是指定 attached Group 中仍然 open 的 attached Thread".to_string(),
            });
        }

        let source_group_row = sqlx::query("SELECT * FROM thread_groups WHERE id = ?")
            .bind(&request.source_group_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| format!("源 Thread Group '{}' 不存在", request.source_group_id))?;
        let source_group_before = thread_group_from_row(&source_group_row)?;
        if source_group_before.status != ThreadGroupStatus::Open
            || !matches!(
                source_group_before.supervisor_kind,
                ThreadSupervisorKind::Thread | ThreadSupervisorKind::Evaluation
            )
        {
            return Err(format!(
                "源 Thread Group '{}' 不是 open attached Group",
                request.source_group_id
            )
            .into());
        }

        let objective_row = if let (Some(scheduled), Some((stated_objective, token_budget))) = (
            request.new_objective.as_ref(),
            validated_new_objective.as_ref(),
        ) {
            insert_new_objective_in_transaction(
                &mut tx,
                &scheduled.objective,
                stated_objective,
                *token_budget,
            )
            .await?;
            let wait_json = serde_json::to_string(&scheduled.initial_wait_condition)?;
            sqlx::query(
                r#"UPDATE objectives
                   SET wait_condition_json = ?, status_reason = ?, updated_at = ?
                   WHERE id = ? AND revision = 1 AND status = 'active'"#,
            )
            .bind(wait_json)
            .bind(scheduled.status_reason.trim())
            .bind(&now)
            .bind(&scheduled.objective.id)
            .execute(&mut *tx)
            .await?;
            append_event_in_transaction(&mut tx, &scheduled.created_event).await?;
            sqlx::query("SELECT * FROM objectives WHERE id = ?")
                .bind(&request.objective_id)
                .fetch_one(&mut *tx)
                .await?
        } else {
            let expected_revision = i64::try_from(
                request
                    .expected_objective_revision
                    .expect("validated existing Objective revision"),
            )
            .map_err(|_| "Objective revision 超出 SQLite INTEGER 范围")?;
            sqlx::query(
                "SELECT * FROM objectives WHERE id = ? AND revision = ? AND status = 'active' AND wait_condition_json IS NULL",
            )
            .bind(&request.objective_id)
            .bind(expected_revision)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                format!(
                    "Objective '{}' 不存在、不是 active 或 revision 已变化",
                    request.objective_id
                )
            })?
        };
        let mut objective = objective_from_row(&objective_row)?;
        if objective.generation != request.target_group.group.generation {
            return Err("Promoted Thread must use the target Objective generation, not its revision or the previous supervisor generation".into());
        }
        let promoted_thread_row = sqlx::query("SELECT * FROM threads WHERE id = ?")
            .bind(&request.thread_id)
            .fetch_one(&mut *tx)
            .await?;
        let promoted_thread = thread_from_row(&promoted_thread_row)?;
        if objective.agent_id != promoted_thread.agent_id
            || objective.context_id != promoted_thread.context_id
            || objective.coordinator_session_id != promoted_thread.session_id
        {
            return Err("Objective 与升格 Thread 的 Agent/Context/Session 所有权不一致".into());
        }
        if request.target_group.group.context_id != promoted_thread.context_id
            || request.target_group.group.session_id != promoted_thread.session_id
        {
            return Err("升格目标 Group 与 Thread 的 Context/Session 不一致".into());
        }

        sqlx::query(
            r#"INSERT INTO thread_groups
               (id, revision, context_id, session_id, supervisor_kind, supervisor_id,
                generation, policy, required_count, terminal_count, successful_count,
                status, completion_contract_json, terminal_summary_json,
                created_at, updated_at)
               VALUES (?, 1, ?, ?, 'objective', ?, ?, ?, 1, 0, 0, 'open', ?, '{}', ?, ?)"#,
        )
        .bind(&request.target_group.group.id)
        .bind(&request.target_group.group.context_id)
        .bind(&request.target_group.group.session_id)
        .bind(&request.objective_id)
        .bind(target_generation)
        .bind(request.target_group.group.policy.as_str())
        .bind(serde_json::to_string(
            &request.target_group.group.completion_contract,
        )?)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        insert_objective_group_dependency_in_transaction(
            &mut tx,
            &objective.id,
            objective.generation,
            &request.target_group.group.id,
            request.target_group.group.generation,
            &request.thread_id,
            &now,
        )
        .await?;
        if request.new_objective.is_none() {
            let expected_revision = i64::try_from(
                request
                    .expected_objective_revision
                    .expect("validated existing Objective revision"),
            )
            .map_err(|_| "Objective revision 超出 SQLite INTEGER 范围")?;
            let wait = ObjectiveWaitCondition::ThreadGroup {
                group_id: request.target_group.group.id.clone(),
            };
            let updated = sqlx::query(
                r#"UPDATE objectives
                   SET wait_condition_json = ?, status_reason = ?,
                       revision = revision + 1, updated_at = ?
                   WHERE id = ? AND revision = ? AND status = 'active'
                     AND wait_condition_json IS NULL"#,
            )
            .bind(serde_json::to_string(&wait)?)
            .bind("等待升格后的受监督执行线程完成")
            .bind(&now)
            .bind(&request.objective_id)
            .bind(expected_revision)
            .execute(&mut *tx)
            .await?;
            if updated.rows_affected() != 1 {
                return Err(format!(
                    "Objective '{}' 在 Thread 升格期间 revision 或等待状态发生变化",
                    request.objective_id
                )
                .into());
            }
            let objective_row = sqlx::query("SELECT * FROM objectives WHERE id = ?")
                .bind(&request.objective_id)
                .fetch_one(&mut *tx)
                .await?;
            objective = objective_from_row(&objective_row)?;
        }
        let released = sqlx::query(
            r#"UPDATE thread_group_members
               SET required = 0, status = 'cancelled', updated_at = ?
               WHERE group_id = ? AND thread_id = ? AND required = 1 AND status = 'pending'"#,
        )
        .bind(&now)
        .bind(&request.source_group_id)
        .bind(&request.thread_id)
        .execute(&mut *tx)
        .await?;
        if released.rows_affected() != 1 {
            return Err("源 Thread Group 成员已经终止或已被其他升格事务释放".into());
        }
        sqlx::query(
            r#"INSERT INTO thread_group_members
               (group_id, thread_id, ordinal, required, status, created_at, updated_at)
               VALUES (?, ?, 0, 1, 'pending', ?, ?)"#,
        )
        .bind(&request.target_group.group.id)
        .bind(&request.thread_id)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        let counts = sqlx::query(
            r#"SELECT
                 SUM(CASE WHEN required = 1 THEN 1 ELSE 0 END) AS required_count,
                 SUM(CASE WHEN required = 1 AND status <> 'pending' THEN 1 ELSE 0 END)
                   AS terminal_count,
                 SUM(CASE WHEN required = 1 AND status = 'completed' THEN 1 ELSE 0 END)
                   AS successful_count
               FROM thread_group_members WHERE group_id = ?"#,
        )
        .bind(&request.source_group_id)
        .fetch_one(&mut *tx)
        .await?;
        let required_count = u64::try_from(counts.get::<i64, _>("required_count"))?;
        let terminal_count = u64::try_from(counts.get::<i64, _>("terminal_count"))?;
        let successful_count = u64::try_from(counts.get::<i64, _>("successful_count"))?;
        let source_evaluation = evaluate_thread_group_contract(
            source_group_before.policy,
            required_count,
            terminal_count,
            successful_count,
            &source_group_before.completion_contract,
        );
        let source_status = source_evaluation.status;
        let source_summary = serde_json::json!({
            "group_id": request.source_group_id,
            "status": source_status.as_str(),
            "policy": source_group_before.policy.as_str(),
            "required_count": required_count,
            "terminal_count": terminal_count,
            "successful_count": successful_count,
            "completion_contract": source_group_before.completion_contract,
            "contract_results": source_evaluation.contract_results,
            "released_thread_id": request.thread_id,
            "promoted_to_objective_id": request.objective_id,
            "promoted_to_group_id": request.target_group.group.id,
        });
        let source_barrier_id = format!(
            "thread_group_barrier_{}_g{}",
            request.source_group_id, source_group_before.generation
        );
        sqlx::query(
            r#"UPDATE thread_groups
               SET revision = revision + 1, required_count = ?, terminal_count = ?,
                   successful_count = ?, status = ?, terminal_summary_json = ?,
                   barrier_event_id = ?, updated_at = ?, satisfied_at = ?
               WHERE id = ? AND status = 'open'"#,
        )
        .bind(i64::try_from(required_count)?)
        .bind(i64::try_from(terminal_count)?)
        .bind(i64::try_from(successful_count)?)
        .bind(source_status.as_str())
        .bind(serde_json::to_string(&source_summary)?)
        .bind(if source_status.is_terminal() {
            Some(source_barrier_id.as_str())
        } else {
            None
        })
        .bind(&now)
        .bind(if source_status.is_terminal() {
            Some(now.as_str())
        } else {
            None
        })
        .bind(&request.source_group_id)
        .execute(&mut *tx)
        .await?;
        if source_status.is_terminal() {
            let parent_thread_id = promoted_thread
                .supervision
                .parent_thread_id
                .as_deref()
                .ok_or("升格 Thread 缺少原 Evaluation parent_thread_id")?;
            let parent =
                sqlx::query("SELECT session_id, root_turn_id, status FROM threads WHERE id = ?")
                    .bind(parent_thread_id)
                    .fetch_one(&mut *tx)
                    .await?;
            let barrier = Event::new(
                source_barrier_id,
                "Runtime".to_string(),
                TYPE_TOOL_OUTPUT.to_string(),
                "chat/thread_group_terminal".to_string(),
                serde_json::json!({
                    "context_id": promoted_thread.context_id,
                    "session_id": parent.get::<String, _>("session_id"),
                    "thread_id": parent_thread_id,
                    "root_turn_id": parent.get::<String, _>("root_turn_id"),
                    "thread_group_id": request.source_group_id,
                    "thread_group_status": source_status.as_str(),
                    "wake_policy": "direct_signal",
                    "tool_name": "thread_group",
                    "tool_status": "success",
                    "text": format!(
                        "Thread '{}' 已升格为 Objective '{}' 的 durable Thread；原 attached Group 已释放该成员",
                        request.thread_id, request.objective_id
                    ),
                    "terminal_summary": source_summary,
                })
                .as_object()
                .expect("promotion barrier payload")
                .clone(),
            );
            append_event_in_transaction(&mut tx, &barrier).await?;
            if parent.get::<String, _>("status") == "open" {
                append_direct_thread_signal_in_transaction(&mut tx, &barrier, parent_thread_id)
                    .await?;
            }
        }
        append_event_in_transaction(&mut tx, &request.promoted_event).await?;

        let source_group_row = sqlx::query("SELECT * FROM thread_groups WHERE id = ?")
            .bind(&request.source_group_id)
            .fetch_one(&mut *tx)
            .await?;
        let target_group_row = sqlx::query("SELECT * FROM thread_groups WHERE id = ?")
            .bind(&request.target_group.group.id)
            .fetch_one(&mut *tx)
            .await?;
        let record = ThreadPromotionRecord {
            thread: promoted_thread,
            objective,
            source_group: thread_group_from_row(&source_group_row)?,
            target_group: thread_group_from_row(&target_group_row)?,
        };
        tx.commit().await?;
        Ok(ThreadPromotionMutation::Updated(record))
    }

    async fn list_schedules(
        &self,
        thread_id: Option<&str>,
        status: Option<ScheduleStatus>,
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = match (thread_id, status) {
            (Some(thread_id), Some(status)) => {
                sqlx::query("SELECT * FROM schedules WHERE thread_id = ? AND status = ? ORDER BY COALESCE(not_before, created_at), id")
                    .bind(thread_id)
                    .bind(status.as_str())
                    .fetch_all(&self.pool)
                    .await?
            }
            (Some(thread_id), None) => {
                sqlx::query("SELECT * FROM schedules WHERE thread_id = ? ORDER BY COALESCE(not_before, created_at), id")
                    .bind(thread_id)
                    .fetch_all(&self.pool)
                    .await?
            }
            (None, Some(status)) => {
                sqlx::query("SELECT * FROM schedules WHERE status = ? ORDER BY COALESCE(not_before, created_at), id")
                    .bind(status.as_str())
                    .fetch_all(&self.pool)
                    .await?
            }
            (None, None) => {
                sqlx::query("SELECT * FROM schedules ORDER BY COALESCE(not_before, created_at), id")
                    .fetch_all(&self.pool)
                    .await?
            }
        };
        rows.iter().map(schedule_from_row).collect()
    }

    async fn list_undelivered_schedule_events(
        &self,
    ) -> Result<Vec<Event>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT e.rowid AS event_sequence, e.id, e.timestamp, e.actor,
                      e.type, e.topic, e.payload
               FROM events e
               JOIN threads t
                 ON t.root_turn_id = COALESCE(
                        e.root_turn_id,
                        json_extract(e.payload, '$.root_turn_id')
                    )
                AND t.status = 'open'
               WHERE e.topic = 'chat/schedule_due'
                 AND NOT EXISTS (
                     SELECT 1 FROM thread_signals s WHERE s.event_id = e.id
                 )
               ORDER BY e.rowid"#,
        )
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                let sequence = u64::try_from(row.get::<i64, _>("event_sequence"))?;
                let payload = serde_json::from_str::<serde_json::Map<String, JsonValue>>(
                    &row.get::<String, _>("payload"),
                )?;
                Ok(Event {
                    id: row.get("id"),
                    sequence: Some(sequence),
                    timestamp: parse_time(&row.get::<String, _>("timestamp")),
                    actor: row.get("actor"),
                    event_type: row.get("type"),
                    topic: row.get("topic"),
                    payload,
                })
            })
            .collect()
    }

    async fn list_context_schedules(
        &self,
        context_id: &str,
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT schedules.*
               FROM schedules
               INNER JOIN threads
                 ON threads.id = schedules.thread_id
               WHERE threads.context_id = ?
               ORDER BY COALESCE(schedules.not_before, schedules.created_at),
                        schedules.id"#,
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(schedule_from_row).collect()
    }

    async fn count_context_active_schedules(
        &self,
        context_id: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        Ok(usize::try_from(
            sqlx::query_scalar::<_, i64>(
                r#"SELECT COUNT(*) FROM schedules
                   INNER JOIN threads ON threads.id = schedules.thread_id
                   WHERE threads.context_id = ?
                     AND schedules.status IN ('queued', 'paused')"#,
            )
            .bind(context_id)
            .fetch_one(&self.pool)
            .await?,
        )?)
    }

    async fn list_context_schedule_inventory_bounded(
        &self,
        context_id: &str,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut query = crate::memory::directory::schedule_index::schedule_inventory_query!(
            sqlx::Sqlite,
            context_id,
            include_terminal,
            limit
        );
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(schedule_from_row)
            .collect()
    }

    async fn list_thread_schedules(
        &self,
        context_id: &str,
        thread_ids: &[String],
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for ids in thread_ids.chunks(64) {
            if ids.is_empty() {
                continue;
            }
            let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
            for (index, id) in ids.iter().enumerate() {
                if index > 0 {
                    query.push(" UNION ALL ");
                }
                query
                    .push("SELECT * FROM (SELECT s.* FROM schedules s JOIN threads t ON t.id=s.thread_id WHERE t.context_id=")
                    .push_bind(context_id)
                    .push(" AND s.thread_id=")
                    .push_bind(id)
                    .push(" ORDER BY s.created_at DESC,s.id DESC LIMIT 32) schedule_head");
            }
            records.extend(
                query
                    .build()
                    .fetch_all(&self.pool)
                    .await?
                    .iter()
                    .map(schedule_from_row)
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        Ok(records)
    }

    async fn wake_schedules_for_dependency(
        &self,
        dependency_thread_id: &str,
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        // One write statement avoids the deferred-transaction read/write
        // upgrade race (`SQLITE_BUSY`) when multiple workers observe the same
        // terminal dependency concurrently. Each successful statement owns a
        // distinct revision generation; Timer/owner fencing suppresses all
        // but the newest occurrence.
        let rows = sqlx::query(
            r#"UPDATE schedules
               SET revision = revision + 1, updated_at = ?
               WHERE status = 'queued' AND id IN (
                 SELECT schedule_id
                 FROM schedule_dependencies
                 WHERE dependency_thread_id = ?
               )
               RETURNING *"#,
        )
        .bind(now)
        .bind(dependency_thread_id)
        .fetch_all(&self.pool)
        .await?;
        let mut records = rows
            .iter()
            .map(schedule_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        records.sort_by(|left, right| left.id.cmp(&right.id));
        Ok(records)
    }

    async fn claim_schedule(
        &self,
        id: &str,
        expected_revision: u64,
        next_not_before: Option<DateTime<Utc>>,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let expected_revision = i64::try_from(expected_revision)
            .map_err(|_| "Schedule revision 超出 SQLite INTEGER 范围")?;
        let next_not_before =
            next_not_before.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let next_status = if next_not_before.is_some() {
            ScheduleStatus::Queued
        } else {
            ScheduleStatus::Dispatched
        };
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE schedules
               SET revision = revision + 1, status = ?,
                   not_before = COALESCE(?, not_before), updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'queued'
                 AND EXISTS (
                   SELECT 1 FROM threads
                   LEFT JOIN objectives ON objectives.id = threads.supervisor_id
                   WHERE threads.id = schedules.thread_id
                     AND (
                       threads.supervisor_kind <> 'objective'
                       OR (
                         objectives.status = 'active'
                         AND objectives.generation = threads.supervision_generation
                       )
                     )
                 )"#,
        )
        .bind(next_status.as_str())
        .bind(next_not_before)
        .bind(now)
        .bind(id)
        .bind(expected_revision)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 0 {
            return Ok(None);
        }
        let row = sqlx::query("SELECT * FROM schedules WHERE id = ?")
            .bind(id)
            .fetch_one(&self.pool)
            .await?;
        Ok(Some(schedule_from_row(&row)?))
    }

    async fn commit_scheduled_dispatch(
        &self,
        id: &str,
        expected_revision: u64,
        next_not_before: Option<DateTime<Utc>>,
        event: &Event,
        occurrence_thread: Option<&NewThread>,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let expected_revision = i64::try_from(expected_revision)
            .map_err(|_| "Schedule revision 超出 SQLite INTEGER 范围")?;
        let next_not_before =
            next_not_before.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let next_status = if next_not_before.is_some() {
            ScheduleStatus::Queued
        } else {
            ScheduleStatus::Dispatched
        };
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            r#"UPDATE schedules
               SET revision = revision + 1, status = ?,
                   not_before = COALESCE(?, not_before), updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'queued'
                 AND EXISTS (
                   SELECT 1 FROM threads
                   LEFT JOIN objectives ON objectives.id = threads.supervisor_id
                   WHERE threads.id = schedules.thread_id
                     AND (
                       threads.supervisor_kind <> 'objective'
                       OR (
                         objectives.status = 'active'
                         AND objectives.generation = threads.supervision_generation
                       )
                     )
                 )"#,
        )
        .bind(next_status.as_str())
        .bind(next_not_before)
        .bind(&now)
        .bind(id)
        .bind(expected_revision)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() == 0 {
            tx.rollback().await?;
            return Ok(None);
        }
        let row = sqlx::query("SELECT * FROM schedules WHERE id = ?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        let record = schedule_from_row(&row)?;
        let delivery_thread_id = if let Some(occurrence_thread) = occurrence_thread {
            ensure_thread_in_transaction(&mut tx, occurrence_thread)
                .await?
                .id
        } else {
            record.thread_id.clone()
        };
        // Carry schedule overrides through subsequent physical continuations,
        // not just the first activation produced by this timer.
        sqlx::query("UPDATE threads SET model_alias = COALESCE(?1, model_alias), reasoning_effort = COALESCE(?2, reasoning_effort), revision = revision + 1, updated_at = ?4 WHERE id = ?3 AND ((?1 IS NOT NULL AND ?1 IS NOT model_alias) OR (?2 IS NOT NULL AND ?2 IS NOT reasoning_effort))")
            .bind(event.payload.get("model_alias").and_then(JsonValue::as_str))
            .bind(event.payload.get("reasoning_effort").and_then(JsonValue::as_str))
            .bind(&delivery_thread_id)
            .bind(&now)
            .execute(&mut *tx).await?;
        append_event_in_transaction(&mut tx, event).await?;
        append_direct_thread_signal_in_transaction(&mut tx, event, &delivery_thread_id).await?;
        tx.commit().await?;
        Ok(Some(record))
    }
}
