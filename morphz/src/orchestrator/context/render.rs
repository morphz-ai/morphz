use super::*;

pub(in crate::orchestrator::context) fn place_frame(
    state: &mut MindState,
    id: &str,
    position: &SExpr,
) -> Result<(), String> {
    let index = state
        .frames
        .iter()
        .position(|frame| frame.id == id)
        .ok_or_else(|| format!("place target '{}' is not an existing frame", id))?;
    let frame = state.frames.remove(index);

    match position {
        SExpr::Atom(value) if value == "first" => state.frames.insert(0, frame),
        SExpr::Atom(value) if value == "last" => state.frames.push(frame),
        SExpr::List(items) if items.len() == 2 => {
            let relation = atom_at(items, 0, "place relation")?;
            let anchor = atom_at(items, 1, "place anchor")?;
            let anchor_index = state
                .frames
                .iter()
                .position(|candidate| candidate.id == anchor)
                .ok_or_else(|| format!("place anchor frame '{}' does not exist", anchor))?;
            match relation {
                "before" => state.frames.insert(anchor_index, frame),
                "after" => state.frames.insert(anchor_index + 1, frame),
                _ => return Err("place relation supports only before or after".to_string()),
            }
        }
        _ => {
            return Err(
                "place position supports only first, last, (before ID), or (after ID)".to_string(),
            )
        }
    }
    Ok(())
}

pub(in crate::orchestrator::context) struct ContextRenderInput<'a> {
    pub(in crate::orchestrator::context) local_clock: crate::local_time::LocalTimeSnapshot,
    pub(in crate::orchestrator::context) custom: Option<&'a SExpr>,
    pub(in crate::orchestrator::context) context_id: &'a str,
    pub(in crate::orchestrator::context) active_session_id: &'a str,
    pub(in crate::orchestrator::context) active_principal_id: Option<&'a str>,
    pub(in crate::orchestrator::context) parent_session_id: Option<&'a str>,
    pub(in crate::orchestrator::context) sessions: &'a [ProjectedSession],
    pub(in crate::orchestrator::context) session_working_set: &'a SessionWorkingSetView,
    pub(in crate::orchestrator::context) active_activations: &'a [ThreadActivationRecord],
    pub(in crate::orchestrator::context) threads: &'a [ThreadRecord],
    pub(in crate::orchestrator::context) thread_groups: &'a [ThreadGroupRecord],
    pub(in crate::orchestrator::context) thread_group_members: &'a [ThreadGroupMemberRecord],
    pub(in crate::orchestrator::context) thread_outcomes: &'a [ThreadOutcomeRecord],
    pub(in crate::orchestrator::context) thread_signals: &'a [ThreadSignalRecord],
    pub(in crate::orchestrator::context) schedules: &'a [ScheduleRecord],
    pub(in crate::orchestrator::context) activation: Option<&'a ActivationFocus>,
    pub(in crate::orchestrator::context) concurrent_activations: &'a [ConcurrentActivationView],
    pub(in crate::orchestrator::context) background_tasks: &'a [BackgroundTaskView],
    pub(in crate::orchestrator::context) objectives: &'a [ObjectiveRecord],
    pub(in crate::orchestrator::context) work_assignments: &'a [WorkAssignmentRecord],
    pub(in crate::orchestrator::context) execution_targets: &'a [ExecutionTargetRecord],
    pub(in crate::orchestrator::context) execution_target_access: &'a [ExecutionTargetAccessView],
    pub(in crate::orchestrator::context) evaluation_model_policy: &'a EvaluationModelPolicy,
    pub(in crate::orchestrator::context) capability_bindings:
        &'a [ContextCapabilityBindingRecord],
    pub(in crate::orchestrator::context) cognitive_clock: &'a ContextCognitiveClock,
    pub(in crate::orchestrator::context) frame_retirement_cooling_ticks: u64,
    pub(in crate::orchestrator::context) state: &'a MindState,
    pub(in crate::orchestrator::context) observations: &'a [ContextObservation],
    pub(in crate::orchestrator::context) pressure: &'a ContextPressure,
    pub(super) attribution: Option<&'a ContextAttribution>,
    pub(in crate::orchestrator::context) turn_budget: &'a TurnBudget,
    pub(in crate::orchestrator::context) wake: &'a WakeSignal,
    pub(in crate::orchestrator::context) references: &'a ContextReferences,
}

pub(in crate::orchestrator::context) fn render_root_input(
    evaluation: &ActivationFocus,
    references: &ContextReferences,
) -> SExpr {
    if let Some(format) = &evaluation.root_input_format {
        list(
            "root-input",
            vec![
                pair(
                    "observation-ref",
                    atom(references.display(&evaluation.root_event_id)),
                ),
                list("format", vec![atom(&format.id), atom(&format.version)]),
            ],
        )
    } else {
        pair("root-input", atom(&evaluation.root_preview))
    }
}

pub(in crate::orchestrator::context) fn render_current_activation(
    evaluation: &ActivationFocus,
    references: &ContextReferences,
) -> SExpr {
    let mut principal = vec![
        pair(
            "id",
            atom(evaluation.principal_id.as_deref().unwrap_or("unknown")),
        ),
        pair("authority", atom("runtime")),
        pair(
            "binding",
            atom(if evaluation.principal_id.is_some() {
                "verified"
            } else {
                "unknown"
            }),
        ),
    ];
    if evaluation.principal_first_seen_in_context {
        principal.extend([
            pair("first-seen-in-context", atom("true")),
            pair("prior-interaction", atom("none")),
            pair("identity-equivalence", atom("none")),
        ]);
        if let Some(encounter_id) = &evaluation.principal_encounter_id {
            principal.push(pair("encounter", atom(encounter_id)));
        }
    }
    let mut fields = vec![
        pair("id", atom(&evaluation.activation_id)),
        pair("session", atom(&evaluation.session_id)),
        list("principal", principal),
        list(
            "root-turn",
            vec![
                pair("id", atom(&evaluation.root_turn_id)),
                pair("event", atom(references.display(&evaluation.root_event_id))),
                pair("kind", atom(&evaluation.root_kind)),
                pair("input", atom(&evaluation.root_preview)),
            ],
        ),
        list(
            "trigger",
            vec![
                pair(
                    "event",
                    atom(references.display(&evaluation.trigger_event_id)),
                ),
                pair("kind", atom(&evaluation.trigger_kind)),
                pair("input", atom(&evaluation.trigger_preview)),
            ],
        ),
        list(
            "signal-batch",
            evaluation
                .signal_batch
                .iter()
                .map(|signal| {
                    let observation_reference = references.observation_reference(&signal.event_id);
                    let mut fields = vec![
                        pair("event", atom(references.display(&signal.event_id))),
                        pair("kind", atom(&signal.kind)),
                        pair(
                            "observation-ref",
                            atom(observation_reference.unwrap_or("none")),
                        ),
                    ];
                    // Event sequence is useful for ordering visible
                    // Observations, but exposing it for control-plane Events
                    // invites the invalid inference `sequence N => @eN`.
                    if observation_reference.is_some() {
                        fields.push(pair("sequence", atom(signal.sequence.to_string())));
                    }
                    list("signal", fields)
                })
                .collect(),
        ),
    ];
    let mut supervision = vec![pair("kind", atom(&evaluation.supervisor_kind))];
    if let Some(supervisor_id) = &evaluation.supervisor_id {
        supervision.push(pair("id", atom(supervisor_id)));
    }
    fields.push(list("supervision", supervision));
    if let Some(objective_id) = &evaluation.objective_id {
        let mut binding = vec![pair("id", atom(objective_id))];
        if let Some(evaluation_id) = &evaluation.objective_evaluation_id {
            binding.push(pair("evaluation", atom(evaluation_id)));
        }
        fields.push(list("objective-binding", binding));
    } else {
        fields.push(pair("objective-binding", atom("none")));
    }
    if let Some(model_alias) = &evaluation.model_alias {
        fields.push(pair("model", atom(model_alias)));
    }
    list("current-activation", fields)
}

/// The final form is repeated after Inbox on purpose. Kernel already carries
/// the same facts, but a very large Encoding can weaken attention to an early
/// routing field. The VM should treat this final `evaluate` form as its single
/// execution entry point; all preceding forms are state.
pub(in crate::orchestrator::context) fn render_evaluation_directive(
    evaluation: &ActivationFocus,
    objectives: &[ObjectiveRecord],
    references: &ContextReferences,
) -> SExpr {
    let internal_infer = evaluation.root_kind == "chat/infer_request";
    let mode = if internal_infer {
        "internal-infer"
    } else if evaluation.objective_id.is_some() {
        "objective-evaluation"
    } else if evaluation.thread_kind == "delivery" {
        "completion-delivery"
    } else if evaluation.root_kind == "chat/user_message" {
        "user-request"
    } else {
        "runtime-continuation"
    };
    let objective_context = objectives
        .iter()
        .filter(|objective| objective.coordinator_session_id == evaluation.session_id)
        .map(|objective| {
            let role = if evaluation.objective_id.as_deref() == Some(objective.id.as_str()) {
                "bound"
            } else {
                "background-read-only"
            };
            let mut fields = vec![
                pair("id", atom(&objective.id)),
                pair("status", atom(objective.status.as_str())),
                pair("revision", atom(objective.revision.to_string())),
                pair("role", atom(role)),
                pair("goal", atom(&objective.stated_objective)),
            ];
            if let Some(active_evaluation_id) = &objective.active_evaluation_id {
                fields.push(pair("active-evaluation", atom(active_evaluation_id)));
            }
            if let Some(intent) = &objective.completion_intent {
                fields.push(pair("phase", atom("finalizing")));
                fields.push(pair("finalizing-activation", atom(&intent.activation_id)));
            }
            if let Some(reason) = &objective.status_reason {
                fields.push(pair("status-reason", atom(reason)));
            }
            list("objective", fields)
        })
        .collect::<Vec<_>>();
    let thread_kind = activation_thread_kind(evaluation);
    let thread = if thread_kind == "dialogue_turn" {
        list(
            "thread",
            vec![
                pair("kind", atom("dialogue-turn")),
                pair(
                    "id",
                    atom(evaluation.thread_id.as_deref().unwrap_or("unknown")),
                ),
                pair("turn", atom(&evaluation.root_turn_id)),
            ],
        )
    } else if thread_kind == "delivery" {
        list(
            "thread",
            vec![
                pair("kind", atom("delivery")),
                pair(
                    "id",
                    atom(evaluation.thread_id.as_deref().unwrap_or("unknown")),
                ),
                pair("session", atom(&evaluation.session_id)),
            ],
        )
    } else {
        list(
            "thread",
            vec![
                pair("kind", atom("execution")),
                pair(
                    "id",
                    atom(evaluation.thread_id.as_deref().unwrap_or("unknown")),
                ),
                pair("parent-dialogue", atom(&evaluation.session_id)),
                pair("origin-turn", atom(&evaluation.root_turn_id)),
            ],
        )
    };
    let objective_bound = evaluation.objective_id.is_some();
    let instruction = if internal_infer {
        "Evaluate the typed Yao program in root-input and return the exact declared business value to parent Plan via frozen session-io-return (raw JSON/UTF-8 under native_v3; historical formats keep their fields); no relay calls.".to_string()
    } else if thread_kind == "delivery" {
        "Delivery composition: read pending/deferred results in kernel.thread-scheduler and merge into one reply via session-io-return, or call no_reply if notification is unnecessary; no physical tools.".to_string()
    } else if objective_bound {
        format!(
            "This is a Runtime-bound Objective Evaluation. Apply root-input as the current wake, correction, or instruction without narrowing the durable Objective, then follow this convergence contract:\n\n{OBJECTIVE_CONTINUATION_INSTRUCTION}"
        )
    } else {
        "Evaluate only root-input for this Thread; shared Mind, history, other Threads, and unbound Objectives are background.".to_string()
    };
    let terminal = if internal_infer {
        "return the declared typed value to parent Plan; parent resumes deterministically without a second model rewrite"
    } else if objective_bound {
        "a reply using the active response encoding or no_reply ends only this Objective Evaluation slice, never the durable Objective. Before claiming completion, call objective_update(status=completed) with authoritative evidence. If this work needs the initiating person's answer and request_user_input is advertised, call that control alone with the actual question and optional choices; it persists the exact Human wait. For other definite waits, persist the exact wait condition"
    } else {
        "produce one coherent reply to active-session via session-io-return, call no_reply if intentionally silent, or call request_user_input if a Human answer is required"
    };
    // Keep objective-binding's long-standing scalar shape for prompt/VM
    // compatibility. The exact lease identity is a separate adjacent fact.
    let objective_binding = pair(
        "objective-binding",
        atom(evaluation.objective_id.as_deref().unwrap_or("none")),
    );
    let mut fields = vec![
            list(
                "activation",
                vec![
                    pair("id", atom(&evaluation.activation_id)),
                    pair(
                        "principal",
                        atom(evaluation.principal_id.as_deref().unwrap_or("unknown")),
                    ),
                    list(
                        "caused-by",
                        vec![list(
                            "signal-batch",
                            evaluation
                                .signal_batch
                                .iter()
                                .map(|signal| atom(references.display(&signal.event_id)))
                                .collect(),
                        )],
                    ),
                ],
            ),
            thread,
            pair("mode", atom(mode)),
            objective_binding,
            list(
                "supervision",
                vec![
                    pair("kind", atom(&evaluation.supervisor_kind)),
                    pair(
                        "id",
                        atom(evaluation.supervisor_id.as_deref().unwrap_or("none")),
                    ),
                ],
            ),
            pair("root-kind", atom(&evaluation.root_kind)),
            render_root_input(evaluation, references),
            pair(
                "identity-boundary",
                atom("interpret first-person root-input and address the current interlocutor only as activation.principal. Do not transfer another Principal's names, preferences, relationships, permissions, or past statements to this Principal; when attribution is absent or ambiguous, use neutral wording"),
            ),
            pair("instruction", atom(instruction)),
            pair(
                "tool-gate",
                atom(if internal_infer {
                    "execute only the typed Yao BODY within Runtime authority and return via session-io-return. When annotations_enabled=true on work calls, supply _morphz {intent, execution}; otherwise omit _morphz. Do not add calls solely for annotations."
                } else if thread_kind == "delivery" {
                    "semantic delivery composition only (no physical tools); reply via frozen session-io-return to mark visible pending completions delivered."
                } else {
                    "call a work tool only when root-input requires new external results; never act for an unbound Objective. When annotations_enabled=true on work calls, supply _morphz {intent, execution}; otherwise omit _morphz. Follow session-io-return."
                }),
            ),
            pair("terminal", atom(terminal)),
        ];
    if let Some(evaluation_id) = &evaluation.objective_evaluation_id {
        fields.push(pair("objective-evaluation", atom(evaluation_id)));
    }
    if evaluation.principal_first_seen_in_context {
        fields.insert(
            1,
            list(
                "principal-arrival",
                vec![
                    pair(
                        "principal",
                        atom(evaluation.principal_id.as_deref().unwrap_or("unknown")),
                    ),
                    pair("first-seen-in-context", atom("true")),
                    pair("prior-interaction", atom("none")),
                    pair("identity-equivalence", atom("none")),
                    pair(
                        "encounter",
                        atom(
                            evaluation
                                .principal_encounter_id
                                .as_deref()
                                .unwrap_or("unknown"),
                        ),
                    ),
                    pair(
                        "instruction",
                        atom("treat this as a distinct authenticated Principal. Do not inherit another Principal's name, preferences, experiences, relationships, or claims; answer the current request normally without forcing an identity questionnaire"),
                    ),
                ],
            ),
        );
    }
    if !objective_context.is_empty() {
        fields.push(list("objective-context", objective_context));
    }
    list("evaluate", fields)
}

pub(in crate::orchestrator::context) fn render_concurrent_activations(
    evaluations: &[ConcurrentActivationView],
    references: &ContextReferences,
) -> SExpr {
    list(
        "concurrent-activations",
        evaluations
            .iter()
            .map(|evaluation| {
                let mut fields = vec![
                    pair("id", atom(&evaluation.activation_id)),
                    pair("session", atom(&evaluation.session_id)),
                    pair(
                        "root-turn",
                        atom(references.display(&evaluation.root_turn_id)),
                    ),
                    pair("thread-kind", atom(&evaluation.thread_kind)),
                    pair("thread-id", atom(&evaluation.thread_id)),
                    pair("status", atom(&evaluation.status)),
                    pair("root-input", atom(&evaluation.root_preview)),
                ];
                if !evaluation.pending_tools.is_empty() {
                    fields.push(list(
                        "pending-tools",
                        evaluation.pending_tools.iter().map(atom).collect(),
                    ));
                }
                list("activation", fields)
            })
            .collect(),
    )
}

pub(in crate::orchestrator::context) fn render_background_tasks(
    tasks: &[BackgroundTaskView],
    references: &ContextReferences,
) -> SExpr {
    list(
        "background-tasks",
        tasks
            .iter()
            .map(|task| {
                let mut fields = vec![
                    pair("id", atom(&task.task_id)),
                    pair("session", atom(&task.session_id)),
                    pair("status", atom(&task.status)),
                    pair("command", atom(&task.command_preview)),
                    pair("elapsed-seconds", atom(task.elapsed_secs.to_string())),
                    pair(
                        "last-output-age-seconds",
                        atom(task.last_output_age_secs.to_string()),
                    ),
                ];
                if let Some(root_turn_id) = &task.root_turn_id {
                    fields.push(pair("root-turn", atom(references.display(root_turn_id))));
                }
                if let Some(next_wakeup_at) = &task.next_wakeup_at {
                    fields.push(pair("next-wakeup-at", atom(next_wakeup_at)));
                }
                if let Some(checkpoint_generation) = task.checkpoint_generation {
                    fields.push(pair(
                        "checkpoint-generation",
                        atom(checkpoint_generation.to_string()),
                    ));
                }
                if let Some(checkpoint_due_at) = &task.checkpoint_due_at {
                    fields.push(pair("checkpoint-due-at", atom(checkpoint_due_at)));
                }
                list("task", fields)
            })
            .collect(),
    )
}

fn scheduler_dependencies<'a>(
    threads: &'a [ThreadRecord],
    activations: &'a [ThreadActivationRecord],
    signals: &'a [ThreadSignalRecord],
    scheduled: &'a [ScheduleRecord],
    background_tasks: &'a [BackgroundTaskView],
    current_thread: Option<&'a str>,
) -> (HashSet<&'a str>, HashSet<&'a str>) {
    // The scheduler is a decision surface, not the execution log. Keep every
    // outstanding responsibility, including terminal children of live work.
    let mut required = HashSet::new();
    required.extend(current_thread);
    for schedule in scheduled {
        required.insert(schedule.thread_id.as_str());
        required.extend(schedule.dependency_thread_ids.iter().map(String::as_str));
    }
    required.extend(
        signals
            .iter()
            .filter(|s| s.status == ThreadSignalStatus::Pending)
            .map(|s| s.thread_id.as_str()),
    );
    let mut live_roots = HashSet::new();
    live_roots.extend(activations.iter().map(|a| a.root_turn_id.as_str()));
    live_roots.extend(
        background_tasks
            .iter()
            .filter_map(|t| t.root_turn_id.as_deref()),
    );
    for t in threads.iter().filter(|t| !t.lifecycle.is_terminal()) {
        required.insert(&t.id);
        required.extend(t.supervision.parent_thread_id.as_deref());
        required.extend(t.supervision.supervisor_id.as_deref());
    }
    (required, live_roots)
}

impl ContextView {
    /// Recent terminal Threads can pull their old supervisor barriers back
    /// into a snapshot. Drop only a proven, fully settled group from this
    /// evaluation. The durable scheduler and its history remain untouched.
    pub(super) fn omit_settled_thread_groups(&mut self) {
        if !self.thread_groups.iter().any(|g| g.status.is_terminal()) {
            return;
        }
        let current = self.activation.as_ref();
        let (mut required, live_roots) = scheduler_dependencies(
            &self.threads,
            &self.active_activations,
            &self.thread_signals,
            &self.schedules,
            &self.background_tasks,
            current.and_then(|a| a.thread_id.as_deref()),
        );
        required.extend(self.objectives.iter().map(|o| o.id.as_str()));
        required.extend(
            self.work_assignments
                .iter()
                .filter_map(|w| w.objective_id.as_deref()),
        );
        required.extend(self.active_activations.iter().map(|a| a.id.as_str()));
        let mut threads = HashMap::new();
        for t in &self.threads {
            threads.insert(t.id.as_str(), t);
            if live_roots.contains(t.root_turn_id.as_str())
                || matches!(
                    t.delivery_status,
                    DeliveryStatus::Pending | DeliveryStatus::Deferred
                )
                || (t.delivery_status == DeliveryStatus::Delivered && !settled_thread(t))
            {
                required.insert(&t.id);
            }
        }
        let outcomes: HashMap<_, _> = self
            .thread_outcomes
            .iter()
            .map(|o| (o.id.as_str(), o))
            .collect();
        let mut members = HashMap::<_, Vec<_>>::new();
        for m in &self.thread_group_members {
            members.entry(m.group_id.as_str()).or_default().push(m);
            if !m.status.is_terminal() {
                required.insert(&m.thread_id);
            }
        }
        let mut settled = HashSet::new();
        for group in &self.thread_groups {
            // Any can be satisfied early, and All can fail before the last
            // member finishes. A terminal flag alone is not a handoff.
            let Some(barrier) = group.barrier_event_id.as_deref().filter(|s| !s.is_empty()) else {
                continue;
            };
            if !group.status.is_terminal()
                || group.terminal_count != group.required_count
                || required.contains(group.supervisor_id.as_str())
                || current.is_some_and(|a| {
                    a.trigger_event_id == barrier
                        || a.signal_batch.iter().any(|s| s.event_id == barrier)
                })
            {
                continue;
            }
            let Some(rows) = members.get(group.id.as_str()) else {
                continue;
            };
            if rows.iter().filter(|m| m.required).count() as u64 != group.required_count {
                continue;
            }
            if rows.iter().all(|m| {
                let Some(t) = threads.get(m.thread_id.as_str()) else {
                    return false;
                };
                let Some(outcome) = m.outcome_id.as_deref().and_then(|id| outcomes.get(id)) else {
                    return false;
                };
                // Cancellation advances the Thread generation after writing
                // its Outcome. Match the immutable result Event instead.
                m.status.is_terminal()
                    && t.lifecycle.is_terminal()
                    && !required.contains(t.id.as_str())
                    && !t
                        .supervision
                        .parent_thread_id
                        .as_deref()
                        .is_some_and(|p| required.contains(p))
                    && t.supervision.thread_group_id.as_ref() == Some(&group.id)
                    && outcome.thread_id == t.id
                    && outcome.root_turn_id == t.root_turn_id
                    && outcome.terminal_kind == t.lifecycle
                    && t.result_event_id.as_ref() == Some(&outcome.result_event_id)
            }) {
                settled.insert(group.id.clone());
            }
        }
        if settled.is_empty() {
            return;
        }
        let mut removed = HashSet::new();
        self.thread_group_members.retain(|m| {
            if settled.contains(&m.group_id) {
                removed.insert(m.thread_id.clone());
                return false;
            }
            true
        });
        self.thread_groups.retain(|g| !settled.contains(&g.id));
        // A historical member may also be referenced by another live group.
        for m in &self.thread_group_members {
            removed.remove(&m.thread_id);
        }
        for g in &self.thread_groups {
            removed.remove(&g.supervisor_id);
        }
        self.thread_outcomes
            .retain(|o| !removed.contains(&o.thread_id));
        self.threads.retain(|t| !removed.contains(&t.id));
        self.thread_phases.retain(|id, _| !removed.contains(id));
    }
}

// Each slice is an independently authoritative Projection and must not be hidden in an ambient
// context object during deterministic rendering.
#[allow(clippy::too_many_arguments)]
pub(in crate::orchestrator::context) fn render_thread_scheduler(
    threads: &[ThreadRecord],
    thread_groups: &[ThreadGroupRecord],
    thread_group_members: &[ThreadGroupMemberRecord],
    thread_outcomes: &[ThreadOutcomeRecord],
    activations: &[ThreadActivationRecord],
    signals: &[ThreadSignalRecord],
    scheduled: &[ScheduleRecord],
    background_tasks: &[BackgroundTaskView],
    current_thread: Option<&str>,
) -> SExpr {
    let (mut required, live_roots) = scheduler_dependencies(
        threads,
        activations,
        signals,
        scheduled,
        background_tasks,
        current_thread,
    );
    required.extend(thread_group_members.iter().map(|m| m.thread_id.as_str()));
    required.extend(thread_groups.iter().map(|g| g.supervisor_id.as_str()));
    required.extend(thread_outcomes.iter().map(|o| o.thread_id.as_str()));
    let thread_entries = threads
        .iter()
        .filter(|t| {
            required.contains(t.id.as_str())
                || live_roots.contains(t.root_turn_id.as_str())
                || t.supervision
                    .parent_thread_id
                    .as_deref()
                    .is_some_and(|p| required.contains(p))
                || !settled_thread(t)
        })
        .map(|thread| {
            let mut fields = vec![
                pair("id", atom(&thread.id)),
                pair("root-turn", atom(&thread.root_turn_id)),
                pair("session", atom(&thread.session_id)),
                pair("kind", atom(thread.kind.as_str())),
                pair("lifecycle", atom(thread.lifecycle.as_str())),
                pair(
                    "phase",
                    atom(
                        derive_thread_phase(
                            thread,
                            activations,
                            signals,
                            scheduled,
                            background_tasks,
                        )
                        .as_str(),
                    ),
                ),
                pair("revision", atom(thread.revision.to_string())),
                pair("executor", atom(&thread.executor_kind)),
                pair("delivery", atom(thread.delivery_status.as_str())),
                list(
                    "supervision",
                    vec![
                        pair("lifetime", atom(thread.supervision.model_lifetime())),
                        pair(
                            "supervisor-kind",
                            atom(thread.supervision.supervisor_kind.as_str()),
                        ),
                        pair(
                            "generation",
                            atom(thread.supervision.generation.to_string()),
                        ),
                        pair(
                            "completion-contract",
                            atom(
                                serde_json::to_string(&thread.supervision.completion_contract)
                                    .unwrap_or_else(|_| "{}".to_string()),
                            ),
                        ),
                    ],
                ),
            ];
            if let Some(supervisor_id) = &thread.supervision.supervisor_id {
                fields.push(pair("supervisor", atom(supervisor_id)));
            }
            if let Some(parent_thread_id) = &thread.supervision.parent_thread_id {
                fields.push(pair("parent-thread", atom(parent_thread_id)));
            }
            if let Some(group_id) = &thread.supervision.thread_group_id {
                fields.push(pair("thread-group", atom(group_id)));
            }
            if let Some(evaluation_id) = &thread.supervision.origin_evaluation_id {
                fields.push(pair("origin-evaluation", atom(evaluation_id)));
            }
            if let Some(executor_id) = &thread.executor_id {
                fields.push(pair("executor-id", atom(executor_id)));
            }
            if let Some(target_id) = &thread.target_id {
                fields.push(pair("execution-target", atom(target_id)));
            }
            if thread_result_visible_in_scheduler(thread) {
                let result = thread
                    .result_text
                    .as_deref()
                    .expect("visibility requires a Thread result");
                let (preview, truncated) = preview_text(result, 640);
                fields.push(pair("result", atom(&preview)));
                if truncated {
                    fields.push(pair("result-truncated", atom("true")));
                }
            }
            list("thread", fields)
        })
        .collect::<Vec<_>>();
    // A schedule may wait on another session. Preserve the wait even when
    // the dependency is outside this view, without publishing its ID.
    let visible_threads = (!scheduled.is_empty()).then(|| {
        threads
            .iter()
            .map(|thread| thread.id.as_str())
            .collect::<HashSet<_>>()
    });
    let scheduled_entries = scheduled
        .iter()
        .map(|intent| {
            let (intent_preview, truncated) = preview_text(&intent.intent, 640);
            let mut fields = vec![
                pair("id", atom(&intent.id)),
                pair("thread", atom(&intent.thread_id)),
                pair("status", atom(intent.status.as_str())),
                pair("intent", atom(&intent_preview)),
            ];
            if truncated {
                fields.push(pair("intent-truncated", atom("true")));
            }
            if let Some(not_before) = intent.not_before {
                fields.push(pair(
                    "not-before",
                    atom(crate::local_time::format_utc_for_local(not_before)),
                ));
            }
            if let Some(interval_seconds) = intent.interval_seconds {
                fields.push(pair("every-seconds", atom(interval_seconds.to_string())));
            }
            if !intent.dependency_thread_ids.is_empty() {
                let dependencies: Vec<_> = intent
                    .dependency_thread_ids
                    .iter()
                    .filter(|id| {
                        visible_threads
                            .as_ref()
                            .is_some_and(|ids| ids.contains(id.as_str()))
                    })
                    .map(atom)
                    .collect();
                if dependencies.len() != intent.dependency_thread_ids.len() {
                    fields.push(pair("other-dependencies", atom("true")));
                }
                if !dependencies.is_empty() {
                    fields.push(list("after", dependencies));
                }
            }
            list("scheduled", fields)
        })
        .collect::<Vec<_>>();
    let group_entries = thread_groups
        .iter()
        .map(|group| {
            let members = thread_group_members
                .iter()
                .filter(|member| member.group_id == group.id)
                .map(|member| {
                    let mut fields = vec![
                        pair("thread", atom(&member.thread_id)),
                        pair("required", atom(member.required.to_string())),
                        pair("status", atom(member.status.as_str())),
                    ];
                    if let Some(outcome_id) = &member.outcome_id {
                        fields.push(pair("outcome", atom(outcome_id)));
                    }
                    if let Some(outcome) = thread_outcomes
                        .iter()
                        .find(|outcome| outcome.thread_id == member.thread_id)
                    {
                        fields.push(pair("terminal-kind", atom(outcome.terminal_kind.as_str())));
                        if let Some(summary) = &outcome.summary {
                            let (preview, truncated) = preview_text(summary, 320);
                            fields.push(pair("summary", atom(&preview)));
                            if truncated {
                                fields.push(pair("summary-truncated", atom("true")));
                            }
                        }
                    }
                    list("member", fields)
                })
                .collect();
            list(
                "group",
                vec![
                    pair("id", atom(&group.id)),
                    pair("policy", atom(group.policy.as_str())),
                    pair("status", atom(group.status.as_str())),
                    pair("supervisor-kind", atom(group.supervisor_kind.as_str())),
                    pair("supervisor", atom(&group.supervisor_id)),
                    pair("generation", atom(group.generation.to_string())),
                    pair("required", atom(group.required_count.to_string())),
                    pair("terminal", atom(group.terminal_count.to_string())),
                    pair("successful", atom(group.successful_count.to_string())),
                    list("members", members),
                ],
            )
        })
        .collect();
    list(
        "thread-scheduler",
        vec![
            list("threads", thread_entries),
            list("thread-groups", group_entries),
            list("queue", scheduled_entries),
        ],
    )
}

fn settled_thread(t: &ThreadRecord) -> bool {
    if !t.lifecycle.is_terminal() {
        return false;
    }
    match t.delivery_status {
        DeliveryStatus::Pending | DeliveryStatus::Deferred => false,
        DeliveryStatus::Delivered => t
            .delivery_event_id
            .as_deref()
            .is_some_and(|id| !id.is_empty()),
        DeliveryStatus::None => {
            t.lifecycle != crate::memory::ThreadLifecycle::Failed
                && t.result_text.is_none()
                && t.result_event_id.is_none()
        }
    }
}

/// A delivered result already has an immutable delivery Event and therefore
/// appears in the Inbox. Keeping the same text in the scheduler duplicates a
/// historical fact and makes long-lived Contexts grow with completed work.
///
/// Legacy records that claim `delivered` without a delivery Event remain
/// visible: until the durable replacement can be proven, the scheduler copy
/// is still the only safe representation.
pub(in crate::orchestrator::context) fn thread_result_visible_in_scheduler(
    thread: &ThreadRecord,
) -> bool {
    thread.result_text.is_some()
        && !delivered_thread_result_has_durable_replacement(
            thread.delivery_status,
            thread.delivery_event_id.as_deref(),
        )
}

pub(in crate::orchestrator::context) fn delivered_thread_result_has_durable_replacement(
    delivery_status: DeliveryStatus,
    delivery_event_id: Option<&str>,
) -> bool {
    delivery_status == DeliveryStatus::Delivered && delivery_event_id.is_some()
}

pub(in crate::orchestrator::context) fn derive_thread_phase(
    thread: &ThreadRecord,
    activations: &[ThreadActivationRecord],
    signals: &[ThreadSignalRecord],
    scheduled: &[ScheduleRecord],
    background_tasks: &[BackgroundTaskView],
) -> ThreadPhase {
    if thread.lifecycle.is_terminal() {
        return ThreadPhase::Idle;
    }
    if activations.iter().any(|activation| {
        activation.root_turn_id == thread.root_turn_id
            && activation.status == crate::memory::ThreadActivationStatus::Running
    }) {
        return ThreadPhase::Running;
    }
    if signals
        .iter()
        .any(|signal| signal.thread_id == thread.id && signal.status == ThreadSignalStatus::Pending)
        || activations.iter().any(|activation| {
            activation.root_turn_id == thread.root_turn_id
                && activation.status == crate::memory::ThreadActivationStatus::Queued
        })
    {
        return ThreadPhase::Runnable;
    }
    if scheduled
        .iter()
        .any(|intent| intent.thread_id == thread.id && intent.status == ScheduleStatus::Queued)
        || background_tasks.iter().any(|task| {
            task.root_turn_id.as_deref() == Some(thread.root_turn_id.as_str())
                && !matches!(
                    task.status.as_str(),
                    "completed" | "succeeded" | "failed" | "cancelled" | "killed" | "lost"
                )
        })
    {
        return ThreadPhase::Waiting;
    }
    ThreadPhase::Idle
}

pub(in crate::orchestrator::context) fn render_wake(
    wake: &WakeSignal,
    references: &ContextReferences,
) -> SExpr {
    let mut fields = vec![
        pair("cause", atom(&wake.cause)),
        pair(
            "visible-in-inbox",
            atom(if wake.visible_in_inbox {
                "true"
            } else {
                "false"
            }),
        ),
    ];
    if let Some(event_id) = &wake.event_id {
        fields.push(pair("event", atom(references.display(event_id))));
    }
    if let Some(tool_name) = &wake.tool_name {
        fields.push(pair("tool", atom(tool_name)));
    }
    list("wake", fields)
}

pub(in crate::orchestrator::context) fn render_turn_control(turn_budget: &TurnBudget) -> SExpr {
    list(
        "turn-control",
        vec![
            pair("attempt", atom(turn_budget.attempt.to_string())),
            pair(
                "checkpoint-interval",
                atom(turn_budget.checkpoint_interval.to_string()),
            ),
            pair(
                "next-checkpoint-at",
                atom(turn_budget.next_checkpoint_at.to_string()),
            ),
            pair(
                "attempts-until-checkpoint",
                atom(turn_budget.attempts_until_checkpoint.to_string()),
            ),
            pair(
                "checkpoint-due",
                atom(if turn_budget.checkpoint_due {
                    "true"
                } else {
                    "false"
                }),
            ),
            pair(
                "context-transactions-used",
                atom(turn_budget.context_transactions_used.to_string()),
            ),
            pair(
                "context-transactions-limit",
                atom(turn_budget.context_transactions_limit.to_string()),
            ),
            pair(
                "context-tx-available",
                atom(if turn_budget.context_tx_available {
                    "true"
                } else {
                    "false"
                }),
            ),
            pair("phase", atom(&turn_budget.phase)),
        ],
    )
}

fn render_objectives(objectives: &[ObjectiveRecord], visible_sessions: &HashSet<&str>) -> SExpr {
    list(
        "objectives",
        objectives
            .iter()
            .map(|objective| {
                let mut fields = vec![
                    pair("id", atom(&objective.id)),
                    pair("status", atom(objective.status.as_str())),
                    pair("revision", atom(objective.revision.to_string())),
                    pair("statement", atom(&objective.stated_objective)),
                    pair("generation", atom(objective.generation.to_string())),
                    pair(
                        "coordinator-session",
                        atom(&objective.coordinator_session_id),
                    ),
                ];
                if visible_sessions.contains(objective.delivery_session_id.as_str()) {
                    fields.push(pair(
                        "delivery-session",
                        atom(&objective.delivery_session_id),
                    ));
                }
                fields.push(pair(
                    "wait",
                    objective
                        .wait_condition
                        .as_ref()
                        .map(render_objective_wait)
                        .unwrap_or_else(|| atom("none")),
                ));
                if let Some(evaluation_id) = &objective.active_evaluation_id {
                    fields.push(pair("evaluation", atom(evaluation_id)));
                }
                if let Some(request_id) = crate::steering::input_request_id(objective) {
                    fields.push(pair("user-input-request-id", atom(request_id)));
                }
                if let Some(intent) = &objective.completion_intent {
                    fields.push(pair("phase", atom("finalizing")));
                    fields.push(pair("finalizing-activation", atom(&intent.activation_id)));
                    fields.push(pair("completion-reason", atom(&intent.reason)));
                }
                if let Some(reason) = &objective.status_reason {
                    fields.push(pair("status-reason", atom(reason)));
                }
                if let Some(token_budget) = objective.token_budget {
                    fields.push(pair("token-budget", atom(token_budget.to_string())));
                    fields.push(pair("tokens-used", atom(objective.tokens_used.to_string())));
                }
                list("objective", fields)
            })
            .collect(),
    )
}

pub(in crate::orchestrator::context) fn render_work_assignments(
    assignments: &[WorkAssignmentRecord],
) -> SExpr {
    list(
        "work-assignments",
        assignments
            .iter()
            .map(|assignment| {
                let mut fields = vec![
                    pair("id", atom(&assignment.id)),
                    pair("external-id", atom(&assignment.external_id)),
                    pair("kind", atom(&assignment.kind)),
                    pair("role", atom(&assignment.role)),
                    pair("status", atom(assignment.status.as_str())),
                    pair("summary", atom(&assignment.summary)),
                    pair("execution-session", atom(&assignment.session_id)),
                    pair(
                        "lease-expires-at",
                        atom(assignment.lease_expires_at.to_rfc3339()),
                    ),
                ];
                if let Some(request_id) = assignment.request_id.as_deref() {
                    fields.push(pair("request", atom(request_id)));
                }
                if let Some(objective_id) = assignment.objective_id.as_deref() {
                    fields.push(pair("objective", atom(objective_id)));
                }
                if let Some(counterparty_id) = assignment.counterparty_id.as_deref() {
                    fields.push(pair("counterparty", atom(counterparty_id)));
                }
                if let Some(reason) = assignment.status_reason.as_deref() {
                    fields.push(pair("status-reason", atom(reason)));
                }
                list("assignment", fields)
            })
            .collect(),
    )
}

pub(in crate::orchestrator::context) fn render_objective_wait(
    wait: &crate::memory::ObjectiveWaitCondition,
) -> SExpr {
    use crate::memory::ObjectiveWaitCondition;
    match wait {
        ObjectiveWaitCondition::ToolTask { task_id } => {
            list("tool-task", vec![pair("task-id", atom(task_id))])
        }
        ObjectiveWaitCondition::Delegation { delegation_id } => list(
            "delegation",
            vec![pair("delegation-id", atom(delegation_id))],
        ),
        ObjectiveWaitCondition::Timer { deadline } => list(
            "timer",
            vec![pair(
                "deadline",
                atom(crate::local_time::format_utc_for_local(*deadline)),
            )],
        ),
        ObjectiveWaitCondition::Permission { request_id } => {
            list("permission", vec![pair("request-id", atom(request_id))])
        }
        ObjectiveWaitCondition::UserInput {
            session_id,
            request_id,
        } => {
            let mut fields = vec![pair("session-id", atom(session_id))];
            if let Some(id) = request_id {
                fields.push(pair("request-id", atom(id)));
            }
            list("user-input", fields)
        }
        ObjectiveWaitCondition::ExternalEvent {
            topic,
            correlation_id,
        } => list(
            "external-event",
            vec![
                pair("topic", atom(topic)),
                pair("correlation-id", atom(correlation_id)),
            ],
        ),
        ObjectiveWaitCondition::ResourceAvailable { resource } => {
            list("resource-available", vec![pair("resource", atom(resource))])
        }
        ObjectiveWaitCondition::ThreadGroup { group_id } => {
            list("thread-group", vec![pair("group-id", atom(group_id))])
        }
    }
}

pub(in crate::orchestrator::context) fn execution_target_access_view(
    target: &ExecutionTargetRecord,
    authorizations: &[ExecutionTargetAuthorizationRecord],
    agent_id: Option<&str>,
    context_id: &str,
    thread_id: Option<&str>,
) -> ExecutionTargetAccessView {
    if target.owner_principal_id.is_none() {
        return ExecutionTargetAccessView {
            target_id: target.id.clone(),
            authorization_mode: "global".to_string(),
            matching_scopes: Vec::new(),
        };
    }
    let target_authorizations = authorizations
        .iter()
        .filter(|authorization| authorization.target_id == target.id)
        .collect::<Vec<_>>();
    if target_authorizations.is_empty() {
        return ExecutionTargetAccessView {
            target_id: target.id.clone(),
            authorization_mode: "owner_wide".to_string(),
            matching_scopes: Vec::new(),
        };
    }
    let mut matching_scopes = target_authorizations
        .into_iter()
        .filter(|authorization| authorization.status == ExecutionTargetAuthorizationStatus::Active)
        .filter_map(|authorization| {
            let matches = match authorization.scope {
                ExecutionTargetAuthorizationScope::Agent => {
                    agent_id.is_some_and(|id| id == authorization.scope_id)
                }
                ExecutionTargetAuthorizationScope::Context => context_id == authorization.scope_id,
                ExecutionTargetAuthorizationScope::Thread => {
                    thread_id.is_some_and(|id| id == authorization.scope_id)
                }
            };
            matches.then_some(authorization.scope)
        })
        .collect::<Vec<_>>();
    matching_scopes.sort_by_key(|scope| scope.as_str());
    matching_scopes.dedup();
    ExecutionTargetAccessView {
        target_id: target.id.clone(),
        authorization_mode: if agent_id.is_none() {
            "scoped_unknown"
        } else if matching_scopes.is_empty() {
            "scoped_denied"
        } else {
            "scoped_authorized"
        }
        .to_string(),
        matching_scopes,
    }
}

pub(in crate::orchestrator::context) fn render_execution_targets(
    targets: &[ExecutionTargetRecord],
    access: &[ExecutionTargetAccessView],
) -> SExpr {
    let default_id = targets
        .iter()
        .find(|target| target.id == crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
        .map(|target| target.id.as_str())
        .unwrap_or("none");
    let mut fields = vec![pair("default", atom(default_id))];
    fields.extend(targets.iter().map(|target| {
        let access = access.iter().find(|entry| entry.target_id == target.id);
        let mut target_fields = vec![
            pair("id", atom(&target.id)),
            pair("status", atom(target.status.as_str())),
            pair("kind", atom(target.kind.as_str())),
            pair(
                "authorization",
                atom(
                    access
                        .map(|entry| entry.authorization_mode.as_str())
                        .unwrap_or("unknown"),
                ),
            ),
        ];
        if let Some(access) = access.filter(|entry| !entry.matching_scopes.is_empty()) {
            target_fields.push(list(
                "matching-scopes",
                access
                    .matching_scopes
                    .iter()
                    .map(|scope| atom(scope.as_str()))
                    .collect(),
            ));
        }
        if let Some(platform) = target.platform.as_deref() {
            target_fields.push(pair("platform", atom(platform)));
        }
        if let Some(provider_node_id) = target.provider_node_id.as_deref() {
            target_fields.push(pair("provider-node", atom(provider_node_id)));
        }
        if !target.capabilities.is_empty() {
            target_fields.push(list(
                "capabilities",
                target.capabilities.iter().map(atom).collect(),
            ));
        }
        list("target", target_fields)
    }));
    list("execution-targets", fields)
}

/// Point the kernel at the Event. Only use this reference as the final
/// root-input when the body is present. A paged Event still needs its
/// actionable head/tail preview in evaluate.
pub(super) fn projected_chat_focus(
    focus: &ActivationFocus,
    observations: &[ContextObservation],
    rendered: &[SExpr],
    references: &ContextReferences,
) -> Option<ActivationFocus> {
    if focus.root_kind != "chat/user_message"
        || focus
            .signal_batch
            .iter()
            .any(|s| s.kind == "chat/user_message" && s.event_id != focus.root_event_id)
    {
        return None;
    }
    let (row, encoded) = observations
        .iter()
        .zip(rendered)
        .find(|(row, _)| row.id == focus.root_event_id)?;
    if references.observation_reference(&row.id)? != row.reference {
        return None;
    }
    if let Some(format) = focus.root_input_format.as_ref() {
        // The renderer owns the final byte budget. A non-truncated Event
        // can still be reference-only after format and resource overhead.
        let io = row.session_io.as_ref()?;
        if row.truncated
            || row.io_page.is_some()
            || row.topic != focus.root_kind
            || row.session_id.as_deref() != Some(focus.session_id.as_str())
            || row.principal_id.as_ref()? != focus.principal_id.as_ref()?
            || focus.trigger_event_id != row.id
            || focus.trigger_kind != row.topic
            || !focus.root_preview.is_empty()
            || &io.request.message.format != format
            || io.binding.input.format.id != format.id
            || io.binding.input.format.version != format.version
            || io.binding.input.format.encoding != io.request.message.content.encoding()
            || (format.schema_hash.is_some()
                && io.binding.input.format.schema_hash != format.schema_hash)
            || (format.contract_hash.is_some()
                && io.binding.input.format.contract_hash != format.contract_hash)
            || encoded.get_path(&["ref"]) != Some(&atom(&row.reference))
            || encoded.get_path(&["content", "complete"]) != Some(&atom("true"))
            || preview_text(&io.request.message.wire_data().json(), 800).0 != focus.trigger_preview
        {
            return None;
        }
        let mut projected = focus.clone();
        projected.trigger_preview.clone_from(&row.reference);
        return Some(projected);
    }
    if !row.budgeted_user_text() {
        return None;
    }
    let message = row.io_message.as_ref()?;
    let crate::session_io::Content::Json {
        value: crate::session_io::Data::Object(fields),
    } = &message.content
    else {
        return None;
    };
    let crate::session_io::Data::String(text) = fields.get("text")? else {
        return None;
    };
    if (!row.truncated && *text != row.preview)
        || (row.truncated && row.total_chars != text.chars().count())
    {
        return None;
    }
    let mut projected = focus.clone();
    if !row.truncated {
        projected.root_input_format = Some(message.format.clone());
    }
    projected.root_preview.clone_from(&row.reference);
    if focus.trigger_event_id == row.id {
        projected.trigger_preview.clone_from(&row.reference);
    }
    Some(projected)
}

/// Number exact origin records in first-appearance order. Appending a
/// frame can never renumber an earlier record or conflate two Principals.
fn render_frame_origin<'a>(
    origin: &'a FrameIdentityProvenance,
    keys: &mut HashMap<&'a FrameIdentityProvenance, usize>,
) -> SExpr {
    if let Some(key) = keys.get(origin) {
        return list("provenance", vec![pair("ref", atom(format!("p{key}")))]);
    }
    let key = keys.len() + 1;
    keys.insert(origin, key);
    list(
        "provenance",
        vec![
            pair("key", atom(format!("p{key}"))),
            pair(
                "state",
                atom(match origin.state {
                    FrameProvenanceState::Unknown => "unknown",
                    FrameProvenanceState::Unattributed => "unattributed",
                    FrameProvenanceState::Attributed => "attributed",
                }),
            ),
            pair("authority", atom("runtime-derived")),
            list(
                "formation",
                vec![
                    pair(
                        "principal",
                        atom(origin.formed_principal_id.as_deref().unwrap_or("unknown")),
                    ),
                    pair(
                        "session",
                        atom(origin.formed_session_id.as_deref().unwrap_or("unknown")),
                    ),
                ],
            ),
            list(
                "source-principals",
                origin.source_principal_ids.iter().map(atom).collect(),
            ),
            list(
                "source-sessions",
                origin.source_session_ids.iter().map(atom).collect(),
            ),
        ],
    )
}

#[test]
fn origin_reuse_requires_equal_formation_and_evidence() {
    let a = FrameIdentityProvenance {
        formed_principal_id: Some("a".into()),
        source_principal_ids: vec!["x".into()],
        ..Default::default()
    };
    let second_user = FrameIdentityProvenance {
        formed_principal_id: Some("b".into()),
        ..a.clone()
    };
    let mixed = FrameIdentityProvenance {
        source_principal_ids: vec!["x".into(), "y".into()],
        ..a.clone()
    };
    let same = a.clone();
    let mut keys = HashMap::new();
    for (origin, num) in [(&a, 1), (&second_user, 2), (&mixed, 3)] {
        assert_eq!(
            render_frame_origin(origin, &mut keys).get_path(&["key"]),
            Some(&atom(format!("p{num}")))
        );
    }
    assert_eq!(
        render_frame_origin(&same, &mut keys).to_string(),
        "(provenance (ref p1))"
    );
}

#[cfg(test)]
pub(in crate::orchestrator::context) fn render_context(input: ContextRenderInput<'_>) -> String {
    render_context_for_tools(None, input)
}

pub(in crate::orchestrator::context) fn render_context_for_tools(
    tools: Option<&crate::orchestrator::tool_guidance::ToolGuidance>,
    input: ContextRenderInput<'_>,
) -> String {
    let ContextRenderInput {
        local_clock,
        custom,
        context_id,
        active_session_id,
        active_principal_id,
        parent_session_id,
        sessions,
        session_working_set,
        active_activations,
        threads,
        thread_groups,
        thread_group_members,
        thread_outcomes,
        thread_signals,
        schedules,
        activation,
        concurrent_activations,
        background_tasks,
        objectives,
        work_assignments,
        execution_targets,
        execution_target_access,
        evaluation_model_policy,
        capability_bindings,
        cognitive_clock,
        frame_retirement_cooling_ticks,
        state,
        observations,
        pressure,
        attribution,
        turn_budget,
        wake,
        references,
    } = input;
    let mut inbox = Vec::with_capacity(1 + observations.len());
    inbox.push(atom("inbox"));
    let mut observation_state = vec![atom("observation-state")];
    for observation in observations {
        inbox.push(render_inbox_observation(observation));

        // Observation payload and causal identity are immutable Event facts.
        // Mutable projection metadata lives after the long Inbox so changes
        // in protection, residency, freshness, or usage do not invalidate the
        // cached prefix containing earlier observations.
        if let Some(state) = render_observation_state(observation, references) {
            observation_state.push(state);
        }
    }

    let projected = activation
        .and_then(|focus| projected_chat_focus(focus, observations, &inbox[1..], references));
    let mut kernel = vec![atom("kernel"), pair("context", atom(context_id))];
    kernel.push(pair("active-session", atom(active_session_id)));
    kernel.push(list(
        "active-principal",
        vec![
            pair("id", atom(active_principal_id.unwrap_or("unknown"))),
            pair("authority", atom("runtime")),
            pair(
                "binding",
                atom(if active_principal_id.is_some() {
                    "verified"
                } else {
                    "unknown"
                }),
            ),
        ],
    ));
    // The durable parent and delivery routes still belong to the scheduler.
    let visible_sessions = sessions
        .iter()
        .map(|s| s.session.id.as_str())
        .chain([active_session_id])
        .collect::<HashSet<_>>();
    if let Some(parent) = parent_session_id.filter(|id| visible_sessions.contains(id)) {
        kernel.push(pair("parent-session", atom(parent)));
    }
    kernel.push(pair("version", atom(state.version.to_string())));
    if !execution_targets.is_empty() {
        kernel.push(render_execution_targets(
            execution_targets,
            execution_target_access,
        ));
    }
    kernel.push(list(
        "cognitive-clock",
        vec![
            pair("tick", atom(cognitive_clock.tick.to_string())),
            pair("source", atom("signal-batch")),
            pair(
                "last-advanced-by",
                cognitive_clock
                    .last_signal_batch_id
                    .as_deref()
                    .map(atom)
                    .unwrap_or_else(|| atom("none")),
            ),
        ],
    ));
    kernel.push(list(
        "frame-retirement-policy",
        vec![
            pair("clock", atom("cognitive-activity")),
            pair(
                "cooling-ticks",
                atom(frame_retirement_cooling_ticks.to_string()),
            ),
        ],
    ));
    if let Some(evaluation) = projected.as_ref().or(activation) {
        kernel.push(render_current_activation(evaluation, references));
    }
    kernel.push(pair(
        "in-flight-activations",
        atom(
            active_activations
                .iter()
                .filter(|item| !item.status.is_terminal())
                .count()
                .to_string(),
        ),
    ));
    if !threads.is_empty() || !thread_groups.is_empty() || !schedules.is_empty() {
        kernel.push(render_thread_scheduler(
            threads,
            thread_groups,
            thread_group_members,
            thread_outcomes,
            active_activations,
            thread_signals,
            schedules,
            background_tasks,
            activation.and_then(|a| a.thread_id.as_deref()),
        ));
    }
    if !concurrent_activations.is_empty() {
        kernel.push(render_concurrent_activations(
            concurrent_activations,
            references,
        ));
    }
    if !background_tasks.is_empty() {
        kernel.push(render_background_tasks(background_tasks, references));
    }
    if !objectives.is_empty() {
        kernel.push(render_objectives(objectives, &visible_sessions));
    }
    if !work_assignments.is_empty() {
        kernel.push(render_work_assignments(work_assignments));
    }
    kernel.push(render_wake(wake, references));
    let mut pressure_fields = vec![
        pair("level", atom(&pressure.level)),
        pair(
            "estimated-tokens",
            atom(pressure.estimated_tokens.to_string()),
        ),
        pair("token-source", atom(&pressure.token_source)),
        pair("token-accuracy", atom(&pressure.token_accuracy)),
        pair("token-scope", atom(&pressure.token_scope)),
        pressure
            .token_model
            .as_deref()
            .map(|model| pair("token-model", atom(model)))
            .unwrap_or_else(|| pair("token-model", atom("unknown"))),
        pair("soft-limit", atom(pressure.soft_limit.to_string())),
        pair("hard-limit", atom(pressure.hard_limit.to_string())),
        pair(
            "maintenance-reserve",
            atom(pressure.maintenance_reserve.to_string()),
        ),
        pair("active-frames", atom(pressure.active_frames.to_string())),
        pair(
            "active-observations",
            atom(pressure.active_observations.to_string()),
        ),
    ];
    if let Some(estimate) = attribution.and_then(|totals| {
        super::space::estimate(pressure, totals, state, observations, activation)
    }) {
        pressure_fields.push(estimate);
    }
    kernel.push(list("context-pressure", pressure_fields));
    kernel.push(render_turn_control(turn_budget));

    kernel.push(list(
        "session-working-set",
        vec![
            pair(
                "active-window-seconds",
                atom(session_working_set.active_window_secs.to_string()),
            ),
            pair(
                "max-sessions",
                atom(session_working_set.max_sessions.to_string()),
            ),
            list(
                "current",
                session_working_set
                    .current_session_ids
                    .iter()
                    .map(atom)
                    .collect(),
            ),
            pair(
                "included-count",
                atom(session_working_set.full_session_ids.len().to_string()),
            ),
            list(
                "excluded",
                vec![
                    pair(
                        "archived",
                        atom(session_working_set.excluded.archived.to_string()),
                    ),
                    pair(
                        "retired",
                        atom(session_working_set.excluded.retired.to_string()),
                    ),
                    pair(
                        "isolated",
                        atom(session_working_set.excluded.isolated.to_string()),
                    ),
                    pair(
                        "outside-window",
                        atom(session_working_set.excluded.outside_window.to_string()),
                    ),
                    pair(
                        "over-count",
                        atom(session_working_set.excluded.over_count.to_string()),
                    ),
                    pair(
                        "token-budget",
                        atom(session_working_set.excluded.token_budget.to_string()),
                    ),
                ],
            ),
            pair("selection", atom(&session_working_set.selection)),
            pair(
                "absence-semantics",
                atom("not projected does not mean nonexistent; use recall or Session control metadata when evidence is required"),
            ),
        ],
    ));

    let session_directory = list(
        "session-directory",
        sessions
            .iter()
            .map(|entry| {
                let session = &entry.session;
                let mut fields = vec![
                    pair("id", atom(&session.id)),
                    pair("status", atom(session.status.as_str())),
                    pair("attention", atom(session.attention_state.as_str())),
                    pair(
                        "attention-revision",
                        atom(session.attention_revision.to_string()),
                    ),
                    pair(
                        "projection",
                        atom(match entry.projection {
                            SessionProjection::Full => "full",
                            SessionProjection::MetadataOnly => "metadata-only",
                        }),
                    ),
                    pair("title", atom(&session.title)),
                    pair(
                        "last-activity",
                        atom(crate::local_time::format_utc_for_local(
                            session.last_activity_at,
                        )),
                    ),
                ];
                fields.push(list(
                    "principals",
                    entry.principal_ids.iter().map(atom).collect(),
                ));
                if let Some(model_alias) = session
                    .model_alias
                    .as_deref()
                    .map(str::trim)
                    .filter(|model| !model.is_empty())
                {
                    fields.push(pair("model", atom(model_alias)));
                }
                if let Some(parent) = session
                    .parent_session_id
                    .as_deref()
                    .filter(|id| visible_sessions.contains(id))
                {
                    fields.push(pair("parent-session", atom(parent)));
                }
                if let Some(reason) = &session.attention_reason {
                    fields.push(pair("attention-reason", atom(reason)));
                }
                if !entry.active_activation_ids.is_empty() {
                    fields.push(list(
                        "active-activations",
                        entry.active_activation_ids.iter().map(atom).collect(),
                    ));
                }
                if !entry.active_objective_ids.is_empty() {
                    fields.push(list(
                        "active-objectives",
                        entry.active_objective_ids.iter().map(atom).collect(),
                    ));
                }
                list("session", fields)
            })
            .collect(),
    );

    let mut mind = vec![atom("mind")];
    let mut origins = HashMap::new();
    // Runtime inspection still has exact fan-in. Count each citing frame
    // once, even if it names the same source more than once.
    let mut fan_in = HashMap::<&str, usize>::new();
    for f in state
        .frames
        .iter()
        .filter(|f| !state.retired.contains(&f.id))
    {
        for source in f.sources.iter().map(String::as_str).collect::<HashSet<_>>() {
            *fan_in.entry(source).or_default() += 1;
        }
    }
    for frame in state
        .frames
        .iter()
        .filter(|frame| !state.retired.contains(&frame.id))
    {
        let body = parse(&frame.body).unwrap_or_else(|_| atom(&frame.body));
        let sources = list(
            "sources",
            frame
                .sources
                .iter()
                .map(|source| atom(references.source_name(source)))
                .collect::<Vec<SExpr>>(),
        );
        let provenance = render_frame_origin(&frame.provenance, &mut origins);
        let mut fields = vec![
            pair("id", atom(&frame.id)),
            pair("revision", atom(frame.revision.to_string())),
        ];
        if let Some(retirement) = state.retiring.get(&frame.id) {
            // The live tick is already in kernel.cognitive-clock. A countdown
            // here would rewrite the shared Mind prefix on every tool result.
            fields.push(list(
                "lifecycle",
                vec![
                    pair("state", atom("retiring")),
                    pair(
                        "requested-at-tick",
                        atom(retirement.requested_at_tick.to_string()),
                    ),
                    pair(
                        "eligible-at-tick",
                        atom(retirement.eligible_at_tick.to_string()),
                    ),
                    pair("reason", atom(&retirement.reason)),
                ],
            ));
        }
        fields.push(pair(
            "created-version",
            atom(frame.created_version.to_string()),
        ));
        fields.push(pair(
            "updated-version",
            atom(frame.updated_version.to_string()),
        ));
        if state.protected.contains(&frame.id) {
            fields.push(pair("protected", atom("true")));
        }
        let active_references = fan_in.get(frame.id.as_str()).copied().unwrap_or_default();
        if active_references > 0 {
            fields.push(list(
                "usage",
                vec![pair(
                    "referenced-by-active-frames",
                    atom(active_references.to_string()),
                )],
            ));
        }
        let freshness = freshness_for_id(state, &frame.id);
        if freshness.latest.is_some()
            || !freshness.supersedes.is_empty()
            || !freshness.superseded_by.is_empty()
        {
            fields.push(render_freshness(&freshness, references));
        }
        if !frame.sources.is_empty() {
            fields.push(sources);
        }
        fields.push(provenance);
        fields.push(pair("body", body));
        mind.push(list("frame", fields));
    }
    let active_frame_ids: std::collections::HashSet<&str> = state
        .frames
        .iter()
        .filter(|frame| !state.retired.contains(&frame.id))
        .map(|frame| frame.id.as_str())
        .collect();
    let mut active_ids = active_frame_ids.clone();
    active_ids.extend(observations.iter().map(|obs| obs.id.as_str()));
    let visible_relations: Vec<_> = state
        .relations
        .iter()
        .filter(|relation| {
            let active_endpoint = active_ids.contains(relation.subject.as_str())
                || active_ids.contains(relation.object.as_str());
            let covered_by_freshness = relation.relation == "supersedes"
                && active_frame_ids.contains(relation.subject.as_str());
            active_endpoint && !covered_by_freshness
        })
        .collect();
    if !visible_relations.is_empty() {
        mind.push(list(
            "relations",
            visible_relations
                .into_iter()
                .map(|relation| {
                    list(
                        "relation",
                        vec![
                            pair("subject", atom(references.display(&relation.subject))),
                            pair("type", atom(&relation.relation)),
                            pair("object", atom(references.display(&relation.object))),
                            pair(
                                "created-version",
                                atom(relation.created_version.to_string()),
                            ),
                        ],
                    )
                })
                .collect(),
        ));
    }
    if !state.checkpoints.is_empty() {
        mind.push(list(
            "checkpoints",
            state
                .checkpoints
                .iter()
                .map(|checkpoint| {
                    list(
                        "checkpoint",
                        vec![
                            pair("id", atom(&checkpoint.id)),
                            pair(
                                "created-version",
                                atom(checkpoint.created_version.to_string()),
                            ),
                            pair("frames", atom(checkpoint.frames.len().to_string())),
                            pair("relations", atom(checkpoint.relations.len().to_string())),
                        ],
                    )
                })
                .collect(),
        ));
    }

    // Prefix-cache order is a physical request invariant. The immutable
    // protocol and append-mostly Inbox must precede all ordinary per-request
    // state. Retiring an old observation intentionally changes the Inbox and
    // starts a new cache lineage; ordinary wake/budget/Mind changes do not.
    let mut protocol = render_protocol();
    if let Some(guide) = tools {
        guide.project_protocol(&mut protocol);
    }
    let mut context = vec![
        atom("context"),
        protocol,
        list("evaluation-profile", vec![atom("none")]),
        SExpr::List(inbox),
        SExpr::List(observation_state),
        SExpr::List(mind),
        session_directory,
        SExpr::List(kernel),
    ];
    if let Some(rom) = custom {
        // Factory configuration is immutable and cache-stable, never a Mind Frame.
        context.insert(2, rom.clone());
    }
    if let Some(definitions) = render_session_io_definitions(observations) {
        context.push(definitions);
    }
    if let Some(capabilities) = render_cognitive_capabilities(capability_bindings) {
        context.push(capabilities);
    }
    let active_session_route = sessions
        .iter()
        .find(|entry| entry.session.id == active_session_id)
        .and_then(|entry| entry.session.model_alias.as_deref())
        .map(str::trim)
        .filter(|model| !model.is_empty());
    let active_route = activation
        .and_then(|evaluation| evaluation.model_alias.as_deref())
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .or(active_session_route)
        .or_else(|| {
            (!evaluation_model_policy.primary.is_empty())
                .then_some(evaluation_model_policy.primary.as_str())
        });
    let mut model_selection_fields = vec![
        pair(
            "default",
            atom(if evaluation_model_policy.primary.is_empty() {
                "unknown"
            } else {
                &evaluation_model_policy.primary
            }),
        ),
        list(
            "agent-allowed",
            evaluation_model_policy
                .agent_allowed
                .iter()
                .map(atom)
                .collect(),
        ),
    ];
    if let Some(session_route) = active_session_route {
        model_selection_fields.push(pair("session-route", atom(session_route)));
    }
    if let Some(route) = active_route {
        model_selection_fields.push(pair("active-route", atom(route)));
    }
    context.push(list(
        "evaluation-environment",
        vec![
            list("model-selection", model_selection_fields),
            list(
                "local-time",
                vec![
                    pair("current", atom(local_clock.current_rfc3339())),
                    pair("time-zone", atom(&local_clock.time_zone)),
                    pair("utc-offset", atom(local_clock.utc_offset())),
                    pair("calendar", atom("gregorian")),
                ],
            ),
        ],
    ));
    if let Some(evaluation) = projected
        .as_ref()
        .filter(|f| f.root_input_format.is_some())
        .or(activation)
    {
        let mut directive = render_evaluation_directive(evaluation, objectives, references);
        if tools.is_some_and(|guide| !guide.has(crate::user_input::TOOL_NAME))
            && evaluation.root_kind != "chat/infer_request"
            && evaluation.objective_id.is_none()
        {
            if let Some(terminal) = directive.get_path_mut(&["terminal"]) {
                *terminal = pair("terminal", atom("produce one coherent reply to active-session via session-io-return or call no_reply if intentionally silent"));
            }
        }
        context.push(directive);
    }
    SExpr::List(context).to_string()
}

/// Render the immutable portion of one Context Inbox Observation.
///
/// The structured Delta encoding reuses this exact renderer for
/// `context-delta` additions. Keeping one renderer prevents the delta path from
/// quietly becoming a second, weaker message-history schema.
pub(crate) fn render_context_delta_observation(observation: &ContextObservation) -> SExpr {
    render_inbox_observation(observation)
}

pub(crate) fn render_session_io_definitions_excluding(
    observations: &[ContextObservation],
    excluded_refs: &std::collections::BTreeSet<String>,
    omit_default_chat_format: bool,
) -> (Option<SExpr>, std::collections::BTreeSet<String>) {
    let mut definitions = std::collections::BTreeMap::new();
    for binding in observations
        .iter()
        .filter_map(|observation| observation.io_format_binding.as_ref())
    {
        if omit_default_chat_format && binding.format.id == "morphz.chat" {
            continue;
        }
        let id = crate::session_io::hash(binding);
        if !excluded_refs.contains(&id) {
            definitions.entry(id).or_insert(binding);
        }
    }
    for io in observations
        .iter()
        .filter_map(|observation| observation.session_io.as_ref())
    {
        for binding in std::iter::once(&io.binding.input).chain(&io.binding.accept_formats) {
            if omit_default_chat_format && binding.format.id == "morphz.chat" {
                continue;
            }
            let id = crate::session_io::hash(binding);
            if !excluded_refs.contains(&id) {
                definitions.entry(id).or_insert(binding);
            }
        }
    }
    if definitions.is_empty() {
        return (None, std::collections::BTreeSet::new());
    }
    let emitted_refs = definitions.keys().cloned().collect();
    let expr = list(
        "application-format-definitions",
        definitions
            .into_iter()
            .map(|(id, definition)| {
                list(
                    "format-definition",
                    vec![
                        pair("ref", atom(id)),
                        crate::session_io::Data::from_value(&serde_json::json!(definition))
                            .expression(),
                    ],
                )
            })
            .collect(),
    );
    (Some(expr), emitted_refs)
}

pub(crate) fn render_session_io_definitions(observations: &[ContextObservation]) -> Option<SExpr> {
    render_session_io_definitions_excluding(observations, &std::collections::BTreeSet::new(), false)
        .0
}

pub(in crate::orchestrator::context) fn render_inbox_observation(
    observation: &ContextObservation,
) -> SExpr {
    // A preview has already lost its full-body budget. Typed projections
    // must use the immutable reference and required fields in that case,
    // not silently reinsert the source tree or emit sliced JSON.
    let projection_limit = |limit| if observation.truncated { 0 } else { limit };
    let resources = if observation.io_resources.is_empty() {
        observation
            .session_io
            .as_ref()
            .map(|io| &io.binding.resources)
            .unwrap_or(&observation.io_resources)
    } else {
        &observation.io_resources
    };
    let content = if let Some(page) = &observation.io_page {
        if observation.truncated {
            // A Recall page fits its original read budget, not necessarily
            // this recovery projection. Reopen the immutable tool receipt
            // itself: its text is a page envelope, not a typed message.
            let reference = crate::session_io::Data::from_value(&serde_json::json!({
                "complete": false, "reason": "context_budget",
                "event_id": observation.reference,
                "read": {"tool": "recall", "event_id": observation.reference, "offset": 0},
            }));
            list(
                "content",
                vec![
                    pair("complete", atom("false")),
                    list("immutable-resource", vec![reference.expression()]),
                ],
            )
        } else {
            list("typed-page", vec![page.expression()])
        }
    } else if let Some(io) = &observation.session_io {
        let definitions = crate::session_io::projection::input_overhead(&io.binding)
            .saturating_sub(crate::session_io::projection::resource_bytes(
                &io.binding.resources,
            ))
            .saturating_add(crate::session_io::projection::resource_bytes(resources));
        crate::session_io::projection::render(
            &io.request.message,
            &observation.reference,
            Some(&io.binding.input),
            projection_limit(io.binding.limits.max_projection_bytes).saturating_sub(definitions),
        )
    } else if let Some(message) = &observation.io_message {
        if observation.budgeted_user_text() && !observation.truncated {
            // Ordinary chat has no negotiated Session IO byte limit. The
            // enclosing prompt's token budget owns this decision.
            crate::session_io::projection::complete_content(message.content.expression())
        } else {
            let limits = observation.io_limits.clone().unwrap_or_default();
            crate::session_io::projection::render(
                message,
                &observation.reference,
                observation.io_format_binding.as_ref(),
                projection_limit(limits.max_projection_bytes)
                    .saturating_sub(crate::session_io::projection::resource_bytes(
                        &observation.io_resources,
                    ))
                    .saturating_sub(
                        observation
                            .io_format_binding
                            .as_ref()
                            .map(crate::session_io::projection::definition_bytes)
                            .unwrap_or_default(),
                    ),
            )
        }
    } else {
        let mut fields = vec![pair("representation", atom(&observation.representation))];
        if !(observation.representation == "full"
            && observation.visible_chars == observation.total_chars)
        {
            fields.push(pair(
                "visible-chars",
                atom(observation.visible_chars.to_string()),
            ));
        }
        fields.push(pair(
            "total-chars",
            atom(observation.total_chars.to_string()),
        ));
        // Keep offsets and the original event intact. Compact only known
        // complete read and foreground execution receipts.
        let compact = super::read_receipt::read_page(observation)
            .or_else(|| super::exec_receipt::completed_exec(observation));
        fields.push(pair(
            "text",
            atom(compact.as_ref().unwrap_or(&observation.preview)),
        ));
        list("content", fields)
    };
    let mut fields = vec![
        pair("ref", atom(&observation.reference)),
        pair("seq", atom(observation.sequence.to_string())),
        pair("turn", atom(observation.turn.to_string())),
    ];
    if let Some(session_id) = &observation.session_id {
        fields.push(pair("session", atom(session_id)));
    }
    if let Some(principal_id) = &observation.principal_id {
        fields.push(pair("principal", atom(principal_id)));
    }
    if let Some(mode) = observation.dispatch_mode {
        fields.push(pair("dispatch-mode", atom(mode.as_str())));
    }
    if let Some(lane) = observation
        .session_io
        .as_ref()
        .and_then(|io| io.request.lane.as_ref())
    {
        fields.push(pair("lane-id", atom(&lane.id)));
    }
    if let Some(destination) = &observation.input_destination {
        let mut target = match destination {
            crate::steering::InputDestination::Thread {
                thread_id,
                generation,
            } => vec![
                pair("kind", atom("thread")),
                pair("thread-id", atom(thread_id)),
                pair("generation", atom(generation.to_string())),
            ],
            crate::steering::InputDestination::Objective {
                objective_id,
                generation,
                ..
            } => vec![
                pair("kind", atom("objective")),
                pair("objective-id", atom(objective_id)),
                pair("generation", atom(generation.to_string())),
            ],
            crate::steering::InputDestination::UserInput {
                request_id,
                thread_id,
                generation,
                ..
            } => vec![
                pair("kind", atom("user_input")),
                pair("thread-id", atom(thread_id)),
                pair("generation", atom(generation.to_string())),
                pair("reply-to-request-id", atom(request_id)),
            ],
        };
        if let crate::steering::InputDestination::Objective {
            reply_to_request_id: Some(id),
            ..
        } = destination
        {
            target.push(pair("reply-to-request-id", atom(id)));
        }
        fields.push(list("input-destination", target));
    }
    if let Some(reply) = &observation.concurrent_assistant_reply {
        if let (Some(root), Some(text)) = (reply["root_turn_id"].as_str(), reply["text"].as_str()) {
            fields.push(list(
                "concurrent-assistant-reply",
                vec![
                    pair("root-turn", atom(root)),
                    pair("complete", atom("false")),
                    pair("visible-prefix", atom(text)),
                ],
            ));
        }
    }
    if let Some(reply) = &observation.interrupted_assistant_reply {
        if let (Some(id), Some(text)) = (reply["id"].as_str(), reply["text"].as_str()) {
            fields.push(list(
                "interrupted-assistant-reply",
                vec![pair("id", atom(id)), pair("text", atom(text))],
            ));
        }
    }
    if let Some(disposition) = &observation.response_disposition {
        fields.push(pair("response-disposition", atom(disposition)));
    }
    if let Some(attempt) = observation.attempt {
        fields.push(pair("attempt", atom(attempt.to_string())));
    }
    if let Some(caused_by) = &observation.caused_by {
        fields.push(pair("caused-by", atom(caused_by)));
    }
    if let Some(tool_name) = &observation.tool_name {
        fields.push(pair("tool", atom(tool_name)));
    }
    fields.extend([
        pair("kind", atom(&observation.kind)),
        pair("topic", atom(&observation.topic)),
        pair("actor", atom(&observation.actor)),
        pair(
            "timestamp",
            atom(crate::local_time::format_rfc3339_for_local(
                &observation.timestamp,
            )),
        ),
        content,
    ]);
    if !resources.is_empty() {
        fields.push(list(
            "resources",
            vec![crate::session_io::Data::from_value(&serde_json::json!(resources)).expression()],
        ));
    }
    if let Some(io) = &observation.session_io {
        fields.push(list(
            "format",
            vec![
                atom(&io.binding.input.format.id),
                atom(&io.binding.input.format.version),
            ],
        ));
        fields.push(pair(
            "format-binding",
            atom(crate::session_io::hash(&io.binding.input)),
        ));
        fields.push(list(
            "delivery",
            vec![
                list(
                    "accept",
                    io.binding
                        .accept_formats
                        .iter()
                        .map(|format| atom(crate::session_io::hash(format)))
                        .collect(),
                ),
                list(
                    "required",
                    io.binding
                        .required_formats
                        .iter()
                        .map(|format| {
                            crate::session_io::Data::from_value(&serde_json::json!(format))
                                .expression()
                        })
                        .collect(),
                ),
            ],
        ));
    }
    if let Some(binding) = &observation.io_format_binding {
        fields.push(list(
            "format",
            vec![atom(&binding.format.id), atom(&binding.format.version)],
        ));
        fields.push(pair(
            "format-binding",
            atom(crate::session_io::hash(binding)),
        ));
    }
    if let Some(tool_status) = &observation.tool_status {
        fields.push(pair("tool-status", atom(tool_status)));
    }
    if let Some(output_empty) = observation.output_empty {
        fields.push(pair(
            "output-empty",
            atom(if output_empty { "true" } else { "false" }),
        ));
    }
    if let Some(resource) = &observation.resource {
        let mut resource_fields = vec![
            pair("kind", atom(&resource.kind)),
            pair("key", atom(&resource.key)),
        ];
        if let Some(version) = &resource.version {
            resource_fields.push(pair("version", atom(version)));
        }
        fields.push(list("resource", resource_fields));
    }
    if let Some(receipt) = &observation.response_annotation_receipt {
        fields.push(receipt.expression());
    }
    list("observation", fields)
}

pub(in crate::orchestrator::context) fn annotation_receipt_owner_matches(
    thread: &ThreadRecord,
    activation: &ThreadActivationRecord,
) -> bool {
    thread.context_id == activation.context_id
        && thread.session_id == activation.session_id
        && thread.agent_id == activation.agent_id
        && thread.root_turn_id == activation.root_turn_id
        && thread.generation == activation.generation
        && thread.initiating_principal_id == activation.initiating_principal_id
}

pub(in crate::orchestrator::context) fn annotation_receipt_source_matches(
    event: &Event,
    thread: &ThreadRecord,
    source: &ThreadActivationRecord,
) -> bool {
    event.sequence.is_some()
        && annotation_receipt_owner_matches(thread, source)
        && event
            .payload
            .get("context_id")
            .and_then(serde_json::Value::as_str)
            == Some(thread.context_id.as_str())
        && event_session(event) == Some(thread.session_id.as_str())
        && event
            .payload
            .get("thread_id")
            .and_then(serde_json::Value::as_str)
            == Some(thread.id.as_str())
        && event
            .payload
            .get("root_turn_id")
            .and_then(serde_json::Value::as_str)
            == Some(thread.root_turn_id.as_str())
        && event
            .payload
            .get("activation_id")
            .and_then(serde_json::Value::as_str)
            == Some(source.id.as_str())
        && event
            .payload
            .get("attempt_id")
            .and_then(serde_json::Value::as_str)
            == Some(source.id.as_str())
        && event
            .payload
            .get("trigger_event_id")
            .and_then(serde_json::Value::as_str)
            == Some(source.trigger_event_id.as_str())
        && event
            .payload
            .get("trigger_sequence")
            .and_then(serde_json::Value::as_u64)
            == Some(source.trigger_sequence)
        && event
            .payload
            .get("thread_generation")
            .and_then(serde_json::Value::as_u64)
            == Some(thread.generation)
        && event
            .payload
            .get("response_annotations")
            .and_then(serde_json::Value::as_str)
            == Some(thread.response_annotations.as_str())
        && event_principal(event) == thread.initiating_principal_id.as_deref()
        && event
            .payload
            .get("model_attempt_id")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|id| !id.is_empty())
}

pub(in crate::orchestrator::context) fn render_observation_state(
    observation: &ContextObservation,
    references: &ContextReferences,
) -> Option<SExpr> {
    let mut state_fields = vec![pair("ref", atom(&observation.reference))];
    if observation.protected {
        state_fields.push(pair("protected", atom("true")));
    }
    // Presence in Inbox already means active and observations produced by the
    // current projection are retrievable by default. Emit residency only when
    // a future or legacy projection explicitly differs from those defaults.
    if !observation.retrievable {
        state_fields.push(list("residency", vec![pair("retrievable", atom("false"))]));
    }
    if observation.freshness.latest.is_some()
        || !observation.freshness.supersedes.is_empty()
        || !observation.freshness.superseded_by.is_empty()
    {
        state_fields.push(render_freshness(&observation.freshness, references));
    }
    let usage = observation.usage.model_visible();
    if usage != ContextUsage::default() {
        state_fields.push(render_usage(&usage));
    }
    (state_fields.len() > 1).then(|| list("state", state_fields))
}

pub(in crate::orchestrator::context) fn freshness_for_id(
    state: &MindState,
    id: &str,
) -> ContextFreshness {
    let mut freshness = ContextFreshness::default();
    for relation in &state.relations {
        if relation.relation != "supersedes" {
            continue;
        }
        if relation.subject == id {
            freshness.latest.get_or_insert(true);
            freshness.supersedes.push(relation.object.clone());
        }
        if relation.object == id {
            freshness.latest = Some(false);
            freshness.superseded_by.push(relation.subject.clone());
        }
    }
    freshness
}

pub(in crate::orchestrator::context) fn render_freshness(
    freshness: &ContextFreshness,
    references: &ContextReferences,
) -> SExpr {
    let mut fields = Vec::new();
    if let Some(latest) = freshness.latest {
        fields.push(pair("latest", atom(if latest { "true" } else { "false" })));
    }
    if !freshness.supersedes.is_empty() {
        fields.push(list(
            "supersedes",
            freshness
                .supersedes
                .iter()
                .map(|id| atom(references.display(id)))
                .collect(),
        ));
    }
    if !freshness.superseded_by.is_empty() {
        fields.push(list(
            "superseded-by",
            freshness
                .superseded_by
                .iter()
                .map(|id| atom(references.display(id)))
                .collect(),
        ));
    }
    list("freshness", fields)
}

fn render_usage(usage: &ContextUsage) -> SExpr {
    let mut fields = Vec::new();
    for (name, value) in [
        ("reference-count-total", usage.reference_count_total),
        ("reference-count-recent", usage.reference_count_recent),
        (
            "referenced-by-active-frames",
            usage.referenced_by_active_frames,
        ),
    ] {
        if value > 0 {
            fields.push(pair(name, atom(value.to_string())));
        }
    }
    if let Some(sequence) = usage.last_referenced_sequence {
        fields.push(pair("last-referenced-seq", atom(sequence.to_string())));
    }
    list("usage", fields)
}

pub(in crate::orchestrator::context) fn render_cognitive_capabilities(
    bindings: &[ContextCapabilityBindingRecord],
) -> Option<SExpr> {
    bindings
        .iter()
        .any(|binding| {
            binding.enabled
                && binding.capability_id == crate::experimental::COGNITIVE_COORDINATION
        })
        .then(|| {
            list(
                "cognitive-capabilities",
                vec![list(
                    "capability",
                    vec![
                        pair("id", atom(crate::experimental::COGNITIVE_COORDINATION)),
                        pair("tool", atom("coordinate")),
                        list("operations", vec![atom("evaluate")]),
                        pair(
                            "activation",
                            atom("required for ordinary user turns: Runtime dispatches coordinated evaluation before local synthesis; participant child evaluations remain local to prevent recursion"),
                        ),
                        pair(
                            "contract",
                            atom("the initiator coordinates this request; participants evaluate independently; Runtime preserves provenance and unresolved alternatives; unavailable membership or transport must be reported, never simulated"),
                        ),
                    ],
                )],
            )
        })
}

fn context_tx_contract_sexpr(compact_operations: bool) -> SExpr {
    let operations = CONTEXT_OPERATIONS
        .iter()
        .map(|operation| {
            if compact_operations {
                list("op", vec![atom(operation.name), atom(operation.syntax)])
            } else {
                list(
                    "operation",
                    vec![
                        pair("name", atom(operation.name)),
                        pair("syntax", atom(operation.syntax)),
                        pair("meaning", atom(operation.meaning)),
                    ],
                )
            }
        })
        .collect::<Vec<_>>();
    list(
        "context-tx-contract",
        vec![
            pair("tool", atom("context_tx")),
            pair("argument", atom("transaction")),
            pair("syntax", atom("(context-tx (base-version N) (reason \"...\") OP...)")),
            pair("body-arity", atom("create derive revise one-or-more")),
            pair("body-normalization", atom("multiple BODY values normalize to (context-body BODY...)")),
            pair("revise-semantics", atom("replaces entire frame body; restate all kept fields")),
            pair("source-placement", atom("create forbids from; derive/revise put optional (from SOURCE...) immediately after ID")),
            pair("reason-required-for", atom("retire retire-session unprotect unrelate rollback drop-checkpoint (transaction-level)")),
            pair("checkpoint-policy", atom("explicit checkpoint/rollback before high-risk edits; Runtime only interprets supersedes relations")),
            list(
                "frame-retirement-policy",
                vec![
                    pair("observation-retire", atom("immediate")),
                    pair("capacity-policy", atom("space-estimate gives approximate tokens. aim-if-safe is advisory. Release absorbed Inbox evidence or consolidate redundant Mind facts as needed. Preserve unique facts and active work.")),
                    pair("ordinary-frame-retire", atom("organizing-window")),
                    pair("ordinary-frame-immediate-token-relief", atom("0")),
                    pair("frame-selection", atom("semantic-value-validity-usage-and-relations")),
                    pair("frame-size-alone", atom("never-a-retirement-reason")),
                    pair("successor-fast-path", atom("sources-and-supersedes")),
                ],
            ),
            list("operations", operations),
        ],
    )
}

pub(in crate::orchestrator::context) fn render_protocol() -> SExpr {
    render_protocol_with_options(true)
}

pub(in crate::orchestrator::context) fn render_protocol_with_options(
    include_language_card: bool,
) -> SExpr {
    let mut sections = vec![pair("version", atom(CONTEXT_PROTOCOL_VERSION.to_string()))];
    if include_language_card {
        let yao_language_card = crate::sexpr::parse(crate::yao::LANGUAGE_CARD)
            .expect("canonical Yao Language Card must remain one valid S-expression");
        sections.push(yao_language_card);
    }
    sections.extend([
            list(
                "layout-contract",
                vec![
                    pair(
                        "physical-order",
                        atom("protocol → [custom] → evaluation-profile → inbox → observation-state → mind → session-directory → kernel → [application-format-definitions] → [cognitive-capabilities] → evaluation-environment → evaluate"),
                    ),
                    pair(
                        "prefix-vs-tail",
                        atom("protocol+evaluation-profile+event-sequence inbox form cache prefix; observation-state..evaluate are dynamic tail; evaluate is sole entry; retiring inbox observations rebuilds prefix"),
                    ),
                ],
            ),
            list(
                "routing-contract",
                vec![
                    pair("rule", atom("Context owns shared Mind; active-session owns reply; answer active-session or return typed infer value to parent Plan; use send_message/session_signal for other Sessions; context_tx commits serialize per Context")),
                ],
            ),
            list(
                "model-selection-contract",
                vec![pair(
                    "rule",
                    atom("route frozen by Runtime (task > session > primary); infer/schedule_tx reject unauthorized models without fallback"),
                )],
            ),
            list(
                "time-contract",
                vec![
                    pair(
                        "authority",
                        atom("use evaluation-environment.local-time for user dates/deadlines/schedules (explicit RFC3339 offset)"),
                    ),
                ],
            ),
            list(
                "evaluation-responsibility-contract",
                vec![
                    pair(
                        "responsibility",
                        atom("advances only the task expressed by root-turn; DialogueTurn handles dialogue, Execution Thread handles tool continuations"),
                    ),
                    pair(
                        "concurrent",
                        atom("kernel.concurrent-activations is read-only state for other Execution and Delivery Threads; answer progress from physical state without repeating pending-tools"),
                    ),
                    pair(
                        "objective-binding",
                        atom("objective-binding=none keeps Objectives read-only; evaluate.supervision routes completion without objective control"),
                    ),
                ],
            ),
            list(
                "session-concurrency-contract",
                vec![
                    pair(
                        "rule",
                        atom("concurrent Threads order by seq; tool waits do not block user turns; re-check late tool results against newer Mind; <=1 terminal reply per session+root-turn"),
                    ),
                ],
            ),
            list(
                "session-attention-contract",
                vec![
                    pair(
                        "working-set",
                        atom("retire-session/restore-session toggle candidate residency (never deletes Events); new directed events auto-restore"),
                    ),
                ],
            ),
            list(
                "reality-contract",
                vec![
                    pair("name", atom(REALITY_CONTRACT_NAME)),
                    pair("ref", atom("system-prompt.runtime-contracts")),
                ],
            ),
            list(
                "epistemic-contract",
                vec![
                    pair("name", atom(EPISTEMIC_CONTRACT_NAME)),
                    pair("ref", atom("system-prompt.runtime-contracts")),
                ],
            ),
            list(
                "metadata-semantics",
                vec![
                    pair(
                        "ref",
                        atom("@eN is seq ref (pass unchanged to recall/context_tx); seq!=truth; usage counts (from ...) references"),
                    ),
                    pair(
                        "defaults",
                        atom("(relation S T O V) means subject S, type T, object O, created-version V; frame (v1 N) means revision 1, created-version and updated-version N; mind frames omit (protected false), (lifecycle (state active)), empty (sources); full inbox observations omit duplicate visible-chars; observation-state emits non-defaults only"),
                    ),
                ],
            ),
            list(
                "objective-contract",
                vec![
                    pair(
                        "creation",
                        atom("objective_create only for multi-evaluation/async-wait/restart work; Runtime creates its ID and binds current Agent/Context/Session"),
                    ),
                    pair(
                        "lifecycle",
                        atom("register waits via objective_update(status=active, wait_condition=...) without polling; complete via objective_update(status=completed, evidence_refs=...) then atomic final reply; use latest base_revision"),
                    ),
                ],
            ),
            list(
                "thread-scheduler-contract",
                vec![
                    pair(
                        "ops",
                        atom("direct tools inherit evaluate.thread.id; schedule_tx is exclusive; steer supplemental user input by Thread/Objective+request-id when directed; continue steering_draft from draft+input without assuming unexecuted tools"),
                    ),
                ],
            ),
            list(
                "identity-contract",
                vec![
                    pair(
                        "authority",
                        atom("kernel.active-principal, session-directory.principals, observation.principal are truth; use principal tool on conflict without guessing"),
                    ),
                ],
            ),
            list(
                "response-contract",
                vec![
                    list(
                        "reply",
                        vec![
                            pair("form", atom("the explicit frozen session-io-return carrier and caller_format own delivery, independently of annotations_enabled. Bare (eval ...) or (infer ...) in ordinary text is data, never control; native_v3 uses native calls with exact original business arguments and _morphz metadata when enabled; verify scope/Mind before replying")),
                        ],
                    ),
                    list(
                        "no-reply",
                        vec![
                            pair("rule", atom("exclusive call: silent ends intentionally, wait awaits verified Runtime work/timer")),
                        ],
                    ),
                    list(
                        "act",
                        vec![
                            pair("rule", atom("physical-tools (+optional context_tx) only when root-input needs new external results")),
                        ],
                    ),
                    list(
                        "maintain",
                        vec![
                            pair("rule", atom("standalone context_tx; on_success if offered and finished, otherwise continue to reply/no_reply/act")),
                        ],
                    ),
                    list(
                        "schedule",
                        vec![
                            pair("rule", atom("exclusive schedule_tx; explain after receipt")),
                        ],
                    ),
                    list(
                        "deliver-completions",
                        vec![
                            pair("rule", atom("thread.kind=delivery merges pending/deferred completions via session-io-return or no_reply; no physical tools")),
                        ],
                    ),
                ],
            ),
            list(
                "session-output-contract",
                vec![
                    pair("other-session", atom("send_message publishes passively and session_signal wakes DialogueTurn in another Session of same Agent; never target active-session")),
                ],
            ),
            list(
                "tool-result-contract",
                vec![
                    pair(
                        "rule",
                        atom("results arrive via role=tool + observation_ref (persisted Event) into inbox; output_state=empty means completed with no text"),
                    ),
                ],
            ),
            list(
                "skill-discovery-contract",
                vec![
                    pair(
                        "scope",
                        atom("discover by root-input intent without binding to a platform, domain, or specific Skill name"),
                    ),
                    list(
                        "fallback",
                        vec![
                            pair("primary", atom("prefer direct tools")),
                            pair("backup", atom("on missing/failing capability when list_skills is offered, read only selected SKILL.md")),
                        ],
                    ),
                    pair(
                        "failure-boundary",
                        atom("declare unavailable only after direct capability and on-demand Skill discovery fail for this intent. When it is not offered, state the actual current capability boundary"),
                    ),
                ],
            ),
            context_tx_contract_sexpr(false),
        ]);
    list("protocol", sections)
}

/// Compact Context protocol for Chat posture: preserves cognitive memory,
/// identity, reality/epistemic contracts, and exact `context-tx-contract`
/// while omitting Work-only orchestration contracts (`objective`, `thread-scheduler`,
/// `skill-discovery`, `execution-target`) until `morph` enters `work`.
pub(crate) fn render_chat_protocol(include_language_card: bool) -> SExpr {
    let mut sections = vec![pair("version", atom(CONTEXT_PROTOCOL_VERSION.to_string()))];
    if include_language_card {
        let yao_language_card = crate::sexpr::parse(crate::yao::LANGUAGE_CARD)
            .expect("canonical Yao Language Card must remain one valid S-expression");
        sections.push(yao_language_card);
    }
    sections.extend([
        list(
            "layout-contract",
            vec![
                pair(
                    "physical-order",
                    atom("protocol -> [custom] -> evaluation-profile -> inbox -> observation-state -> mind -> session-directory -> kernel -> [cognitive-capabilities] -> evaluation-environment -> evaluate"),
                ),
            ],
        ),
        list(
            "routing-contract",
            vec![pair(
                "rule",
                atom("Context owns shared Mind; active-session owns reply; context_tx commits serialize per Context"),
            )],
        ),
        list(
            "time-contract",
            vec![pair(
                "authority",
                atom("use evaluation-environment.local-time for dates/deadlines (explicit RFC3339 offset)"),
            )],
        ),
        list(
            "identity-contract",
            vec![pair(
                "authority",
                atom("kernel.active-principal, session-directory.principals, observation.principal are truth; enforce Principal boundaries without guessing"),
            )],
        ),
        list(
            "reality-contract",
            vec![
                pair("name", atom(REALITY_CONTRACT_NAME)),
                pair("ref", atom("system-prompt.runtime-contracts")),
            ],
        ),
        list(
            "epistemic-contract",
            vec![
                pair("name", atom(EPISTEMIC_CONTRACT_NAME)),
                pair("ref", atom("system-prompt.runtime-contracts")),
            ],
        ),
        list(
            "metadata-semantics",
            vec![
                pair(
                    "ref",
                    atom("@eN is seq ref (pass unchanged to recall/context_tx); seq!=truth; usage counts (from ...) references"),
                ),
                pair(
                    "defaults",
                    atom("(relation S T O V) means subject S, type T, object O, created-version V; frame (v1 N) means revision 1, created-version and updated-version N; mind omits (protected false) and (lifecycle (state active)); full inbox omits duplicate visible-chars"),
                ),
            ],
        ),
        list(
            "response-contract",
            vec![
                list(
                    "reply",
                    vec![pair(
                        "form",
                        atom("return ordinary UTF-8 text directly via frozen session-io-return; bare (eval ...)/(infer ...) is inert data; verify Mind/inbox first"),
                    )],
                ),
                list(
                    "no-reply",
                    vec![pair(
                        "rule",
                        atom("exclusive no_reply(mode=silent|wait)"),
                    )],
                ),
                list(
                    "maintain",
                    vec![pair(
                        "rule",
                        atom("context_tx/recall for Mind or pressure; standalone context_tx can finish via advertised on_success, otherwise continue to reply/no_reply/morph"),
                    )],
                ),
                list(
                    "morph",
                    vec![pair(
                        "rule",
                        atom("exclusive morph(to=\"work\", reason=...) when files, workspace, tools, execution, delegation, skills, or Objectives are needed; switches posture in place without replying"),
                    )],
                ),
            ],
        ),
        context_tx_contract_sexpr(true),
    ]);
    list("protocol", sections)
}

pub(in crate::orchestrator::context) fn pressure_for(
    estimated_tokens: usize,
    active_frames: usize,
    active_observations: usize,
    config: &OrchestratorConfig,
) -> ContextPressure {
    let critical_at = config
        .context_hard_token_limit
        .saturating_sub(config.context_maintenance_reserve_tokens);
    let notice_at = config.context_soft_token_limit.saturating_mul(3) / 4;
    let level = if estimated_tokens >= critical_at {
        "critical"
    } else if estimated_tokens >= config.context_soft_token_limit {
        "warning"
    } else if estimated_tokens >= notice_at {
        "notice"
    } else {
        "normal"
    };
    ContextPressure {
        level: level.to_string(),
        estimated_tokens,
        token_source: default_context_token_source(),
        token_accuracy: default_context_token_accuracy(),
        token_scope: default_context_token_scope(),
        token_model: None,
        soft_limit: config.context_soft_token_limit,
        hard_limit: config.context_hard_token_limit,
        maintenance_reserve: config.context_maintenance_reserve_tokens,
        active_frames,
        active_observations,
    }
}

pub(in crate::orchestrator::context) fn turn_budget_for(
    events: &[Event],
    config: &OrchestratorConfig,
) -> TurnBudget {
    let after_cycle_boundary = events
        .iter()
        // Objective evaluations are continuations of the same user-owned work,
        // not fresh maintenance budgets. Resetting here allowed a stuck
        // Objective to receive another emergency allowance indefinitely.
        .rposition(|event| {
            matches!(
                event.event_type.as_str(),
                TYPE_USER_MESSAGE
                    | crate::event::TYPE_SESSION_MESSAGE
                    | TYPE_SESSION_SIGNAL
                    | TYPE_RUNTIME_WAKE
            )
        })
        .map(|index| &events[index + 1..])
        .unwrap_or(events);
    let assistant_calls = after_cycle_boundary
        .iter()
        .filter(|event| event.topic == "chat/assistant_call")
        .collect::<Vec<_>>();
    let context_transactions_used = assistant_calls
        .iter()
        .filter(|event| {
            event
                .payload
                .get("continuation_tool_calls")
                // Backward compatibility for calls persisted before the
                // one-shot continuation envelope rename.
                .or_else(|| event.payload.get("transcript_tool_calls"))
                .or_else(|| event.payload.get("tool_calls"))
                .and_then(|value| value.as_array())
                .is_some_and(|calls| {
                    calls.iter().any(|call| {
                        call.get("function")
                            .and_then(|function| function.get("name"))
                            .and_then(|value| value.as_str())
                            == Some("context_tx")
                    })
                })
        })
        .count();
    // An Attempt counts model evaluations in the current user turn or Objective continuation cycle,
    // not tool calls. Multiple tools launched in parallel by one response still count once. A
    // checkpoint appears only on exact evaluation multiples; the next evaluation automatically
    // returns to `work`, so no extra state transition is required to clear a hard gate.
    turn_budget_from_counts(assistant_calls.len(), context_transactions_used, config)
}

pub(super) fn turn_budget_from_counts(
    prior_attempts: usize,
    context_transactions_used: usize,
    config: &OrchestratorConfig,
) -> TurnBudget {
    let checkpoint_interval = config.attempt_soft_checkpoint_interval.max(1);
    let context_transactions_limit = config.max_context_transactions_per_turn.max(1);
    let attempt = prior_attempts.saturating_add(1);
    let checkpoint_due = attempt.is_multiple_of(checkpoint_interval);
    let next_checkpoint_at = if checkpoint_due {
        attempt
    } else {
        attempt
            .saturating_div(checkpoint_interval)
            .saturating_add(1)
            .saturating_mul(checkpoint_interval)
    };
    let phase = if checkpoint_due {
        "soft-checkpoint"
    } else {
        "work"
    };
    TurnBudget {
        attempt,
        checkpoint_interval,
        next_checkpoint_at,
        attempts_until_checkpoint: next_checkpoint_at.saturating_sub(attempt),
        checkpoint_due,
        context_transactions_used,
        context_transactions_limit,
        context_tx_available: config.context_transactions_enabled
            && context_transactions_used < context_transactions_limit,
        phase: phase.to_string(),
    }
}

pub(in crate::orchestrator::context) fn wake_for(events: &[Event]) -> WakeSignal {
    let latest = events.iter().rev().find(|event| {
        crate::event::is_input_event(event)
            || event.event_type == TYPE_SESSION_SIGNAL
            || event.event_type == TYPE_RUNTIME_WAKE
            || event.event_type == TYPE_TOOL_OUTPUT
            || event.event_type == TYPE_INFER_REQUEST
    });
    let Some(event) = latest else {
        return WakeSignal {
            cause: "session-start".to_string(),
            event_id: None,
            tool_name: None,
            visible_in_inbox: false,
        };
    };
    wake_for_event(event)
}

pub(in crate::orchestrator::context) fn wake_for_event(event: &Event) -> WakeSignal {
    let tool_name = event
        .payload
        .get("tool_name")
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned);
    let cause = if crate::event::is_input_event(event) {
        "user-message"
    } else if event.event_type == TYPE_SESSION_SIGNAL {
        "session-signal"
    } else if event.event_type == TYPE_RUNTIME_WAKE {
        "runtime-wake"
    } else if event.topic == "chat/dialogue_retry" {
        // This is the same logical DialogueTurn with a new fenced generation,
        // not a new user utterance or an unrelated infer program.
        "dialogue-retry"
    } else if event.event_type == TYPE_INFER_REQUEST {
        // The Agent has to be able to tell that its own half-evaluated program
        // is what is waiting, not a person.
        "infer-request"
    } else if tool_name.as_deref() == Some("context_tx") {
        "context-transaction-result"
    } else if tool_name.as_deref() == Some("objective_supervisor") {
        "objective-continuation"
    } else {
        "tool-output"
    };
    WakeSignal {
        cause: cause.to_string(),
        event_id: Some(event.id.clone()),
        tool_name,
        visible_in_inbox: is_observation(event),
    }
}
