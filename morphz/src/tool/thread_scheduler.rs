use super::*;

/// Durable timer and dependency dispatcher for schedule_tx. Timers are only
/// wake sources: when they become due they append one directed observation to
/// the target Thread mailbox. They never run model logic themselves.
pub struct ThreadScheduler {
    pub(in crate::tool) bus: Arc<InMemoryEventBus>,
    pub(in crate::tool) sessions: Arc<dyn SessionStore>,
    pub(in crate::tool) events: Arc<dyn EventStore>,
    pub(in crate::tool) timers: Arc<TimerEngine>,
}

impl ThreadScheduler {
    pub fn new(
        bus: Arc<InMemoryEventBus>,
        sessions: Arc<dyn SessionStore>,
        events: Arc<dyn EventStore>,
        timers: Arc<TimerEngine>,
    ) -> Self {
        Self {
            bus,
            sessions,
            events,
            timers,
        }
    }

    pub fn register_timer_handler(
        self: &Arc<Self>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let scheduler = Arc::downgrade(self);
        self.timers
            .register_handler(RuntimeTimerKind::Schedule, move |timer| {
                let scheduler = scheduler.clone();
                async move {
                    let Some(scheduler) = scheduler.upgrade() else {
                        return Ok(TimerDisposition::Complete);
                    };
                    scheduler.dispatch_timer(timer).await
                }
            })
    }

    pub async fn recover(self: &Arc<Self>) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let queued = self
            .sessions
            .list_schedules(None, Some(ScheduleStatus::Queued))
            .await?;
        // The owner row is authoritative. A crash may happen after pause or
        // cancel commits but before its timer is cancelled; proactively clean
        // only physically live Schedule timers before the Timer Engine starts.
        // Historical Schedule rows and fired/cancelled Timer rows are not a
        // recovery work set and must not be read on every startup.
        for timer in self
            .timers
            .list_live()
            .await?
            .into_iter()
            .filter(|timer| timer.kind == RuntimeTimerKind::Schedule)
        {
            let owner_is_queued = self
                .sessions
                .get_schedule(&timer.owner_id)
                .await?
                .is_some_and(|intent| intent.status == ScheduleStatus::Queued);
            if !owner_is_queued {
                self.timers.cancel(&timer.id).await?;
            }
        }
        // Close the crash window between a dependency Thread's terminal
        // commit and its in-process notification. Replaying terminal
        // dependency IDs through the persistent reverse index advances owner
        // revisions, so a previously-fired blocked generation can be armed
        // again without fixed polling.
        let mut replayed_dependencies = BTreeSet::new();
        for dependency_id in queued
            .iter()
            .flat_map(|intent| intent.dependency_thread_ids.iter())
        {
            if replayed_dependencies.contains(dependency_id) {
                continue;
            }
            if self
                .sessions
                .get_thread(dependency_id)
                .await?
                .is_some_and(|thread| thread.lifecycle.is_terminal())
            {
                replayed_dependencies.insert(dependency_id.clone());
                self.dependency_completed(dependency_id).await?;
            }
        }
        for intent in self
            .sessions
            .list_schedules(None, Some(ScheduleStatus::Queued))
            .await?
        {
            self.arm(intent).await?;
        }
        // A crash may happen after the schedule occurrence and its wake Event
        // commit atomically but before in-process dispatch. Re-dispatch is safe:
        // trigger_event_id is unique and Thread Activation claiming is idempotent.
        for event in self.sessions.list_undelivered_schedule_events().await? {
            let root_turn_id = event
                .payload
                .get("root_turn_id")
                .and_then(|value| value.as_str());
            let root = root_turn_id
                .ok_or_else(|| format!("Schedule Event '{}' is missing root_turn_id", event.id))?;
            let thread = self
                .sessions
                .get_thread_by_root(root)
                .await?
                .ok_or_else(|| {
                    format!(
                        "Schedule Event '{}' is missing its authoritative Thread",
                        event.id
                    )
                })?;
            if thread.lifecycle.is_terminal() {
                tracing::debug!(
                    event_id = %event.id,
                    thread_id = %thread.id,
                    thread_lifecycle = thread.lifecycle.as_str(),
                    event_code = "tool.schedule_recovery.thread_terminal",
                    "Skipped redelivery of a persisted Schedule Event after its target Thread reached terminal state"
                );
                continue;
            }
            self.events
                .append_to_thread(event.clone(), &thread.id)
                .await?;
            self.bus.dispatch_persisted(event).await?;
        }
        Ok(())
    }

    pub async fn inspect(
        &self,
        id: &str,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        self.sessions.inspect_schedule(id).await
    }

    pub async fn pause(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        let mutation = self.sessions.pause_schedule(id, expected_revision).await?;
        self.reconcile_control_mutation(&mutation).await?;
        Ok(mutation)
    }

    pub async fn resume(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        let mutation = self.sessions.resume_schedule(id, expected_revision).await?;
        self.reconcile_control_mutation(&mutation).await?;
        Ok(mutation)
    }

    pub async fn reschedule(
        &self,
        id: &str,
        expected_revision: u64,
        not_before: Option<chrono::DateTime<chrono::Utc>>,
        interval_seconds: Option<u64>,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        self.reschedule_with_model_selection(
            id,
            expected_revision,
            not_before,
            interval_seconds,
            Default::default(),
        )
        .await
    }

    pub async fn reschedule_with_model_selection(
        &self,
        id: &str,
        expected_revision: u64,
        not_before: Option<chrono::DateTime<chrono::Utc>>,
        interval_seconds: Option<u64>,
        model_selection: crate::model_selection::ModelSelection,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        let mutation = self
            .sessions
            .reschedule_schedule_with_model_selection(
                id,
                expected_revision,
                not_before,
                interval_seconds,
                model_selection,
            )
            .await?;
        self.reconcile_control_mutation(&mutation).await?;
        Ok(mutation)
    }

    pub async fn cancel(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        let mutation = self.sessions.cancel_schedule(id, expected_revision).await?;
        self.reconcile_control_mutation(&mutation).await?;
        Ok(mutation)
    }

    pub(in crate::tool) async fn reconcile_control_mutation(
        &self,
        mutation: &ScheduleMutation,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let ScheduleMutation::Updated(intent) = mutation else {
            return Ok(());
        };
        if intent.status == ScheduleStatus::Queued {
            self.arm(intent.clone()).await?;
        } else {
            self.timers
                .cancel(&ScheduleRecord::timer_id(&intent.id))
                .await?;
        }
        Ok(())
    }

    pub async fn arm(
        &self,
        intent: ScheduleRecord,
    ) -> Result<RuntimeTimerRecord, Box<dyn std::error::Error + Send + Sync>> {
        self.timers.schedule(intent.timer()).await
    }

    /// Event-driven dependency wake. The store uses a persistent reverse index
    /// and advances each matching owner revision before a new timer generation
    /// is armed, so an already-claimed stale timer cannot win the race.
    pub async fn dependency_completed(
        &self,
        dependency_thread_id: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        let intents = self
            .sessions
            .wake_schedules_for_dependency(dependency_thread_id)
            .await?;
        let count = intents.len();
        for intent in intents {
            self.arm(intent).await?;
        }
        Ok(count)
    }

    pub(in crate::tool) async fn dispatch_timer(
        self: Arc<Self>,
        timer: RuntimeTimerRecord,
    ) -> Result<TimerDisposition, Box<dyn std::error::Error + Send + Sync>> {
        let Some(current) = self.sessions.get_schedule(&timer.owner_id).await? else {
            return Ok(TimerDisposition::Complete);
        };
        if current.status != ScheduleStatus::Queued || current.revision != timer.generation {
            if current.status == ScheduleStatus::Queued {
                self.arm(current).await?;
            }
            return Ok(TimerDisposition::Complete);
        }
        if let Some(not_before) = current.not_before {
            if not_before > chrono::Utc::now() {
                return Ok(TimerDisposition::Reschedule {
                    due_at: not_before,
                    reason: Some("Schedule has not reached not_before".to_string()),
                });
            }
        }

        let mut dependency_states = serde_json::Map::new();
        let mut dependencies_ready = true;
        for dependency_id in &current.dependency_thread_ids {
            let state = self.sessions.get_thread(dependency_id).await?;
            let status = state
                .as_ref()
                .map(|thread| thread.lifecycle.as_str())
                .unwrap_or("missing");
            dependency_states.insert(dependency_id.clone(), serde_json::json!(status));
            dependencies_ready &= state.is_some_and(|thread| thread.lifecycle.is_terminal());
        }
        if !dependencies_ready {
            // The persistent reverse dependency index will arm a newer owner
            // generation when any missing dependency becomes terminal. This
            // generation is finished instead of polling every few seconds.
            return Ok(TimerDisposition::Complete);
        }

        let occurrence_revision = current.revision;
        let next_not_before = current
            .interval_seconds
            .map(|seconds| compute_next_schedule_time(chrono::Utc::now(), seconds))
            .transpose()?;
        let owner = self
            .sessions
            .get_thread(&current.thread_id)
            .await?
            .ok_or_else(|| format!("Target Thread for Schedule '{}' does not exist", current.id))?;
        if current.interval_seconds.is_none() && owner.lifecycle.is_terminal() {
            // A one-shot wake addresses this exact Thread; its terminal identity
            // must never be revived or rebound. Retain the unfulfilled Schedule
            // for inspection, but settle this physical timer generation once.
            // The immutable exception survives a crash before Timer completion;
            // neither this diagnostic nor a restart creates a Thread Signal.
            let diagnostic = Event::new(
                format!("schedule_rejected_{}_r{}", current.id, current.revision),
                "Runtime-Scheduler".to_string(),
                crate::event::TYPE_EXCEPTION.to_string(),
                "runtime/schedule_rejected".to_string(),
                serde_json::json!({
                    "agent_id": owner.agent_id,
                    "context_id": owner.context_id,
                    "session_id": owner.session_id,
                    "principal_id": owner.initiating_principal_id,
                    "root_turn_id": owner.root_turn_id,
                    "thread_id": owner.id,
                    "schedule_id": current.id,
                    "schedule_revision": current.revision,
                    "reason": "target_thread_terminal",
                    "thread_lifecycle": owner.lifecycle.as_str(),
                    "message": "One-shot Schedule cannot deliver to an already terminal Thread; the original Schedule remains unfulfilled and inspectable."
                })
                .as_object()
                .expect("Schedule rejection diagnostic is an object")
                .clone(),
            );
            let previous = self
                .events
                .query(QueryFilter {
                    event_id: Some(diagnostic.id.clone()),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await?;
            if let Some(previous) = previous.first() {
                // A crash may leave this exception committed while its Timer
                // is still claimed. Keep the original occurrence timestamp;
                // appending a new timestamp under the same ID would conflict.
                if previous.actor != diagnostic.actor
                    || previous.event_type != diagnostic.event_type
                    || previous.topic != diagnostic.topic
                    || previous.payload != diagnostic.payload
                {
                    return Err(
                        "Schedule rejection diagnostic conflicts with its immutable owner boundary"
                            .into(),
                    );
                }
            } else {
                self.events.append(diagnostic).await?;
            }
            tracing::warn!(
                event_code = "schedule.dispatch.target_terminal",
                schedule_id = %current.id,
                schedule_revision = current.revision,
                thread_id = %owner.id,
                thread_lifecycle = owner.lifecycle.as_str(),
                "One-shot Schedule cannot reach its terminal Thread; retaining the intent without a retry loop"
            );
            return Ok(TimerDisposition::Complete);
        }
        let root_turn_id = if current.interval_seconds.is_some() {
            scheduled_occurrence_root(&current.id, occurrence_revision)
        } else {
            owner.root_turn_id.clone()
        };
        let occurrence_thread = current.interval_seconds.map(|_| NewThread {
            response_annotations: owner.response_annotations,
            model_alias: current
                .model_alias
                .clone()
                .or_else(|| owner.model_alias.clone()),
            reasoning_effort: current
                .reasoning_effort
                .clone()
                .or_else(|| owner.reasoning_effort.clone()),
            id: stable_thread_id(&root_turn_id),
            agent_id: owner.agent_id.clone(),
            context_id: owner.context_id.clone(),
            session_id: owner.session_id.clone(),
            initiating_principal_id: owner.initiating_principal_id.clone(),
            root_turn_id: root_turn_id.clone(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: owner.target_id.clone(),
            supervision: ThreadSupervision::runtime("schedule-occurrence-router"),
        });
        let objective_interrupt = if current.interval_seconds.is_none()
            && owner.supervision.supervisor_kind == ThreadSupervisorKind::Objective
            && owner.supervision.origin_evaluation_id.is_none()
        {
            owner
                .supervision
                .supervisor_id
                .as_deref()
                .filter(|objective_id| {
                    owner.root_turn_id
                        == crate::memory::objective_primary_execution_root_id(
                            objective_id,
                            owner.supervision.generation,
                        )
                })
                .map(|objective_id| (objective_id.to_string(), owner.supervision.generation))
        } else {
            None
        };
        let event_id = format!("schedule_due_{}_r{}", current.id, occurrence_revision);
        let mut payload = vec![
            ("agent_id".to_string(), serde_json::json!(owner.agent_id)),
            (
                "context_id".to_string(),
                serde_json::json!(owner.context_id),
            ),
            (
                "session_id".to_string(),
                serde_json::json!(owner.session_id),
            ),
            (
                "principal_id".to_string(),
                serde_json::json!(owner.initiating_principal_id),
            ),
            ("root_turn_id".to_string(), serde_json::json!(root_turn_id)),
            ("schedule_id".to_string(), serde_json::json!(current.id)),
            (
                "scheduled_thread_id".to_string(),
                serde_json::json!(current.thread_id),
            ),
            (
                "source_turn_id".to_string(),
                serde_json::json!(current.source_turn_id),
            ),
            ("intent".to_string(), serde_json::json!(current.intent)),
            (
                "model_alias".to_string(),
                serde_json::json!(current.model_alias.as_ref().or(owner.model_alias.as_ref())),
            ),
            (
                "reasoning_effort".to_string(),
                serde_json::json!(current
                    .reasoning_effort
                    .as_ref()
                    .or(owner.reasoning_effort.as_ref())),
            ),
            (
                "occurrence_revision".to_string(),
                serde_json::json!(occurrence_revision),
            ),
            (
                "dependency_states".to_string(),
                serde_json::Value::Object(dependency_states),
            ),
            (
                "interval_seconds".to_string(),
                serde_json::json!(current.interval_seconds),
            ),
            (
                "text".to_string(),
                serde_json::json!(format!("SCHEDULE_DUE: {}\n{}", current.id, current.intent)),
            ),
        ];
        if let Some((objective_id, objective_generation)) = objective_interrupt {
            payload.extend([
                ("objective_interrupt".to_string(), serde_json::json!(true)),
                (
                    "objective_phase".to_string(),
                    serde_json::json!("interrupt"),
                ),
                (
                    "wake_source".to_string(),
                    serde_json::json!("schedule-enqueue"),
                ),
                ("objective_id".to_string(), serde_json::json!(objective_id)),
                (
                    "objective_generation".to_string(),
                    serde_json::json!(objective_generation),
                ),
            ]);
        }
        let event = Event::new(
            event_id,
            "Runtime-Scheduler".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            "chat/schedule_due".to_string(),
            payload.into_iter().collect(),
        );
        let Some(claimed) = self
            .sessions
            .commit_scheduled_dispatch(
                &current.id,
                current.revision,
                next_not_before,
                &event,
                occurrence_thread.as_ref(),
            )
            .await?
        else {
            return Ok(TimerDisposition::Complete);
        };
        self.bus.dispatch_persisted(event).await?;
        if claimed.status == ScheduleStatus::Queued {
            self.arm(claimed).await?;
        }
        Ok(TimerDisposition::Complete)
    }
}

fn compute_next_schedule_time(
    now: chrono::DateTime<chrono::Utc>,
    seconds: u64,
) -> Result<chrono::DateTime<chrono::Utc>, Box<dyn std::error::Error + Send + Sync>> {
    let signed = i64::try_from(seconds)
        .map_err(|_| format!("schedule interval_seconds={seconds} exceeds supported i64 range"))?;
    let delta = chrono::TimeDelta::try_seconds(signed).ok_or_else(|| {
        format!("schedule interval_seconds={seconds} exceeds supported duration range")
    })?;
    now.checked_add_signed(delta).ok_or_else(|| {
        format!("schedule interval_seconds={seconds} overflows timestamp range").into()
    })
}

#[cfg(test)]
mod schedule_time_tests {
    use super::compute_next_schedule_time;

    #[test]
    fn compute_next_schedule_time_rejects_overflow_without_panicking() {
        let now = chrono::Utc::now();
        let next = compute_next_schedule_time(now, 60).expect("60s interval should succeed");
        assert_eq!(next - now, chrono::TimeDelta::seconds(60));
        assert!(compute_next_schedule_time(now, u64::MAX).is_err());
        assert!(compute_next_schedule_time(now, i64::MAX as u64).is_err());
    }
}
