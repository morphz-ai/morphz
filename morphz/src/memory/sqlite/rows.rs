use super::*;

pub(super) fn parse_session_status(value: &str) -> SessionStatus {
    match value {
        "archived" => SessionStatus::Archived,
        _ => SessionStatus::Active,
    }
}

pub(super) fn parse_session_attention_state(value: &str) -> SessionAttentionState {
    match value {
        "retired" => SessionAttentionState::Retired,
        _ => SessionAttentionState::Active,
    }
}

pub(super) fn parse_session_context_sharing(value: &str) -> SessionContextSharing {
    match value {
        "isolated" => SessionContextSharing::Isolated,
        _ => SessionContextSharing::Shared,
    }
}

pub(super) fn parse_thread_activation_status(
    value: &str,
) -> Result<ThreadActivationStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "queued" => Ok(ThreadActivationStatus::Queued),
        "running" => Ok(ThreadActivationStatus::Running),
        "waiting_tool" | "waiting_external" | "completed" | "succeeded" => {
            Ok(ThreadActivationStatus::Succeeded)
        }
        "cancelled" => Ok(ThreadActivationStatus::Cancelled),
        "failed" => Ok(ThreadActivationStatus::Failed),
        other => Err(format!("未知 Thread Activation 状态：'{other}'").into()),
    }
}

pub(super) fn thread_activation_status_storage(status: ThreadActivationStatus) -> &'static str {
    match status {
        ThreadActivationStatus::Queued => "queued",
        ThreadActivationStatus::Running => "running",
        ThreadActivationStatus::Succeeded => "completed",
        ThreadActivationStatus::Cancelled => "cancelled",
        ThreadActivationStatus::Failed => "failed",
    }
}

pub(super) fn parse_thread_signal_status(
    value: &str,
) -> Result<ThreadSignalStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "pending" => Ok(ThreadSignalStatus::Pending),
        "claimed" => Ok(ThreadSignalStatus::Claimed),
        "acknowledged" => Ok(ThreadSignalStatus::Acknowledged),
        other => Err(format!("未知 Thread Signal 状态：'{other}'").into()),
    }
}

pub(super) fn parse_thread_kind(
    value: &str,
) -> Result<ThreadKind, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "dialogue_turn" => Ok(ThreadKind::DialogueTurn),
        "execution" => Ok(ThreadKind::Execution),
        "delivery" => Ok(ThreadKind::Delivery),
        other => Err(format!("未知 Thread kind：'{other}'").into()),
    }
}

pub(super) fn parse_thread_lifecycle(
    value: &str,
) -> Result<ThreadLifecycle, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "open" => Ok(ThreadLifecycle::Open),
        "completed" => Ok(ThreadLifecycle::Completed),
        "failed" => Ok(ThreadLifecycle::Failed),
        "cancelled" => Ok(ThreadLifecycle::Cancelled),
        other => Err(format!("未知 Thread lifecycle：'{other}'").into()),
    }
}

pub(super) fn parse_thread_control_state(
    value: &str,
) -> Result<ThreadControlState, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "active" => Ok(ThreadControlState::Active),
        "paused" => Ok(ThreadControlState::Paused),
        other => Err(format!("未知 Thread control state：'{other}'").into()),
    }
}

pub(super) fn parse_thread_lifetime(
    value: &str,
) -> Result<ThreadLifetime, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "attached" => Ok(ThreadLifetime::Attached),
        "durable" => Ok(ThreadLifetime::Durable),
        "disposable" => Ok(ThreadLifetime::Disposable),
        other => Err(format!("未知 Thread lifetime：'{other}'").into()),
    }
}

pub(super) fn parse_thread_supervisor_kind(
    value: &str,
) -> Result<ThreadSupervisorKind, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "thread" => Ok(ThreadSupervisorKind::Thread),
        "evaluation" => Ok(ThreadSupervisorKind::Evaluation),
        "objective" => Ok(ThreadSupervisorKind::Objective),
        "runtime" => Ok(ThreadSupervisorKind::Runtime),
        "none" => Ok(ThreadSupervisorKind::None),
        "legacy" => Ok(ThreadSupervisorKind::Legacy),
        other => Err(format!("未知 Thread supervisor kind：'{other}'").into()),
    }
}

pub(super) fn parse_delivery_status(
    value: &str,
) -> Result<DeliveryStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "none" => Ok(DeliveryStatus::None),
        "pending" => Ok(DeliveryStatus::Pending),
        "deferred" => Ok(DeliveryStatus::Deferred),
        "delivered" => Ok(DeliveryStatus::Delivered),
        other => Err(format!("未知 Thread delivery status：'{other}'").into()),
    }
}

pub(super) fn parse_schedule_status(
    value: &str,
) -> Result<ScheduleStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "queued" => Ok(ScheduleStatus::Queued),
        "paused" => Ok(ScheduleStatus::Paused),
        "dispatched" => Ok(ScheduleStatus::Dispatched),
        "completed" => Ok(ScheduleStatus::Completed),
        "cancelled" => Ok(ScheduleStatus::Cancelled),
        other => Err(format!("未知 Schedule status：'{other}'").into()),
    }
}

pub(super) fn parse_delegation_status(value: &str) -> DelegationStatus {
    match value {
        "running" => DelegationStatus::Running,
        "completed" => DelegationStatus::Completed,
        "failed" => DelegationStatus::Failed,
        "cancelled" => DelegationStatus::Cancelled,
        _ => DelegationStatus::Queued,
    }
}

pub(super) fn parse_objective_status(
    value: &str,
) -> Result<ObjectiveStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "active" => Ok(ObjectiveStatus::Active),
        "paused" => Ok(ObjectiveStatus::Paused),
        "blocked" => Ok(ObjectiveStatus::Blocked),
        "completed" => Ok(ObjectiveStatus::Completed),
        "cancelled" => Ok(ObjectiveStatus::Cancelled),
        "failed" => Ok(ObjectiveStatus::Failed),
        other => Err(format!("未知 Objective 状态：'{other}'").into()),
    }
}

pub(super) fn sqlite_u64(
    row: &sqlx::sqlite::SqliteRow,
    column: &str,
) -> Result<u64, Box<dyn std::error::Error + Send + Sync>> {
    let value = row.get::<i64, _>(column);
    u64::try_from(value).map_err(|_| format!("Objective 字段 '{column}' 不能为负数").into())
}

pub(super) fn sqlite_optional_u64(
    row: &sqlx::sqlite::SqliteRow,
    column: &str,
) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>> {
    row.get::<Option<i64>, _>(column)
        .map(|value| {
            u64::try_from(value).map_err(|_| format!("Objective 字段 '{column}' 不能为负数"))
        })
        .transpose()
        .map_err(Into::into)
}

pub(super) fn agent_from_row(row: &sqlx::sqlite::SqliteRow) -> AgentRecord {
    AgentRecord {
        id: row.get("id"),
        title: row.get("title"),
        status: parse_session_status(row.get::<String, _>("status").as_str()),
        root_context_id: row.get("root_context_id"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    }
}

pub(super) fn delegation_from_row(row: &sqlx::sqlite::SqliteRow) -> DelegationRecord {
    DelegationRecord {
        id: row.get("id"),
        agent_id: row.get("agent_id"),
        parent_context_id: row.get("parent_context_id"),
        parent_session_id: row.get("parent_session_id"),
        child_context_id: row.get("child_context_id"),
        child_session_id: row.get("child_session_id"),
        initiating_principal_id: row.get("initiating_principal_id"),
        task: row.get("task"),
        success_when: row.get("success_when"),
        context_scope: row.get("context_scope"),
        status: parse_delegation_status(row.get::<String, _>("status").as_str()),
        result_event_id: row.get("result_event_id"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    }
}

pub(super) fn session_from_row(row: &sqlx::sqlite::SqliteRow) -> SessionRecord {
    SessionRecord {
        id: row.get("id"),
        agent_id: row.get("agent_id"),
        context_id: row.get("context_id"),
        parent_session_id: row.get("parent_session_id"),
        title: row.get("title"),
        status: parse_session_status(row.get::<String, _>("status").as_str()),
        model_alias: row.get("model_alias"),
        reasoning_effort: row.get("reasoning_effort"),
        permission_mode: row
            .get::<Option<String>, _>("permission_mode")
            .as_deref()
            .map(crate::permission::PermissionMode::parse)
            .transpose()
            .expect("persisted Session permission_mode must satisfy its CHECK constraint"),
        sandbox_mode: row
            .get::<Option<String>, _>("sandbox_mode")
            .as_deref()
            .map(crate::permission::SandboxMode::parse)
            .transpose()
            .expect("persisted Session sandbox_mode must satisfy its CHECK constraint"),
        default_target_id: row.get("default_target_id"),
        context_sharing: parse_session_context_sharing(&row.get::<String, _>("context_sharing")),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        last_activity_at: parse_time(&row.get::<String, _>("last_activity_at")),
        attention_state: parse_session_attention_state(&row.get::<String, _>("attention_state")),
        attention_revision: u64::try_from(row.get::<i64, _>("attention_revision"))
            .expect("Session attention revision 不能为负数"),
        attention_reason: row.get("attention_reason"),
        attention_changed_at: row
            .get::<Option<String>, _>("attention_changed_at")
            .map(|value| parse_time(&value)),
        attention_event_id: row.get("attention_event_id"),
    }
}

pub(super) fn principal_from_row(row: &sqlx::sqlite::SqliteRow) -> PrincipalRecord {
    PrincipalRecord {
        id: row.get("id"),
        provider_id: row.get("provider_id"),
        assurance: row.get("assurance"),
        display_name: row.get("display_name"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    }
}

pub(super) fn session_principal_binding_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> SessionPrincipalBinding {
    SessionPrincipalBinding {
        session_id: row.get("session_id"),
        principal_id: row.get("principal_id"),
        bound_at: parse_time(&row.get::<String, _>("bound_at")),
        unbound_at: row
            .get::<Option<String>, _>("unbound_at")
            .map(|value| parse_time(&value)),
    }
}

pub(super) fn thread_activation_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ThreadActivationRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ThreadActivationRecord {
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        generation: sqlite_u64(row, "generation")?,
        agent_id: row.get("agent_id"),
        context_id: row.get("context_id"),
        session_id: row.get("session_id"),
        initiating_principal_id: row.get("initiating_principal_id"),
        trigger_event_id: row.get("trigger_event_id"),
        trigger_sequence: sqlite_u64(row, "trigger_sequence")?,
        trigger_kind: row.get("trigger_kind"),
        parent_activation_id: row.get("parent_activation_id"),
        root_turn_id: row.get("root_turn_id"),
        model_alias: row.try_get("model_alias").unwrap_or(None),
        reasoning_effort: row.try_get("reasoning_effort").unwrap_or(None),
        context_snapshot_version: sqlite_optional_u64(row, "context_snapshot_version")?,
        status: parse_thread_activation_status(&row.get::<String, _>("status"))?,
        claimed_by: row.get("claimed_by"),
        lease_expires_at: row
            .get::<Option<String>, _>("lease_expires_at")
            .map(|value| parse_time(&value)),
        dialogue_lane_released_at: row
            .get::<Option<String>, _>("dialogue_lane_released_at")
            .map(|value| parse_time(&value)),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) fn thread_signal_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ThreadSignalRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ThreadSignalRecord {
        id: row.get("id"),
        thread_id: row.get("thread_id"),
        thread_generation: sqlite_u64(row, "thread_generation")?,
        event_id: row.get("event_id"),
        principal_id: row.get("principal_id"),
        sequence: sqlite_u64(row, "sequence")?,
        kind: row.get("kind"),
        parent_activation_id: row.get("parent_activation_id"),
        status: parse_thread_signal_status(&row.get::<String, _>("status"))?,
        created_at: parse_time(&row.get::<String, _>("created_at")),
        claimed_at: row
            .get::<Option<String>, _>("claimed_at")
            .map(|value| parse_time(&value)),
        acknowledged_at: row
            .get::<Option<String>, _>("acknowledged_at")
            .map(|value| parse_time(&value)),
    })
}

pub(super) fn thread_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ThreadRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ThreadRecord {
        response_annotations: row.get::<String, _>("response_annotations").parse()?,
        model_alias: row.get("model_alias"),
        reasoning_effort: row.get("reasoning_effort"),
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        generation: sqlite_u64(row, "generation")?,
        agent_id: row.get("agent_id"),
        context_id: row.get("context_id"),
        session_id: row.get("session_id"),
        initiating_principal_id: row.get("initiating_principal_id"),
        root_turn_id: row.get("root_turn_id"),
        kind: parse_thread_kind(&row.get::<String, _>("kind"))?,
        lifecycle: parse_thread_lifecycle(&row.get::<String, _>("status"))?,
        control_state: parse_thread_control_state(&row.get::<String, _>("control_state"))?,
        executor_kind: row.get("executor_kind"),
        executor_id: row.get("executor_id"),
        target_id: row.get("target_id"),
        supervision: ThreadSupervision {
            lifetime: parse_thread_lifetime(&row.get::<String, _>("lifetime"))?,
            supervisor_kind: parse_thread_supervisor_kind(
                &row.get::<String, _>("supervisor_kind"),
            )?,
            supervisor_id: row.get("supervisor_id"),
            generation: sqlite_u64(row, "supervision_generation")?,
            origin_evaluation_id: row.get("origin_evaluation_id"),
            parent_thread_id: row.get("parent_thread_id"),
            thread_group_id: row.get("thread_group_id"),
            completion_contract: serde_json::from_str(
                &row.get::<String, _>("completion_contract_json"),
            )?,
        },
        result_text: row.get("result_text"),
        result_event_id: row.get("result_event_id"),
        delivery_status: parse_delivery_status(&row.get::<String, _>("delivery_status"))?,
        delivery_event_id: row.get("delivery_event_id"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) async fn ensure_thread_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    thread: &NewThread,
) -> Result<ThreadRecord, Box<dyn std::error::Error + Send + Sync>> {
    thread.supervision.validate(thread.kind)?;
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let completion_contract_json = serde_json::to_string(&thread.supervision.completion_contract)?;
    sqlx::query(
        r#"INSERT OR IGNORE INTO threads
           (response_annotations, model_alias, reasoning_effort, id, revision, agent_id, context_id, session_id, initiating_principal_id, root_turn_id,
            kind, status, executor_kind, executor_id, target_id,
            lifetime, supervisor_kind, supervisor_id, supervision_generation,
            origin_evaluation_id, parent_thread_id, thread_group_id, completion_contract_json,
            delivery_status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', ?, ?)"#,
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
    .execute(&mut **tx)
    .await?;
    let row = sqlx::query("SELECT * FROM threads WHERE root_turn_id = ?")
        .bind(&thread.root_turn_id)
        .fetch_one(&mut **tx)
        .await?;
    let existing = thread_from_row(&row)?;
    if existing.context_id != thread.context_id
        || existing.response_annotations != thread.response_annotations
        || existing.session_id != thread.session_id
        || existing.agent_id != thread.agent_id
        || existing.initiating_principal_id != thread.initiating_principal_id
        || existing.kind != thread.kind
        || existing.supervision != thread.supervision
    {
        return Err(format!(
            "Root Turn '{}' 已被不同 Thread 路由占用",
            thread.root_turn_id
        )
        .into());
    }
    Ok(existing)
}

pub(super) fn schedule_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ScheduleRecord, Box<dyn std::error::Error + Send + Sync>> {
    let dependency_thread_ids =
        serde_json::from_str::<Vec<String>>(&row.get::<String, _>("dependency_thread_ids_json"))?;
    Ok(ScheduleRecord {
        reasoning_effort: row.get("reasoning_effort"),
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        thread_id: row.get("thread_id"),
        source_turn_id: row.get("source_turn_id"),
        intent: row.get("intent"),
        model_alias: row.try_get("model_alias").unwrap_or(None),
        status: parse_schedule_status(&row.get::<String, _>("status"))?,
        not_before: row
            .get::<Option<String>, _>("not_before")
            .map(|value| parse_time(&value)),
        interval_seconds: sqlite_optional_u64(row, "interval_seconds")?,
        dependency_thread_ids,
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) fn parse_thread_group_policy(
    value: &str,
) -> Result<ThreadGroupPolicy, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "all" => Ok(ThreadGroupPolicy::All),
        "any" => Ok(ThreadGroupPolicy::Any),
        other => Err(format!("未知 Thread Group policy：'{other}'").into()),
    }
}

pub(super) fn parse_thread_group_status(
    value: &str,
) -> Result<ThreadGroupStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "open" => Ok(ThreadGroupStatus::Open),
        "satisfied" => Ok(ThreadGroupStatus::Satisfied),
        "failed" => Ok(ThreadGroupStatus::Failed),
        "cancelled" => Ok(ThreadGroupStatus::Cancelled),
        other => Err(format!("未知 Thread Group status：'{other}'").into()),
    }
}

pub(super) fn parse_thread_group_member_status(
    value: &str,
) -> Result<ThreadGroupMemberStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "pending" => Ok(ThreadGroupMemberStatus::Pending),
        "completed" => Ok(ThreadGroupMemberStatus::Completed),
        "failed" => Ok(ThreadGroupMemberStatus::Failed),
        "cancelled" => Ok(ThreadGroupMemberStatus::Cancelled),
        other => Err(format!("未知 Thread Group member status：'{other}'").into()),
    }
}

pub(super) fn thread_group_from_row(
    row: &SqliteRow,
) -> Result<ThreadGroupRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ThreadGroupRecord {
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        context_id: row.get("context_id"),
        session_id: row.get("session_id"),
        supervisor_kind: parse_thread_supervisor_kind(&row.get::<String, _>("supervisor_kind"))?,
        supervisor_id: row.get("supervisor_id"),
        generation: sqlite_u64(row, "generation")?,
        policy: parse_thread_group_policy(&row.get::<String, _>("policy"))?,
        required_count: sqlite_u64(row, "required_count")?,
        terminal_count: sqlite_u64(row, "terminal_count")?,
        successful_count: sqlite_u64(row, "successful_count")?,
        status: parse_thread_group_status(&row.get::<String, _>("status"))?,
        completion_contract: serde_json::from_str(
            &row.get::<String, _>("completion_contract_json"),
        )?,
        terminal_summary: serde_json::from_str(&row.get::<String, _>("terminal_summary_json"))?,
        barrier_event_id: row.get("barrier_event_id"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        satisfied_at: row
            .get::<Option<String>, _>("satisfied_at")
            .map(|value| parse_time(&value)),
    })
}

pub(super) fn thread_group_member_from_row(
    row: &SqliteRow,
) -> Result<ThreadGroupMemberRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ThreadGroupMemberRecord {
        group_id: row.get("group_id"),
        thread_id: row.get("thread_id"),
        ordinal: sqlite_u64(row, "ordinal")?,
        required: row.get::<i64, _>("required") != 0,
        status: parse_thread_group_member_status(&row.get::<String, _>("status"))?,
        outcome_id: row.get("outcome_id"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) fn thread_outcome_from_row(
    row: &SqliteRow,
) -> Result<ThreadOutcomeRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ThreadOutcomeRecord {
        id: row.get("outcome_id"),
        thread_id: row.get("thread_id"),
        thread_generation: sqlite_u64(row, "thread_generation")?,
        root_turn_id: row.get("root_turn_id"),
        activation_id: row.get("activation_id"),
        session_id: row.get("session_id"),
        terminal_kind: parse_thread_lifecycle(&row.get::<String, _>("terminal_kind"))?,
        disposition: row.get("disposition"),
        summary: row.get("summary"),
        result_event_id: row.get("event_id"),
        artifact_refs: serde_json::from_str(&row.get::<String, _>("artifact_refs_json"))?,
        evidence_refs: serde_json::from_str(&row.get::<String, _>("evidence_refs_json"))?,
        check_results: serde_json::from_str(&row.get::<String, _>("check_results_json"))?,
        unresolved_failures: serde_json::from_str(
            &row.get::<String, _>("unresolved_failures_json"),
        )?,
        terminal_event_sequence: sqlite_optional_u64(row, "terminal_event_sequence")?,
        created_at: parse_time(&row.get::<String, _>("created_at")),
        delivered_at: row
            .get::<Option<String>, _>("delivered_at")
            .map(|value| parse_time(&value)),
    })
}

pub(super) async fn schedule_mutation_failure(
    store: &SqliteStore,
    id: &str,
    expected_revision: u64,
    reason: impl Into<String>,
) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
    Ok(match store.get_schedule(id).await? {
        Some(current) if current.revision != expected_revision => {
            ScheduleMutation::Conflict { current }
        }
        Some(current) => ScheduleMutation::Rejected {
            current,
            reason: reason.into(),
        },
        None => ScheduleMutation::NotFound,
    })
}

pub(super) fn context_from_row(row: &sqlx::sqlite::SqliteRow) -> CognitiveContextRecord {
    CognitiveContextRecord {
        id: row.get("id"),
        agent_id: row.get("agent_id"),
        title: row.get("title"),
        status: parse_session_status(row.get::<String, _>("status").as_str()),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        seed_context_id: row.get("seed_context_id"),
        seed_context_version: row
            .get::<Option<i64>, _>("seed_context_version")
            .and_then(|version| u64::try_from(version).ok()),
        seed_snapshot_hash: row.get("seed_snapshot_hash"),
        seed_projection: row.get("seed_projection"),
        requested_hard_token_limit: row
            .get::<Option<i64>, _>("requested_hard_token_limit")
            .and_then(|value| u64::try_from(value).ok()),
        token_budget_revision: u64::try_from(row.get::<i64, _>("token_budget_revision"))
            .expect("Context token budget revision 不能为负数"),
    }
}

pub(super) fn objective_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ObjectiveRecord, Box<dyn std::error::Error + Send + Sync>> {
    let wait_condition = row
        .get::<Option<String>, _>("wait_condition_json")
        .map(|json| serde_json::from_str::<ObjectiveWaitCondition>(&json))
        .transpose()?;
    let completion_intent = row
        .get::<Option<String>, _>("completion_intent_json")
        .map(|json| serde_json::from_str::<ObjectiveCompletionIntent>(&json))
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
        revision: sqlite_u64(row, "revision")?,
        generation: sqlite_u64(row, "generation")?,
        status: parse_objective_status(&row.get::<String, _>("status"))?,
        status_reason: row.get("status_reason"),
        wait_condition,
        completion_intent,
        active_evaluation_id: row.get("active_evaluation_id"),
        evaluation_lease_expires_at: row
            .get::<Option<String>, _>("evaluation_lease_expires_at")
            .as_deref()
            .map(parse_time),
        continuation_sequence: sqlite_u64(row, "continuation_sequence")?,
        token_budget: sqlite_optional_u64(row, "token_budget")?,
        tokens_used: sqlite_u64(row, "tokens_used")?,
        time_used_seconds: sqlite_u64(row, "time_used_seconds")?,
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) fn scheduler_dependency_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<SchedulerDependencyRecord, Box<dyn std::error::Error + Send + Sync>> {
    let owner_kind = row.get::<String, _>("owner_kind");
    let dependency_kind = row.get::<String, _>("dependency_kind");
    let status = row.get::<String, _>("status");
    Ok(SchedulerDependencyRecord {
        id: row.get("id"),
        owner_kind: SchedulerDependencyOwnerKind::parse(&owner_kind)
            .ok_or_else(|| format!("未知 Scheduler dependency owner kind: {owner_kind}"))?,
        owner_id: row.get("owner_id"),
        owner_generation: sqlite_u64(row, "owner_generation")?,
        dependency_kind: SchedulerDependencyKind::parse(&dependency_kind)
            .ok_or_else(|| format!("未知 Scheduler dependency kind: {dependency_kind}"))?,
        dependency_id: row.get("dependency_id"),
        dependency_generation: sqlite_u64(row, "dependency_generation")?,
        required: row.get::<i64, _>("required") != 0,
        status: SchedulerDependencyStatus::parse(&status)
            .ok_or_else(|| format!("未知 Scheduler dependency status: {status}"))?,
        metadata: serde_json::from_str(&row.get::<String, _>("metadata_json"))?,
        satisfied_by_event_id: row.get("satisfied_by_event_id"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        satisfied_at: row
            .get::<Option<String>, _>("satisfied_at")
            .as_deref()
            .map(parse_time),
    })
}

pub(super) fn parse_execution_job_status(
    value: &str,
) -> Result<ExecutionJobStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "queued" => Ok(ExecutionJobStatus::Queued),
        "waiting_approval" => Ok(ExecutionJobStatus::WaitingApproval),
        "running" => Ok(ExecutionJobStatus::Running),
        "succeeded" => Ok(ExecutionJobStatus::Succeeded),
        "failed" => Ok(ExecutionJobStatus::Failed),
        "cancelled" => Ok(ExecutionJobStatus::Cancelled),
        "lost" => Ok(ExecutionJobStatus::Lost),
        other => Err(format!("未知 Execution Job status：'{other}'").into()),
    }
}

pub(super) fn parse_execution_target_kind(
    value: &str,
) -> Result<ExecutionTargetKind, Box<dyn std::error::Error + Send + Sync>> {
    ExecutionTargetKind::parse(value)
        .ok_or_else(|| format!("未知 Execution Target 类型: {value}").into())
}

pub(super) fn parse_execution_target_status(
    value: &str,
) -> Result<ExecutionTargetStatus, Box<dyn std::error::Error + Send + Sync>> {
    ExecutionTargetStatus::parse(value)
        .ok_or_else(|| format!("未知 Execution Target 状态: {value}").into())
}

pub(super) fn parse_execution_node_status(
    value: &str,
) -> Result<ExecutionNodeStatus, Box<dyn std::error::Error + Send + Sync>> {
    ExecutionNodeStatus::parse(value)
        .ok_or_else(|| format!("未知 Execution Node 状态: {value}").into())
}

pub(super) fn parse_edge_command_status(
    value: &str,
) -> Result<EdgeCommandStatus, Box<dyn std::error::Error + Send + Sync>> {
    EdgeCommandStatus::parse(value).ok_or_else(|| format!("未知 Edge Command 状态: {value}").into())
}

pub(super) fn parse_execution_retry_safety(
    value: &str,
) -> Result<ExecutionRetrySafety, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "idempotent" => Ok(ExecutionRetrySafety::Idempotent),
        "reconcile_required" => Ok(ExecutionRetrySafety::ReconcileRequired),
        "at_most_once" => Ok(ExecutionRetrySafety::AtMostOnce),
        other => Err(format!("未知 Execution Job retry safety：'{other}'").into()),
    }
}

pub(super) fn parse_action_group_status(
    value: &str,
) -> Result<ActionGroupStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "running" => Ok(ActionGroupStatus::Running),
        "settled" => Ok(ActionGroupStatus::Settled),
        "cancelled" => Ok(ActionGroupStatus::Cancelled),
        "lost" => Ok(ActionGroupStatus::Lost),
        other => Err(format!("未知 Action Group status：'{other}'").into()),
    }
}

pub(super) fn parse_action_group_member_status(
    value: &str,
) -> Result<ActionGroupMemberStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "pending" => Ok(ActionGroupMemberStatus::Pending),
        "succeeded" => Ok(ActionGroupMemberStatus::Succeeded),
        "failed" => Ok(ActionGroupMemberStatus::Failed),
        "cancelled" => Ok(ActionGroupMemberStatus::Cancelled),
        "lost" => Ok(ActionGroupMemberStatus::Lost),
        "skipped" => Ok(ActionGroupMemberStatus::Skipped),
        other => Err(format!("未知 Action Group member status：'{other}'").into()),
    }
}

pub(super) fn action_group_from_row(
    row: &SqliteRow,
) -> Result<ActionGroupRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ActionGroupRecord {
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        activation_id: row.get("activation_id"),
        thread_id: row.get("thread_id"),
        agent_id: row.get("agent_id"),
        context_id: row.get("context_id"),
        session_id: row.get("session_id"),
        assistant_call_event_id: row.get("assistant_call_event_id"),
        objective_id: row.get("objective_id"),
        objective_evaluation_id: row.get("objective_evaluation_id"),
        objective_revision: row
            .get::<Option<i64>, _>("objective_revision")
            .map(|value| u64::try_from(value).map_err(|_| "Objective revision 小于零"))
            .transpose()?,
        status: parse_action_group_status(&row.get::<String, _>("status"))?,
        member_count: sqlite_u64(row, "member_count")?,
        terminal_member_count: sqlite_u64(row, "terminal_member_count")?,
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        settled_at: row
            .get::<Option<String>, _>("settled_at")
            .as_deref()
            .map(parse_time),
    })
}

pub(super) fn action_group_member_from_row(
    row: &SqliteRow,
) -> Result<ActionGroupMemberRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ActionGroupMemberRecord {
        group_id: row.get("group_id"),
        ordinal: sqlite_u64(row, "ordinal")?,
        tool_call_id: row.get("tool_call_id"),
        tool_name: row.get("tool_name"),
        execution_job_id: row.get("execution_job_id"),
        status: parse_action_group_member_status(&row.get::<String, _>("status"))?,
        result_event_id: row.get("result_event_id"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) fn parse_approval_status(
    value: &str,
) -> Result<ApprovalStatus, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "pending_auto" => Ok(ApprovalStatus::PendingAuto),
        "pending_human" => Ok(ApprovalStatus::PendingHuman),
        "allowed" => Ok(ApprovalStatus::Allowed),
        "denied" => Ok(ApprovalStatus::Denied),
        "cancelled" => Ok(ApprovalStatus::Cancelled),
        other => Err(format!("未知 Approval status：'{other}'").into()),
    }
}

pub(super) fn approval_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ApprovalRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ApprovalRecord {
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        job_id: row.get("job_id"),
        request_digest: row.get("request_digest"),
        policy_digest: row.get("policy_digest"),
        action: serde_json::from_str(&row.get::<String, _>("action_json"))?,
        requested: serde_json::from_str(&row.get::<String, _>("requested_json"))?,
        justification: row.get("justification"),
        status: parse_approval_status(&row.get::<String, _>("status"))?,
        rationale: row.get("rationale"),
        risk_tags: serde_json::from_str(&row.get::<String, _>("risk_tags_json"))?,
        grant_id: row.get("grant_id"),
        grant_consumed_at: row
            .get::<Option<String>, _>("grant_consumed_at")
            .as_deref()
            .map(parse_time),
        consumed_by_claim_token: row.get("consumed_by_claim_token"),
        cancel_reason: row.get("cancel_reason"),
        last_error: row.get("last_error"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        decided_at: row
            .get::<Option<String>, _>("decided_at")
            .as_deref()
            .map(parse_time),
        cancelled_at: row
            .get::<Option<String>, _>("cancelled_at")
            .as_deref()
            .map(parse_time),
    })
}

pub(super) fn capability_lease_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<CapabilityLeaseRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(CapabilityLeaseRecord {
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        principal_id: row.get("principal_id"),
        agent_id: row.get("agent_id"),
        scope: CapabilityLeaseScope::parse(&row.get::<String, _>("scope"))
            .ok_or("unknown Capability Lease scope")?,
        session_id: row.get("session_id"),
        thread_id: row.get("thread_id"),
        scope_id: row.get("scope_id"),
        target_id: row.get("target_id"),
        capabilities: serde_json::from_str(&row.get::<String, _>("capabilities_json"))?,
        requested: serde_json::from_str(&row.get::<String, _>("requested_json"))?,
        policy_digest: row.get("policy_digest"),
        status: CapabilityLeaseStatus::parse(&row.get::<String, _>("status"))
            .ok_or("未知 Capability Lease status")?,
        issued_by_approval_id: row.get("issued_by_approval_id"),
        issued_at: parse_time(&row.get::<String, _>("issued_at")),
        expires_at: parse_time(&row.get::<String, _>("expires_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        revoked_at: row
            .get::<Option<String>, _>("revoked_at")
            .as_deref()
            .map(parse_time),
        revoke_reason: row.get("revoke_reason"),
    })
}

pub(super) fn execution_job_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ExecutionJobRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ExecutionJobRecord {
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        activation_id: row.get("activation_id"),
        thread_id: row.get("thread_id"),
        agent_id: row.get("agent_id"),
        context_id: row.get("context_id"),
        session_id: row.get("session_id"),
        initiating_principal_id: row.get("initiating_principal_id"),
        target_id: row.get("target_id"),
        tool_call_id: row.get("tool_call_id"),
        tool_name: row.get("tool_name"),
        request: serde_json::from_str(&row.get::<String, _>("request_json"))?,
        status: parse_execution_job_status(&row.get::<String, _>("status"))?,
        retry_safety: parse_execution_retry_safety(&row.get::<String, _>("retry_safety"))?,
        claimed_by: row.get("claimed_by"),
        claim_token: row.get("claim_token"),
        lease_expires_at: row
            .get::<Option<String>, _>("lease_expires_at")
            .as_deref()
            .map(parse_time),
        heartbeat_at: row
            .get::<Option<String>, _>("heartbeat_at")
            .as_deref()
            .map(parse_time),
        approval_ref: row.get("approval_ref"),
        side_effect_started_at: row
            .get::<Option<String>, _>("side_effect_started_at")
            .as_deref()
            .map(parse_time),
        cancel_requested_at: row
            .get::<Option<String>, _>("cancel_requested_at")
            .as_deref()
            .map(parse_time),
        cancel_reason: row.get("cancel_reason"),
        progress_ref: row.get("progress_ref"),
        checkpoint_generation: row
            .get::<Option<i64>, _>("checkpoint_generation")
            .map(u64::try_from)
            .transpose()
            .map_err(|_| "Execution Job checkpoint_generation 不能为负数")?,
        checkpoint_due_at: row
            .get::<Option<String>, _>("checkpoint_due_at")
            .as_deref()
            .map(parse_time),
        result_event_id: row.get("result_event_id"),
        result_refs: serde_json::from_str(&row.get::<String, _>("result_refs_json"))?,
        error: row.get("error"),
        exit_code: row.get("exit_code"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        started_at: row
            .get::<Option<String>, _>("started_at")
            .as_deref()
            .map(parse_time),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        finished_at: row
            .get::<Option<String>, _>("finished_at")
            .as_deref()
            .map(parse_time),
    })
}

pub(super) fn execution_job_monitor_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ExecutionJobMonitorRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ExecutionJobMonitorRecord {
        id: row.get("id"),
        activation_id: row.get("activation_id"),
        thread_id: row.get("thread_id"),
        context_id: row.get("context_id"),
        session_id: row.get("session_id"),
        target_id: row.get("target_id"),
        tool_name: row.get("tool_name"),
        status: parse_execution_job_status(&row.get::<String, _>("status"))?,
        progress_ref: row.get("progress_ref"),
        error: row.get("error"),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        checkpoint_generation: row
            .get::<Option<i64>, _>("checkpoint_generation")
            .map(u64::try_from)
            .transpose()
            .map_err(|_| "Execution Job checkpoint_generation 不能为负数")?,
        checkpoint_due_at: row
            .get::<Option<String>, _>("checkpoint_due_at")
            .as_deref()
            .map(parse_time),
    })
}

pub(super) fn execution_target_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ExecutionTargetRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ExecutionTargetRecord {
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        owner_principal_id: row.get("owner_principal_id"),
        provider_node_id: row.get("provider_node_id"),
        kind: parse_execution_target_kind(&row.get::<String, _>("kind"))?,
        name: row.get("name"),
        status: parse_execution_target_status(&row.get::<String, _>("status"))?,
        platform: row.get("platform"),
        workspace_root: row.get("workspace_root"),
        capabilities: serde_json::from_str(&row.get::<String, _>("capabilities_json"))?,
        metadata: serde_json::from_str(&row.get::<String, _>("metadata_json"))?,
        policy_digest: row.get("policy_digest"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        last_seen_at: row
            .get::<Option<String>, _>("last_seen_at")
            .as_deref()
            .map(parse_time),
    })
}

pub(super) fn execution_target_authorization_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ExecutionTargetAuthorizationRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ExecutionTargetAuthorizationRecord {
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        target_id: row.get("target_id"),
        owner_principal_id: row.get("owner_principal_id"),
        scope: ExecutionTargetAuthorizationScope::parse(&row.get::<String, _>("scope"))
            .ok_or("未知 Execution Target authorization scope")?,
        scope_id: row.get("scope_id"),
        status: ExecutionTargetAuthorizationStatus::parse(&row.get::<String, _>("status"))
            .ok_or("未知 Execution Target authorization status")?,
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        revoked_at: row
            .get::<Option<String>, _>("revoked_at")
            .as_deref()
            .map(parse_time),
        revoke_reason: row.get("revoke_reason"),
    })
}

pub(super) fn execution_node_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ExecutionNodeRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ExecutionNodeRecord {
        id: row.get("id"),
        revision: sqlite_u64(row, "revision")?,
        owner_principal_id: row.get("owner_principal_id"),
        name: row.get("name"),
        status: parse_execution_node_status(&row.get::<String, _>("status"))?,
        device_key_fingerprint: row.get("device_key_fingerprint"),
        device_public_key: row.get("device_public_key"),
        protocol_version: u32::try_from(row.get::<i64, _>("protocol_version"))?,
        platform: row.get("platform"),
        capabilities: serde_json::from_str(&row.get::<String, _>("capabilities_json"))?,
        metadata: serde_json::from_str(&row.get::<String, _>("metadata_json"))?,
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        last_seen_at: row
            .get::<Option<String>, _>("last_seen_at")
            .as_deref()
            .map(parse_time),
    })
}

pub(super) fn edge_command_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<EdgeCommandRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(EdgeCommandRecord {
        job_id: row.get("job_id"),
        revision: sqlite_u64(row, "revision")?,
        target_id: row.get("target_id"),
        provider_node_id: row.get("provider_node_id"),
        tool_name: row.get("tool_name"),
        arguments: row.get("arguments"),
        route: serde_json::from_str(&row.get::<String, _>("route_json"))?,
        status: parse_edge_command_status(&row.get::<String, _>("status"))?,
        claimed_by: row.get("claimed_by"),
        claim_token: row.get("claim_token"),
        lease_expires_at: row
            .get::<Option<String>, _>("lease_expires_at")
            .as_deref()
            .map(parse_time),
        heartbeat_at: row
            .get::<Option<String>, _>("heartbeat_at")
            .as_deref()
            .map(parse_time),
        side_effect_started_at: row
            .get::<Option<String>, _>("side_effect_started_at")
            .as_deref()
            .map(parse_time),
        progress: row.get("progress"),
        output: row.get("output"),
        error: row.get("error"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        finished_at: row
            .get::<Option<String>, _>("finished_at")
            .as_deref()
            .map(parse_time),
    })
}

pub(super) fn edge_output_chunk_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<EdgeCommandOutputChunk, Box<dyn std::error::Error + Send + Sync>> {
    Ok(EdgeCommandOutputChunk {
        job_id: row.get("job_id"),
        sequence: sqlite_u64(row, "sequence")?,
        stream: EdgeOutputStream::parse(&row.get::<String, _>("stream"))
            .ok_or("unknown Edge output stream")?,
        text: row.get("text"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
    })
}

pub(super) fn runtime_timer_from_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<RuntimeTimerRecord, Box<dyn std::error::Error + Send + Sync>> {
    let generation = u64::try_from(row.get::<i64, _>("generation"))
        .map_err(|_| "Runtime Timer generation 不能为负数")?;
    let kind = match row.get::<String, _>("kind").as_str() {
        "schedule" => RuntimeTimerKind::Schedule,
        "objective_wait" => RuntimeTimerKind::ObjectiveWait,
        "objective_lease" => RuntimeTimerKind::ObjectiveLease,
        "background_wake" => RuntimeTimerKind::BackgroundWake,
        "thread_wait" => RuntimeTimerKind::ThreadWait,
        "activation_lease" => RuntimeTimerKind::ActivationLease,
        "delivery_flush" => RuntimeTimerKind::DeliveryFlush,
        value => return Err(format!("未知 Runtime Timer kind: {value}").into()),
    };
    let status = match row.get::<String, _>("status").as_str() {
        "pending" => RuntimeTimerStatus::Pending,
        "claimed" => RuntimeTimerStatus::Claimed,
        "fired" => RuntimeTimerStatus::Fired,
        "cancelled" => RuntimeTimerStatus::Cancelled,
        value => return Err(format!("未知 Runtime Timer status: {value}").into()),
    };
    Ok(RuntimeTimerRecord {
        id: row.get("id"),
        generation,
        kind,
        owner_id: row.get("owner_id"),
        due_at: parse_time(&row.get::<String, _>("due_at")),
        status,
        payload: serde_json::from_str(&row.get::<String, _>("payload_json"))?,
        claimed_by: row.get("claimed_by"),
        claim_expires_at: row
            .get::<Option<String>, _>("claim_expires_at")
            .as_deref()
            .map(parse_time),
        last_error: row.get("last_error"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
        fired_at: row
            .get::<Option<String>, _>("fired_at")
            .as_deref()
            .map(parse_time),
    })
}

pub(super) fn parse_time(s: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(s)
        .map(|dt| dt.with_timezone(&Utc))
        .expect("Morphz 数据库时间戳必须是 RFC3339")
}
