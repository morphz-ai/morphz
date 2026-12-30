use super::*;

const TARGET_GRANT_PAGE: usize = 1_000;

// A full grant page cannot prove "no history" or "no matching grant".
// Recheck just the owned nodes in this bounded snapshot, never page through
// unrelated grants or use the model-facing directory as dispatch authority.
async fn complete_target_access(
    store: &dyn ExecutionTargetAuthorizationStore,
    owner: &str,
    agent: &str,
    context: &str,
    thread: Option<&str>,
    access: &mut ExecutionTargetAccessView,
) -> Result<(), DynError> {
    use ExecutionTargetAuthorizationScope::{Agent, Context, Thread};
    if access.authorization_mode == "owner_wide"
        && !store
            .has_execution_target_authorization_history(&access.target_id)
            .await?
    {
        return Ok(());
    }
    let mut scopes = Vec::new();
    for (scope, id) in [
        (Agent, Some(agent)),
        (Context, Some(context)),
        (Thread, thread),
    ] {
        let Some(id) = id else { continue };
        // The registry has a unique key on these four fields.
        let found = store
            .list_execution_target_authorizations(ExecutionTargetAuthorizationFilter {
                owner_principal_id: Some(owner.to_owned()),
                target_id: Some(access.target_id.clone()),
                scope: Some(scope),
                scope_id: Some(id.to_owned()),
                active_only: true,
                limit: Some(1),
            })
            .await?;
        if !found.is_empty() {
            scopes.push(scope);
        }
    }
    access.authorization_mode = if scopes.is_empty() {
        "scoped_denied"
    } else {
        "scoped_authorized"
    }
    .into();
    access.matching_scopes = scopes;
    Ok(())
}

// Resolve only the model's directory scope. The dispatcher still validates
// the live route, capability and authorization for every operation. A new
// input with a known default must use the same view as its first local read.
fn non_mobile_route<'a>(
    current: &ThreadActivationRecord,
    thread: &'a ThreadRecord,
    root: Option<&'a Event>,
    session: Option<&'a SessionRecord>,
) -> Option<&'a str> {
    use crate::memory::{ThreadControlState, ThreadKind};
    let principal = current.initiating_principal_id.as_deref()?;
    if thread.kind == ThreadKind::Delivery
        || thread.lifecycle.is_terminal()
        || thread.control_state != ThreadControlState::Active
        || thread.generation != current.generation
        || thread.agent_id != current.agent_id
        || thread.context_id != current.context_id
        || thread.session_id != current.session_id
        || thread.root_turn_id != current.root_turn_id
        || thread.initiating_principal_id.as_deref()? != principal
    {
        return None;
    }
    let route = if let Some(id) = thread.target_id.as_deref() {
        id
    } else {
        // Match resolve_unbound_session_physical_target only for an exact
        // user input, never a synthetic wake, a guessed session or a peer.
        let root = root?;
        let session = session?;
        if !crate::event::is_input_event(root)
            || root.id != current.root_turn_id
            || event_session(root)? != current.session_id
            || event_principal(root)? != principal
            || session.id != current.session_id
            || session.agent_id != current.agent_id
            || session.context_id != current.context_id
        {
            return None;
        }
        match root.payload.get("deferred_target_id") {
            Some(id) => id.as_str()?.trim(),
            None => session
                .default_target_id
                .as_deref()
                .unwrap_or(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
                .trim(),
        }
    };
    (!route.is_empty()
        && !crate::mobile_sandbox::is_mobile_edge_target(route)
        && !crate::browser_edge::is_browser_edge(route))
    .then_some(route)
}

// A logical directory lookup has no physical target_id. Only an actual
// lookup in this Thread generation makes the live catalog relevant. A
// sibling's lookup or a user mentioning a tool by name does not.
fn requested_target_directory(
    event: &Event,
    owner: Option<(&ThreadActivationRecord, &str)>,
) -> bool {
    let Some((current, thread_id)) = owner else {
        return false;
    };
    let field = |k: &str| event.payload.get(k).and_then(serde_json::Value::as_str);
    event.topic == "chat/tool_output"
        && event.event_type == TYPE_TOOL_OUTPUT
        && matches!(
            field("tool_name"),
            Some("list_targets" | "inspect_target" | "resolve_target")
        )
        && field("thread_id") == Some(thread_id)
        && field("root_turn_id") == Some(current.root_turn_id.as_str())
        && field("session_id") == Some(current.session_id.as_str())
        && field("context_id") == Some(current.context_id.as_str())
        && event
            .payload
            .get("thread_generation")
            .and_then(serde_json::Value::as_u64)
            == Some(current.generation)
}

// Run only on the already authorized, unretired Inbox projection. A text
// preview, URI, shared seed or chat attachment cannot grant access to pixels.
fn owned_image_read<'a>(
    event: &'a Event,
    current: &ThreadActivationRecord,
    thread_id: &str,
) -> Option<&'a [serde_json::Value]> {
    if event.topic != "chat/tool_output" || event.event_type != TYPE_TOOL_OUTPUT {
        return None;
    }
    let items = event.payload.get("model_attachments")?.as_array()?;
    let field = |k: &str| event.payload.get(k).and_then(serde_json::Value::as_str);
    (field("tool_name") == Some("read")
        && field("tool_status") == Some("success")
        && field("context_id") == Some(current.context_id.as_str())
        && field("session_id") == Some(current.session_id.as_str())
        && field("root_turn_id") == Some(current.root_turn_id.as_str())
        && field("thread_id") == Some(thread_id)
        && event.payload.get("thread_generation")?.as_u64()? == current.generation
        && event_principal(event) == current.initiating_principal_id.as_deref())
    .then_some(items)
}

/// Compact steps need a binding for every image, not just a visible
/// observation or one image in a mixed attachment batch.
pub(in crate::orchestrator) fn owned_image_step(
    output: &Event,
    activation: &ThreadActivationRecord,
    thread_id: &str,
) -> bool {
    owned_image_read(output, activation, thread_id).is_some_and(|items| {
        !items.is_empty()
            && items
                .iter()
                .all(|item| crate::model_input::attachment_image_ref(item).is_some())
    })
}

#[cfg(test)]
fn active_test_thread() -> ThreadActivationRecord {
    serde_json::from_value(serde_json::json!({
        "id":"active","revision":1,"generation":3,"agent_id":"agent",
        "context_id":"ctx","session_id":"session","root_turn_id":"root",
        "initiating_principal_id":"alice","trigger_event_id":"next",
        "trigger_sequence":12,"trigger_kind":"chat/tool_output","status":"running",
        "created_at":"2026-12-15T04:22:00Z","updated_at":"2026-12-15T04:22:00Z"
    }))
    .unwrap()
}

#[test]
fn mobile_directory_requires_a_proven_route_and_keeps_explicit_mobile_selections() {
    use serde_json::json;
    let current = active_test_thread();
    let mut thread: ThreadRecord = serde_json::from_value(json!({
        "id":"thread","revision":1,"generation":3,"agent_id":"agent",
        "context_id":"ctx","session_id":"session","root_turn_id":"root",
        "initiating_principal_id":"alice","kind":"execution","lifecycle":"open",
        "control_state":"active","executor_kind":"self","delivery_status":"none",
        "supervision":{"lifetime":"attached","supervisor_kind":"thread",
                       "supervisor_id":"parent","generation":1,"parent_thread_id":"parent"},
        "created_at":current.created_at,"updated_at":current.updated_at
    }))
    .unwrap();
    let mut session: SessionRecord = serde_json::from_value(json!({
        "id":"session","agent_id":"agent","context_id":"ctx","status":"active","title":"test",
        "created_at":current.created_at,"updated_at":current.updated_at,"last_activity_at":current.updated_at
    })).unwrap();
    let mut root = Event::new(
        "root".into(),
        "alice".into(),
        crate::event::TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        serde_json::from_value(json!({
            "session_id":"session","principal_id":"alice"
        }))
        .unwrap(),
    );
    assert_eq!(
        non_mobile_route(&current, &thread, None, Some(&session)),
        None
    );
    assert_eq!(non_mobile_route(&current, &thread, Some(&root), None), None);
    let route = |t: &ThreadRecord, r: &Event, s: &SessionRecord| {
        non_mobile_route(&current, t, Some(r), Some(s)).map(str::to_owned)
    };
    assert_eq!(
        route(&thread, &root, &session).as_deref(),
        Some("target-default")
    );
    session.default_target_id = Some("mobile-ios-work".into());
    assert_eq!(route(&thread, &root, &session), None);
    session.default_target_id = Some("mac".into());
    root.payload
        .insert("deferred_target_id".into(), json!("mobile-android-work"));
    assert_eq!(route(&thread, &root, &session), None);
    thread.target_id = Some("mobile-ios-work".into());
    assert_eq!(non_mobile_route(&current, &thread, None, None), None);
    thread.target_id = Some("mac".into());
    assert_eq!(non_mobile_route(&current, &thread, None, None), Some("mac"));
    for (key, value) in [
        ("initiating_principal_id", json!("bob")),
        ("session_id", json!("peer")),
        ("agent_id", json!("another")),
        ("context_id", json!("other")),
        ("generation", json!(2)),
        ("root_turn_id", json!("old")),
        ("control_state", json!("paused")),
        ("lifecycle", json!("completed")),
    ] {
        let mut changed = serde_json::to_value(&thread).unwrap();
        changed[key] = value;
        let peer = serde_json::from_value(changed).unwrap();
        assert_eq!(non_mobile_route(&current, &peer, None, None), None, "{key}");
    }
}

#[test]
fn target_lookup_scope_is_not_inherited_from_a_peer_or_stale_generation() {
    let current = active_test_thread();
    let mut event = Event::new(
        "lookup".into(), "System-Tool".into(), TYPE_TOOL_OUTPUT.into(), "chat/tool_output".into(),
        serde_json::from_value(json!({
            "tool_name":"list_targets", "thread_id":"thread", "context_id":"ctx", "session_id":"session",
            "thread_generation":3, "root_turn_id":"root", "principal_id":"alice"
        })).unwrap(),
    );
    let owner = Some((&current, "thread"));
    assert!(requested_target_directory(&event, owner));
    assert!(!requested_target_directory(
        &event,
        Some((&current, "peer"))
    ));
    for (field, value) in [
        ("root_turn_id", json!("other")),
        ("session_id", json!("peer")),
        ("thread_generation", json!(2)),
        ("context_id", json!("other")),
        ("tool_name", json!("exec")),
    ] {
        let mut changed = event.clone();
        changed.payload.insert(field.into(), value);
        assert!(!requested_target_directory(&changed, owner), "{field}");
    }
    event.event_type = TYPE_USER_MESSAGE.to_owned();
    assert!(!requested_target_directory(&event, owner));
}

#[test]
fn retained_read_requires_the_physical_owner_and_current_generation() {
    use serde_json::json;
    let current = active_test_thread();
    let output = Event::new(
        "receipt".into(),
        "tool".into(),
        TYPE_TOOL_OUTPUT.into(),
        "chat/tool_output".into(),
        serde_json::from_value(json!({
            "tool_name":"read","tool_status":"success","context_id":"ctx","session_id":"session",
            "root_turn_id":"root","thread_id":"thread","thread_generation":3,"principal_id":"alice",
            "model_attachments":[{"media_type":"image/png","sha256":"a".repeat(64)}]
        }))
        .unwrap(),
    );
    let eligible = |e: &Event| owned_image_read(e, &current, "thread").is_some();
    assert!(eligible(&output));
    assert!(owned_image_step(&output, &current, "thread"));
    for items in [
        json!([]),
        json!([{"media_type":"image/png"}]),
        json!([{"media_type":"image/png","sha256":"b".repeat(64)},
               {"media_type":"application/pdf","sha256":"c".repeat(64)}]),
    ] {
        let mut changed = output.clone();
        changed.payload.insert("model_attachments".into(), items);
        assert!(!owned_image_step(&changed, &current, "thread"));
    }
    for (field, other) in [
        ("tool_name", json!("computer_use")),
        ("tool_status", json!("failed")),
        ("context_id", json!("foreign")),
        ("root_turn_id", json!("unrelated")),
        ("thread_generation", json!(2)),
        ("thread_id", json!("peer")),
        ("session_id", json!("other")),
        ("principal_id", json!("bob")),
    ] {
        let mut changed = output.clone();
        changed.payload.insert(field.to_owned(), other);
        assert!(!eligible(&changed), "{field}");
        assert!(!owned_image_step(&changed, &current, "thread"), "{field}");
        changed.payload.remove(field);
        assert!(!eligible(&changed), "missing {field}");
    }
}

fn active_input(f: &ActivationFocus, row: &ContextObservation) -> bool {
    f.root_event_id == row.id
        || f.trigger_event_id == row.id
        || f.signal_batch.iter().any(|s| s.event_id == row.id)
}

fn eligible_history(row: &ContextObservation, focus: &ActivationFocus, through: u64) -> bool {
    row.sequence <= through
        && row.budgeted_user_text()
        && row.retrievable
        && !row.protected
        && !active_input(focus, row)
}

fn page_user_text(row: &mut ContextObservation) {
    row.truncated = true;
    row.representation = "preview".into();
    row.preview.clear();
    row.visible_chars = 0;
}

/// A small, non-authoritative hint carried alongside the previous request's
/// usage calibration. No text or unbounded list of Event ids is persisted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(in crate::orchestrator) struct UserTextPage {
    through: u64,
    proof: [u8; 16],
    // Unlike shared-page visibility, this never crosses a task boundary.
    // Legacy hints remain valid under pressure, but cannot pin a cool page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task: Option<[u8; 16]>,
}

impl ContextView {
    fn page_proof(&self, through: u64, capture: bool) -> Option<UserTextPage> {
        let focus = self.activation.as_ref()?;
        let mut h = Sha256::new();
        // Revalidate the entire eligible prefix on the CURRENT authorized view.
        // Local history is bound to one root. A prefix consisting entirely
        // of shared historical rows may continue across user turns of the
        // very same authenticated reader. We only project already authorized
        // rows. The hint can never select a new Session or restore a source.
        let mut shared_only = focus.root_kind == "chat/user_message"
            && focus.objective_id.is_none()
            && focus.objective_evaluation_id.is_none()
            && focus.session_id == self.active_session_id
            && !self.active_session_id.is_empty()
            && self
                .active_principal_id
                .as_deref()
                .is_some_and(|p| !p.is_empty())
            && self.active_principal_id == focus.principal_id;
        h.update(
            serde_json::to_vec(&(
                &self.context_id,
                &self.active_session_id,
                &self.active_principal_id,
                &focus.session_id,
                &focus.principal_id,
                self.pressure.hard_limit,
                self.pressure.soft_limit,
                self.pressure.maintenance_reserve,
            ))
            .ok()?,
        );
        let mut last = 0;
        for row in self
            .observations
            .iter()
            .filter(|r| eligible_history(r, focus, through))
        {
            if capture && !row.truncated {
                continue;
            }
            shared_only &= row.session_id.as_ref().is_some_and(|id| {
                !id.is_empty()
                    && id != &self.active_session_id
                    && self.session_working_set.full_session_ids.contains(id)
            });
            h.update(serde_json::to_vec(&(&row.session_id, &row.principal_id)).ok()?);
            last = last.max(row.sequence);
            h.update(row.sequence.to_be_bytes());
            h.update((row.id.len() as u64).to_be_bytes());
            h.update(row.id.as_bytes());
        }
        h.update([u8::from(shared_only)]);
        if last == 0 {
            return None;
        }
        let shared_proof = shared_only.then(|| h.clone().finalize());
        h.update(
            serde_json::to_vec(&(&focus.thread_id, &focus.root_turn_id, &focus.root_event_id))
                .ok()?,
        );
        let task = h.finalize();
        let proof = shared_proof.as_ref().unwrap_or(&task);
        Some(UserTextPage {
            through: last,
            proof: proof[..16].try_into().expect("SHA-256 prefix"),
            task: Some(task[..16].try_into().expect("SHA-256 prefix")),
        })
    }

    pub(in crate::orchestrator) fn user_text_page(&self) -> Option<UserTextPage> {
        if !self
            .observations
            .iter()
            .any(|row| row.truncated && row.budgeted_user_text())
        {
            return None;
        }
        self.page_proof(u64::MAX, true)
    }

    /// A lower calibrated estimate must not rewrite the previous Delta prefix.
    /// Below the warning band only the original task can keep its page. Under
    /// pressure a shared page may still cross turns for the same reader.
    /// The caller remeasures and applies the hard budget after this fit.
    pub(in crate::orchestrator) fn retain_user_text_page(&mut self, page: UserTextPage) -> bool {
        let Some(current) = self.page_proof(page.through, false) else {
            return false;
        };
        if current.through != page.through
            || current.proof != page.proof
            || (self.pressure.estimated_tokens < self.pressure.soft_limit
                && current.task != page.task)
        {
            return false;
        }
        let Some(focus) = self.activation.as_ref() else {
            return false;
        };
        let mut changed = false;
        for row in &mut self.observations {
            if !row.truncated && eligible_history(row, focus, page.through) {
                page_user_text(row);
                changed = true;
            }
        }
        changed
    }
}

/// Prefer the active input over older evidence. A reference is only useful
/// if it actually saves space. Do not change the Event, its structured
/// content, ordering, or the recovery rules for protected observations.
fn fit_user_text(
    rows: &mut [ContextObservation],
    focus: Option<&ActivationFocus>,
    mut tokens: usize,
    critical_at: usize,
    soft_limit: usize,
) -> usize {
    if tokens < critical_at {
        return tokens;
    }
    let mut candidates = Vec::new();
    for (index, row) in rows.iter_mut().enumerate() {
        if !row.budgeted_user_text() || row.truncated || !row.retrievable || row.protected {
            continue;
        }
        let full = estimate_text_tokens(&render_inbox_observation(row).to_string());
        row.truncated = true;
        let mut reference = estimate_text_tokens(&render_inbox_observation(row).to_string());
        row.truncated = false;
        // A paged root reintroduces its preview at the evaluation entry.
        if let Some(root) = focus.filter(|f| f.root_event_id == row.id) {
            reference = reference.saturating_add(estimate_text_tokens(&root.root_preview));
        }
        if full > reference {
            let current = focus.is_some_and(|f| active_input(f, row));
            candidates.push((current, row.sequence, index, full - reference));
        }
    }
    // The old largest-first fit would replace yesterday's references whenever
    // a larger input arrived. Order historical rows by immutable sequence. Only
    // touch an active input when history alone cannot satisfy the hard budget.
    candidates.sort_unstable_by_key(|&(current, sequence, i, saved)| {
        (
            current,
            if current { usize::MAX - saved } else { 0 },
            sequence,
            i,
        )
    });
    // Page the recoverable history at the existing warning-to-critical
    // distance. A closed page keeps its boundary when the next input arrives.
    // Do not round into the last (open) page, an oversized row or active
    // evidence. With no warning band the fit is exact.
    let page_budget = critical_at.saturating_sub(soft_limit);
    let mut start = 0;
    while tokens >= critical_at && start < candidates.len() {
        let (current, _, _, mut size) = candidates[start];
        let mut end = start + 1;
        if !current && size < page_budget {
            while let Some(&(false, _, _, next)) = candidates.get(end) {
                if next > page_budget - size {
                    break;
                }
                size += next;
                end += 1;
            }
        }
        let closed = size == page_budget || matches!(candidates.get(end), Some((false, ..)));
        for &(_, _, index, saved) in &candidates[start..end] {
            let row = &mut rows[index];
            page_user_text(row);
            tokens = tokens.saturating_sub(saved);
            if !closed && tokens < critical_at {
                break;
            }
        }
        start = end;
    }
    tokens
}

impl ContextView {
    /// Apply the final directory after token-budget demotions. Metadata-only
    /// sessions keep their directory pointers, never previews or task payloads.
    /// This also covers stores without SQL snapshots and live background jobs.
    fn scope_session_work(&mut self) {
        let full: HashSet<&str> = self
            .session_working_set
            .full_session_ids
            .iter()
            .map(String::as_str)
            .chain([self.active_session_id.as_str()])
            .collect();
        let visible = |id: &str| full.contains(id);
        self.active_activations.retain(|a| visible(&a.session_id));
        self.concurrent_activations
            .retain(|a| visible(&a.session_id));
        self.background_tasks.retain(|job| visible(&job.session_id));
        self.objectives
            .retain(|o| visible(&o.coordinator_session_id));
        self.work_assignments.retain(|w| visible(&w.session_id));
        self.threads.retain(|t| visible(&t.session_id));
        let threads = self
            .threads
            .iter()
            .map(|t| t.id.as_str())
            .collect::<HashSet<_>>();
        self.schedules
            .retain(|s| threads.contains(s.thread_id.as_str()));
        self.thread_signals
            .retain(|s| threads.contains(s.thread_id.as_str()));
        self.thread_phases
            .retain(|id, _| threads.contains(id.as_str()));

        // Membership is session-bound at group creation. Some older members
        // legitimately fall outside the bounded terminal thread page.
        self.thread_groups.retain(|g| visible(&g.session_id));
        let groups = self
            .thread_groups
            .iter()
            .map(|g| g.id.as_str())
            .collect::<HashSet<_>>();
        self.thread_group_members
            .retain(|m| groups.contains(m.group_id.as_str()));
        let members = self
            .thread_group_members
            .iter()
            .map(|m| m.thread_id.as_str())
            .collect::<HashSet<_>>();
        self.thread_outcomes
            .retain(|o| visible(&o.session_id) && members.contains(o.thread_id.as_str()));
    }
}

impl ContextEngine {
    // An observation can leave Inbox while active frames still cite it.
    // Resolve only the exact IDs already visible in the Mind. Never fetch
    // bodies, guess sequence numbers, or hide unresolved / frame references.
    async fn mind_source_names(
        &self,
        context_id: &str,
        state: &MindState,
        through: u64,
        visibility: Option<&str>,
    ) -> Result<HashMap<String, String>, DynError> {
        let cell = self
            .resident_context_state_entry(context_id)
            .filter(|entry| visibility.is_none() && entry.state.version == state.version)
            .map(|entry| entry.source_sequences)
            .unwrap_or_default();
        let refs = cell
            .get_or_try_init(|| async {
                let frames = state
                    .frames
                    .iter()
                    .map(|f| f.id.as_str())
                    .collect::<HashSet<_>>();
                let mut ids = state
                    .frames
                    .iter()
                    .filter(|f| !state.retired.contains(&f.id))
                    .flat_map(|f| f.sources.iter().map(String::as_str))
                    .filter(|id| {
                        (8..=512).contains(&id.len())
                            && !id.starts_with(EVENT_REFERENCE_PREFIX)
                            && !frames.contains(id)
                    })
                    .collect::<HashSet<_>>()
                    .into_iter()
                    .collect::<Vec<_>>();
                ids.sort_unstable();
                let mut found = HashMap::new();
                for page in ids.chunks(256) {
                    let batch = page.iter().map(|s| s.to_string()).collect::<Vec<_>>();
                    let rows = self
                        .store
                        .mind_source_sequences(
                            context_id,
                            &batch,
                            through,
                            visibility.map(str::to_owned),
                        )
                        .await?;
                    for (id, seq) in rows {
                        if seq <= through && page.binary_search(&id.as_str()).is_ok() {
                            found.insert(id, seq);
                        }
                    }
                }
                Ok::<_, DynError>(found)
            })
            .await?;
        Ok(refs
            .iter()
            .filter(|(_, seq)| **seq <= through)
            .map(|(id, seq)| (id.clone(), format!("{EVENT_REFERENCE_PREFIX}{seq}")))
            .collect())
    }

    pub async fn build_view(&self, session_id: &str) -> Result<ContextView, DynError> {
        let context_id = self.context_id_for_session(session_id).await?;
        self.build_context_encoding(&context_id, session_id, &HashSet::new())
            .await
    }

    /// Compile the current Context while omitting observations that are being
    /// delivered through the standard turn-local `role=tool` channel.
    ///
    /// The observations remain persisted as Events and active in Mind
    /// lifecycle state. A later independent Context snapshot will include them
    /// unless the Agent explicitly retires them.
    pub async fn build_view_excluding(
        &self,
        session_id: &str,
        excluded_observation_ids: &HashSet<String>,
    ) -> Result<ContextView, DynError> {
        let context_id = self.context_id_for_session(session_id).await?;
        self.build_context_encoding(&context_id, session_id, excluded_observation_ids)
            .await
    }

    pub async fn build_context_encoding(
        &self,
        context_id: &str,
        active_session_id: &str,
        excluded_observation_ids: &HashSet<String>,
    ) -> Result<ContextView, DynError> {
        self.build_context_encoding_for_session(
            context_id,
            active_session_id,
            excluded_observation_ids,
            ContextEncodingBuildOptions {
                activation_record: None,
                evaluation_model_alias: None,
                objective_evaluation_binding: None,
                include_encoding: true,
                input_context: None,
            },
        )
        .await
    }

    /// Build the structured Context projection used by operator surfaces
    /// without rendering a second, potentially multi-megabyte S-expression.
    /// The model-facing encoding remains available through
    /// [`Self::build_context_encoding`] and is loaded explicitly by diagnostic
    /// clients when needed.
    pub async fn build_context_projection(
        &self,
        context_id: &str,
        active_session_id: &str,
        excluded_observation_ids: &HashSet<String>,
    ) -> Result<ContextView, DynError> {
        self.build_context_encoding_for_session(
            context_id,
            active_session_id,
            excluded_observation_ids,
            ContextEncodingBuildOptions {
                activation_record: None,
                evaluation_model_alias: None,
                objective_evaluation_binding: None,
                include_encoding: false,
                input_context: None,
            },
        )
        .await
    }

    pub async fn build_context_encoding_for_activation(
        &self,
        context_id: &str,
        activation: &ThreadActivationRecord,
        excluded_observation_ids: &HashSet<String>,
    ) -> Result<ContextView, DynError> {
        self.build_context_encoding_for_activation_with_model(
            context_id,
            activation,
            excluded_observation_ids,
            activation.model_alias.as_deref(),
        )
        .await
    }

    pub async fn build_context_encoding_for_activation_with_model(
        &self,
        context_id: &str,
        activation: &ThreadActivationRecord,
        excluded_observation_ids: &HashSet<String>,
        model_alias: Option<&str>,
    ) -> Result<ContextView, DynError> {
        self.build_context_encoding_for_session(
            context_id,
            &activation.session_id,
            excluded_observation_ids,
            ContextEncodingBuildOptions {
                activation_record: Some(activation),
                evaluation_model_alias: model_alias,
                objective_evaluation_binding: None,
                include_encoding: true,
                input_context: None,
            },
        )
        .await
    }

    /// Build the model projection for an Activation whose Objective binding
    /// was claimed from a routed Event rather than embedded in that immutable
    /// Event. The durable Objective lease is authoritative; callers must pass
    /// the exact binding held by the process-local evaluation registry.
    pub async fn build_context_encoding_for_objective_activation_with_model(
        &self,
        context_id: &str,
        activation: &ThreadActivationRecord,
        excluded_observation_ids: &HashSet<String>,
        model_alias: Option<&str>,
        objective_id: &str,
        objective_evaluation_id: &str,
    ) -> Result<ContextView, DynError> {
        self.build_context_encoding_for_session(
            context_id,
            &activation.session_id,
            excluded_observation_ids,
            ContextEncodingBuildOptions {
                activation_record: Some(activation),
                evaluation_model_alias: model_alias,
                objective_evaluation_binding: Some((objective_id, objective_evaluation_id)),
                include_encoding: true,
                input_context: None,
            },
        )
        .await
    }

    pub(crate) async fn build_context_encoding_for_selected_input(
        &self,
        context_id: &str,
        activation: &ThreadActivationRecord,
        excluded_observation_ids: &HashSet<String>,
        model_alias: Option<&str>,
        scope: &SelectedInputContext,
    ) -> Result<ContextView, DynError> {
        self.build_context_encoding_for_session(
            context_id,
            &activation.session_id,
            excluded_observation_ids,
            ContextEncodingBuildOptions {
                activation_record: Some(activation),
                evaluation_model_alias: model_alias,
                objective_evaluation_binding: None,
                include_encoding: true,
                input_context: Some(scope),
            },
        )
        .await
    }

    pub(in crate::orchestrator::context) async fn build_context_encoding_for_session(
        &self,
        context_id: &str,
        active_session_id: &str,
        excluded_observation_ids: &HashSet<String>,
        options: ContextEncodingBuildOptions<'_>,
    ) -> Result<ContextView, DynError> {
        let activation_record = options.activation_record;
        if let Some(activation) = activation_record {
            if activation.context_id != context_id || activation.session_id != active_session_id {
                return Err(
                    "Activation does not belong to the requested Context and Session".into(),
                );
            }
            self.observability.record_turn_stage_since_boundary(
                &activation.root_turn_id,
                Some(context_id),
                Some(active_session_id),
                "scheduler.activation_running",
                "scheduler.await_context_build",
                "ok",
                Some("from=scheduler.activation_running,to=context.build"),
            );
        }
        let started = Instant::now();
        // Context construction intentionally carries several independently
        // versioned snapshots. Keep that large future behind this API boundary
        // so Runtime scheduling futures do not embed its full state machine on
        // every call path.
        let build = || {
            Box::pin(self.build_context_encoding_for_session_inner(
                context_id,
                active_session_id,
                excluded_observation_ids,
                options,
            ))
        };
        #[cfg(feature = "remote-store")]
        let result = if let Some(remote) = self.store.as_remote_store() {
            match remote.with_read_scope(build()).await {
                Ok(res) => res,
                Err(err) if err.is::<crate::memory::remote::ReadScopeAdvanced>() => {
                    // Rebuild once with independent fenced reads rather than
                    // fail an Activation because another Session committed
                    // unrelated work. The only write in this builder is a
                    // version-fenced frame retirement, recomputed from current
                    // state; never replay a submitted user/tool operation.
                    build().await
                }
                Err(err) => Err(err),
            }
        } else {
            build().await
        };
        #[cfg(not(feature = "remote-store"))]
        let result = build().await;
        let outcome = if result.is_ok() { "ok" } else { "error" };
        let duration = started.elapsed();
        self.observability
            .record_operation("context", "build", duration, outcome);
        if let Some(activation) = activation_record {
            self.observability.record_turn_stage(
                &activation.root_turn_id,
                Some(context_id),
                Some(active_session_id),
                "context.build",
                duration,
                outcome,
                result.as_ref().err().map(|_| "context_build_failed"),
            );
            if result.is_ok() {
                self.observability
                    .mark_turn_boundary(&activation.root_turn_id, "context.build.completed");
            }
        }
        result
    }

    pub(in crate::orchestrator::context) async fn build_context_encoding_for_session_inner(
        &self,
        context_id: &str,
        active_session_id: &str,
        excluded_observation_ids: &HashSet<String>,
        options: ContextEncodingBuildOptions<'_>,
    ) -> Result<ContextView, DynError> {
        let ContextEncodingBuildOptions {
            activation_record,
            evaluation_model_alias,
            objective_evaluation_binding,
            include_encoding,
            input_context,
        } = options;
        let include_working_set = input_context.is_none();
        let mut phase_started = Instant::now();
        let evaluation_started_at = Utc::now();
        let active_window_seconds =
            i64::try_from(self.config.session_working_set.active_window.as_secs())
                .unwrap_or(i64::MAX);
        let mut resident_mind_entry = self.resident_context_state_entry(context_id);
        // Coalesce only the first full-state load for a Context. Without this
        // short critical section, a burst arriving immediately after process
        // startup can make every Activation observe an empty resident cache
        // and independently fetch/rebuild the complete ContextDB AST. Once
        // one reader publishes the validated state, followers still take
        // their own session-specific directory snapshots, but those snapshots
        // carry a revision fence and omit the large Mind payload.
        //
        // Reuse the Context mutation mutex so a local writer cannot race this
        // initial publication. The guard is deliberately released before
        // retirement finalization and the rest of Context construction; normal
        // parallel model evaluation remains concurrent.
        let cold_state_guard = if include_working_set && resident_mind_entry.is_none() {
            Some(self.lock_context(context_id).await)
        } else {
            None
        };
        if cold_state_guard.is_some() {
            resident_mind_entry = self.resident_context_state_entry(context_id);
        }
        let directory_request = ContextRuntimeDirectoryRequest {
            context_id: context_id.to_string(),
            active_session_id: active_session_id.to_string(),
            active_after: evaluation_started_at - chrono::Duration::seconds(active_window_seconds),
            max_full_sessions: self.config.session_working_set.max_sessions,
            // Running work outside the conversational window remains visible
            // as compact control metadata, but that exception must itself be
            // bounded rather than reintroducing an unbounded Session registry.
            max_metadata_sessions: self.config.session_working_set.max_sessions,
            known_context_state_revision: resident_mind_entry
                .as_ref()
                .map(|entry| entry.state.version),
            // Principal/tenant visibility is an explicit Store predicate. The
            // current product policy shares all Sessions mounted to the
            // Context; a future caller can supply Runtime-verified Principals
            // without changing the query contract or filtering in memory.
            session_filter: ContextRuntimeSessionFilter::default(),
        }
        .normalized();
        let model_alias = evaluation_model_alias
            .or_else(|| activation_record.and_then(|activation| activation.model_alias.as_deref()));
        let mut directory_snapshot = match (&self.runtime_snapshot_store, include_working_set) {
            (Some(store), true) => {
                let command_started = Instant::now();
                let result = store
                    .read_context_runtime_directory_snapshot(&directory_request)
                    .await;
                self.observability.record_storage_command(
                    store.storage_backend_name(),
                    "read_runtime_directory_snapshot",
                    command_started.elapsed(),
                    if result.is_ok() { "ok" } else { "error" },
                );
                Some(result?.ok_or_else(|| format!("Context '{context_id}' does not exist"))?)
            }
            _ => None,
        };
        let mut directory_mind_state = match &directory_snapshot {
            Some(snapshot) => self.resolve_directory_context_state(
                context_id,
                snapshot,
                resident_mind_entry.as_ref(),
            )?,
            None if !include_working_set => resident_mind_entry.take().map(|entry| entry.state),
            None => None,
        };
        if include_working_set {
            resident_mind_entry = self
                .resident_context_state_entry(context_id)
                .or(resident_mind_entry);
        }
        drop(cold_state_guard);
        let initial_retirement_state = directory_snapshot
            .as_ref()
            .zip(directory_mind_state.as_ref())
            .map(|(snapshot, state)| (snapshot.cognitive_clock.clone(), Arc::clone(state)));
        let finalized_retirements = self
            .finalize_due_frame_retirements(context_id, active_session_id, initial_retirement_state)
            .await?;
        if finalized_retirements && include_working_set {
            if let Some(store) = &self.runtime_snapshot_store {
                let command_started = Instant::now();
                let result = store
                    .read_context_runtime_directory_snapshot(&directory_request)
                    .await;
                self.observability.record_storage_command(
                    store.storage_backend_name(),
                    "read_runtime_directory_snapshot",
                    command_started.elapsed(),
                    if result.is_ok() { "ok" } else { "error" },
                );
                directory_snapshot =
                    Some(result?.ok_or_else(|| format!("Context '{context_id}' does not exist"))?);
                // A retirement commit may have advanced the local cache. The
                // request still carries the older revision, so a changed Store
                // head returns its full payload; an unchanged head can safely
                // reuse either resident copy.
                resident_mind_entry = self
                    .resident_context_state_entry(context_id)
                    .or(resident_mind_entry);
                directory_mind_state = directory_snapshot
                    .as_ref()
                    .map(|snapshot| {
                        self.resolve_directory_context_state(
                            context_id,
                            snapshot,
                            resident_mind_entry.as_ref(),
                        )
                    })
                    .transpose()?
                    .flatten();
            }
        }
        let (budget_config, token_budget_policy) = if let Some(snapshot) = &directory_snapshot {
            let budget = self.resolve_context_token_budget(
                context_id,
                model_alias,
                snapshot.context.requested_hard_token_limit,
                snapshot.context.token_budget_revision,
            );
            let mut config = self.config.clone();
            config.context_hard_token_limit = budget.effective_hard_token_limit;
            config.context_soft_token_limit = budget.soft_token_limit;
            config.context_maintenance_reserve_tokens = budget.maintenance_reserve_tokens;
            (config, budget)
        } else {
            self.effective_budget_config(context_id, model_alias)
                .await?
        };
        let cognitive_clock = match (&directory_snapshot, &self.cognitive_clock_store) {
            (Some(snapshot), _) => snapshot.cognitive_clock.clone(),
            (None, Some(store)) => store.get_context_cognitive_clock(context_id).await?,
            (None, None) => ContextCognitiveClock {
                context_id: context_id.to_string(),
                tick: 0,
                last_signal_batch_id: None,
                revision: 0,
            },
        };
        let legacy_events = if self.session_store.is_none() && input_context.is_none() {
            Some(self.context_events(context_id).await?)
        } else {
            None
        };
        let registry_sessions = match (&directory_snapshot, &self.session_store) {
            (Some(snapshot), _) => snapshot.sessions.clone(),
            (None, Some(store)) if !include_working_set => {
                let current = store
                    .get_session(active_session_id)
                    .await?
                    .filter(|session| session.context_id == context_id)
                    .ok_or("Selected input Session is missing from its Context")?;
                vec![current]
            }
            (None, Some(store)) => store.list_context_sessions(context_id, true).await?,
            (None, None) => {
                self.context_sessions(context_id, legacy_events.as_deref().unwrap_or_default())
                    .await?
            }
        };
        let objectives = match (&directory_snapshot, &self.objective_store) {
            (Some(snapshot), _) => snapshot.objectives.clone(),
            _ if !include_working_set => Vec::new(),
            (None, Some(store)) => store.list_context_objectives(context_id, false).await?,
            (None, None) => Vec::new(),
        };
        let work_assignments = match (&directory_snapshot, &self.work_assignment_store) {
            (Some(snapshot), _) => snapshot.work_assignments.clone(),
            _ if !include_working_set => Vec::new(),
            (None, Some(store)) => {
                store
                    .list_context_work_assignments(context_id, None, false, 32)
                    .await?
            }
            (None, None) => Vec::new(),
        };
        let capability_bindings = match (&directory_snapshot, &self.capability_binding_store) {
            (Some(snapshot), _) => snapshot.capability_bindings.clone(),
            _ if !include_working_set => Vec::new(),
            (None, Some(store)) => store.list_context_capability_bindings(context_id).await?,
            (None, None) => Vec::new(),
        };
        let active_activations = match (&directory_snapshot, &self.session_store) {
            (Some(snapshot), _) => snapshot.active_activations.clone(),
            _ if !include_working_set => activation_record.cloned().into_iter().collect(),
            (None, Some(store)) => {
                store
                    .list_context_thread_activations(context_id, false)
                    .await?
            }
            (None, None) => Vec::new(),
        };
        self.record_context_build_phase(
            activation_record,
            context_id,
            active_session_id,
            "context.directory_load",
            "directory_load",
            phase_started.elapsed(),
        );
        phase_started = Instant::now();
        let current_session_ids = [active_session_id.to_string()];
        let (mut sessions, mut session_working_set) = select_session_working_set(
            &registry_sessions,
            &current_session_ids,
            evaluation_started_at,
            &self.config.session_working_set,
            &objectives,
            &active_activations,
        );
        if let Some(snapshot) = &directory_snapshot {
            session_working_set.excluded.archived = snapshot.session_exclusions.archived;
            session_working_set.excluded.retired = snapshot.session_exclusions.retired;
            session_working_set.excluded.isolated = snapshot.session_exclusions.isolated;
            session_working_set.excluded.outside_window =
                snapshot.session_exclusions.outside_window;
            session_working_set.excluded.over_count = snapshot
                .session_exclusions
                .over_count
                .saturating_add(snapshot.session_exclusions.metadata_over_count);
        }
        let principal_bindings = match (&directory_snapshot, &self.session_store) {
            (Some(snapshot), _) => snapshot.principal_bindings.clone(),
            _ if !include_working_set => Vec::new(),
            (None, Some(store)) => store.list_context_principal_bindings(context_id).await?,
            (None, None) => Vec::new(),
        };
        let mut principals_by_session = HashMap::<String, Vec<String>>::new();
        for binding in principal_bindings {
            principals_by_session
                .entry(binding.session_id)
                .or_default()
                .push(binding.principal_id);
        }
        for principal_ids in principals_by_session.values_mut() {
            principal_ids.sort();
            principal_ids.dedup();
        }
        for projected in &mut sessions {
            projected.principal_ids = principals_by_session
                .get(&projected.session.id)
                .cloned()
                .unwrap_or_default();
        }
        let full_session_ids = sessions
            .iter()
            .filter(|entry| entry.projection == SessionProjection::Full)
            .map(|entry| entry.session.id.clone())
            .collect::<Vec<_>>();
        self.record_context_build_phase(
            activation_record,
            context_id,
            active_session_id,
            "context.session_working_set",
            "session_working_set",
            phase_started.elapsed(),
        );
        phase_started = Instant::now();
        let (mut state, mut events, event_sequence_upper_bound, event_visibility_snapshot) =
            match legacy_events {
                Some(events) => {
                    let state = self.load_current_mind(context_id, Some(&events)).await?;
                    let event_sequence_upper_bound = events
                        .iter()
                        .filter_map(|event| event.sequence)
                        .max()
                        .unwrap_or(0);
                    (state, events, event_sequence_upper_bound, None)
                }
                None => {
                    if let (Some(projection_store), Some(_)) =
                        (&self.session_projection_store, &self.context_store)
                    {
                        let (history_sessions, include_context_wide) = if input_context.is_some() {
                            (&[][..], false)
                        } else {
                            (full_session_ids.as_slice(), true)
                        };
                        let mut snapshot = projection_store
                            .read_context_encoding_state_snapshot(
                                context_id,
                                history_sessions,
                                include_context_wide,
                                directory_mind_state.as_ref().map(|state| state.version),
                            )
                            .await?;
                        if snapshot.context_state.is_none() && snapshot.context_state_head.is_none()
                        {
                            // Lazily migrate legacy persisted Events, then take a fresh
                            // atomic snapshot. The steady-state path performs only
                            // the single snapshot read above.
                            directory_mind_state =
                                Some(self.load_current_mind_arc(context_id, None).await?);
                            snapshot = projection_store
                                .read_context_encoding_state_snapshot(
                                    context_id,
                                    history_sessions,
                                    include_context_wide,
                                    directory_mind_state.as_ref().map(|state| state.version),
                                )
                                .await?;
                        }
                        let event_sequence_upper_bound = snapshot.event_sequence_upper_bound;
                        let event_visibility_snapshot = snapshot.event_visibility_snapshot.clone();
                        let state = match snapshot.context_state {
                            Some(record) => {
                                let entry = self.cache_validated_record(context_id, record)?;
                                Arc::unwrap_or_clone(entry.state)
                            }
                            None => {
                                let head = snapshot.context_state_head.ok_or_else(|| {
                                    format!(
                                        "consistent encoding snapshot for Context '{context_id}' is missing a Mind head"
                                    )
                                })?;
                                let resident =
                                    directory_mind_state.as_ref().ok_or_else(|| {
                                        format!(
                                            "Context Encoding omitted Mind payload for Context '{context_id}' without a resident revision"
                                        )
                                    })?;
                                if head.context_id != context_id
                                    || head.revision != resident.version
                                {
                                    return Err(format!(
                                        "Context Encoding Mind fence mismatch for Context '{context_id}': resident revision {}, snapshot head {}@{}",
                                        resident.version, head.context_id, head.revision
                                    )
                                    .into());
                                }
                                (**resident).clone()
                            }
                        };
                        (
                            state,
                            snapshot.events,
                            event_sequence_upper_bound,
                            event_visibility_snapshot,
                        )
                    } else {
                        // Lightweight/legacy configurations must provide both
                        // materialized projections before they can use the atomic
                        // snapshot path. Otherwise Mind still comes from Event replay
                        // replay while active observations come from the optional
                        // Session Projection compatibility path.
                        let state = self.load_current_mind(context_id, None).await?;
                        let events = if input_context.is_some() {
                            Vec::new()
                        } else {
                            self.context_encoding_events(context_id, &full_session_ids)
                                .await?
                        };
                        // Lightweight compatibility stores do not expose the
                        // atomic Projection snapshot contract. Fence Recall at a
                        // later Context-wide Event read and never below an Event
                        // which was already included in this View.
                        let latest = self
                            .store
                            .query(QueryFilter {
                                context_id: Some(context_id.to_string()),
                                latest_k: Some(1),
                                ..Default::default()
                            })
                            .await?
                            .into_iter()
                            .filter_map(|event| event.sequence)
                            .max()
                            .unwrap_or(0);
                        let event_sequence_upper_bound = events
                            .iter()
                            .filter_map(|event| event.sequence)
                            .max()
                            .unwrap_or(0)
                            .max(latest);
                        (state, events, event_sequence_upper_bound, None)
                    }
                }
            };
        if let Some(scope) = input_context {
            scope.select_mind(&mut state)?;
            events.clone_from(&scope.events);
        }
        self.record_context_build_phase(
            activation_record,
            context_id,
            active_session_id,
            "context.projection_load",
            "projection_load",
            phase_started.elapsed(),
        );
        phase_started = Instant::now();
        let delivery_snapshot_ids = activation_record
            .filter(|activation| activation.trigger_kind == "chat/thread_completion_ready")
            .and_then(|activation| {
                events
                    .iter()
                    .find(|event| event.id == activation.trigger_event_id)
            })
            .and_then(|event| event.payload.get("completed_thread_ids"))
            .and_then(serde_json::Value::as_array)
            .map(|ids| {
                let mut ids = ids
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>();
                ids.sort();
                ids.dedup();
                ids
            })
            .unwrap_or_default();
        let mut references = ContextReferences::from_events(&events);
        let metadata = observation_metadata(&events, &state);
        let active_principal_id = match activation_record {
            Some(activation) => activation
                .initiating_principal_id
                .as_deref()
                .or_else(|| {
                    events
                        .iter()
                        .find(|event| event.id == activation.trigger_event_id)
                        .and_then(event_principal)
                })
                .or_else(|| {
                    events
                        .iter()
                        .find(|event| event.id == activation.root_turn_id)
                        .and_then(event_principal)
                })
                .map(ToOwned::to_owned),
            None => events
                .iter()
                .rev()
                .find(|event| {
                    crate::event::is_input_event(event)
                        && event_session(event) == Some(active_session_id)
                })
                .and_then(event_principal)
                .map(ToOwned::to_owned)
                .or_else(|| {
                    principals_by_session
                        .get(active_session_id)
                        .filter(|principals| principals.len() == 1)
                        .and_then(|principals| principals.first().cloned())
                }),
        };
        // Use the same scoped scheduler page even without a combined directory
        // snapshot. Filtering a Context-wide page afterwards can lose every
        // eligible result when a private sibling is busy.
        // Keep the three SQLx futures off the Context builder's stack. The
        // concrete query futures are deliberately large; embedding all of
        // them in `join!` made this already-large async state machine exceed
        // the default test-thread stack even though there was no recursion.
        let scheduler_read = Box::pin(async {
            // Recent terminal Threads can contain complete results from
            // unrelated inputs, even when the observation history is empty.
            let Some(store) = self.runtime_snapshot_store.as_deref().or_else(|| {
                self.session_store
                    .as_deref()
                    .map(|store| store as &dyn ContextRuntimeSnapshotStore)
            }) else {
                return Ok(None);
            };
            if !include_working_set {
                return Ok(None);
            }
            let command_started = Instant::now();
            let result = store
                .read_context_runtime_scheduler_snapshot(
                    context_id,
                    &full_session_ids,
                    &delivery_snapshot_ids,
                    20,
                    32,
                )
                .await;
            self.observability.record_storage_command(
                store.storage_backend_name(),
                "read_runtime_scheduler_snapshot",
                command_started.elapsed(),
                if result.is_ok() { "ok" } else { "error" },
            );
            result.map(Some)
        });
        let (
            runtime_scheduler_snapshot,
            mut runtime_causality_snapshot,
            mut execution_resources_snapshot,
        ) = if let Some(store) = &self.runtime_snapshot_store {
            let causality_read = Box::pin(async {
                let Some(current) = activation_record else {
                    return Ok(None);
                };
                let command_started = Instant::now();
                let result = store
                    .read_context_activation_causality_snapshot(
                        context_id,
                        &current.id,
                        &current.root_turn_id,
                        &current.trigger_event_id,
                        Some((
                            current.session_id.as_str(),
                            current.generation,
                            event_sequence_upper_bound.max(current.trigger_sequence),
                        )),
                    )
                    .await;
                self.observability.record_storage_command(
                    store.storage_backend_name(),
                    "read_activation_causality_snapshot",
                    command_started.elapsed(),
                    if result.is_ok() { "ok" } else { "error" },
                );
                result.map(Some)
            });
            let resources_read = Box::pin(async {
                if !include_working_set {
                    return Ok(None);
                }
                let command_started = Instant::now();
                let result = store
                    .read_context_execution_resources_snapshot(
                        context_id,
                        &full_session_ids,
                        active_principal_id.as_deref(),
                        16,
                        TARGET_GRANT_PAGE,
                    )
                    .await;
                self.observability.record_storage_command(
                    store.storage_backend_name(),
                    "read_execution_resources_snapshot",
                    command_started.elapsed(),
                    if result.is_ok() { "ok" } else { "error" },
                );
                result.map(Some)
            });
            let (scheduler, causality, resources) =
                tokio::join!(scheduler_read, causality_read, resources_read);
            (scheduler?, causality?, resources?)
        } else {
            (scheduler_read.await?, None, None)
        };
        let (
            mut threads,
            thread_groups,
            thread_group_members,
            thread_outcomes,
            schedules,
            thread_signals,
        ) = match runtime_scheduler_snapshot {
            Some(snapshot) => (
                snapshot.threads,
                snapshot.thread_groups,
                snapshot.thread_group_members,
                snapshot.thread_outcomes,
                snapshot.schedules,
                snapshot.thread_signals,
            ),
            None => Default::default(),
        };
        self.record_context_build_phase(
            activation_record,
            context_id,
            active_session_id,
            "context.scheduler_graph_load",
            "scheduler_graph_load",
            phase_started.elapsed(),
        );
        phase_started = Instant::now();
        // Activation causality is a durable route, not a best-effort Context
        // projection. In particular, scheduled Threads have a synthetic
        // `root_turn_id`, while their immutable task lives on the first
        // Activation's trigger Event. Resolve the current trigger and original
        // task by exact IDs so retire/projection boundaries cannot erase the
        // work that a continuation is responsible for.
        let (
            activation_signals,
            activation_thread,
            activation_root_event,
            activation_trigger_event,
            activation_root_sequence,
            snapshot_turn_selections,
        ) = if let Some(current) = activation_record {
            if let Some(snapshot) = runtime_causality_snapshot.take() {
                (
                    snapshot.activation_signals,
                    snapshot.thread,
                    snapshot.root_event,
                    snapshot.trigger_event,
                    snapshot.root_sequence,
                    snapshot.turn_selections,
                )
            } else {
                let activation_signals = match &self.session_store {
                    Some(store) => store.list_activation_signals(&current.id).await?,
                    None => Vec::new(),
                };
                let mut activation_thread = threads
                    .iter()
                    .find(|thread| thread.root_turn_id == current.root_turn_id)
                    .cloned();
                if activation_thread.is_none() {
                    if let Some(store) = &self.session_store {
                        activation_thread = store.get_thread_by_root(&current.root_turn_id).await?;
                    }
                }

                let mut activation_trigger_event = events
                    .iter()
                    .find(|event| event.id == current.trigger_event_id)
                    .cloned();
                if activation_trigger_event.is_none() {
                    activation_trigger_event = self
                        .find_event(context_id, &current.trigger_event_id)
                        .await?;
                }

                let mut activation_root_event = events
                    .iter()
                    .find(|event| event.id == current.root_turn_id)
                    .cloned();
                if activation_root_event.is_none() {
                    activation_root_event =
                        self.find_event(context_id, &current.root_turn_id).await?;
                }
                let mut activation_root_sequence = activation_root_event
                    .as_ref()
                    .and_then(|event| event.sequence);
                if activation_root_event.is_none() || activation_root_sequence.is_none() {
                    if let Some(store) = &self.session_store {
                        if let Some(first) = store
                            .get_first_thread_activation_by_root(context_id, &current.root_turn_id)
                            .await?
                        {
                            activation_root_sequence.get_or_insert(first.trigger_sequence);
                            if activation_root_event.is_none() {
                                activation_root_event =
                                    if first.trigger_event_id == current.trigger_event_id {
                                        activation_trigger_event.clone()
                                    } else {
                                        events
                                            .iter()
                                            .find(|event| event.id == first.trigger_event_id)
                                            .cloned()
                                            .or(self
                                                .find_event(context_id, &first.trigger_event_id)
                                                .await?)
                                    };
                            }
                        }
                    }
                }
                (
                    activation_signals,
                    activation_thread,
                    activation_root_event,
                    activation_trigger_event,
                    activation_root_sequence,
                    None,
                )
            }
        } else {
            (Vec::new(), None, None, None, None, None)
        };
        if !include_working_set {
            threads.extend(activation_thread.iter().cloned());
        }
        let mut activation = activation_record.map(|current| {
            let mut focus = activation_focus(
                current,
                &activation_signals,
                &events,
                activation_thread.as_ref(),
                activation_root_event.as_ref(),
                activation_trigger_event.as_ref(),
            );
            if let Some(bound_model) = evaluation_model_alias
                .map(str::trim)
                .filter(|model| !model.is_empty())
            {
                focus.model_alias = Some(bound_model.to_string());
            }
            if !self.principal_first_seen_cues {
                focus.principal_first_seen_in_context = false;
                focus.principal_encounter_id = None;
            }
            focus
        });
        if let Some((objective_id, objective_evaluation_id)) = objective_evaluation_binding {
            let objective = objectives
                .iter()
                .find(|objective| objective.id == objective_id)
                .ok_or_else(|| {
                    format!(
                        "Objective-bound Activation '{}' references Objective '{}' outside the current Context projection",
                        activation_record.map_or("unknown", |activation| activation.id.as_str()),
                        objective_id
                    )
                })?;
            if objective.coordinator_session_id != active_session_id
                || objective.active_evaluation_id.as_deref() != Some(objective_evaluation_id)
            {
                return Err(format!(
                    "Objective-bound Activation '{}' has stale Evaluation binding '{}/{}'",
                    activation_record.map_or("unknown", |activation| activation.id.as_str()),
                    objective_id,
                    objective_evaluation_id
                )
                .into());
            }
            let focus = activation
                .as_mut()
                .ok_or("Objective Evaluation binding requires a concrete Thread Activation")?;
            focus.objective_id = Some(objective_id.to_string());
            focus.objective_evaluation_id = Some(objective_evaluation_id.to_string());
            // A routed user input may have created a DialogueTurn before the
            // Supervisor adopted it. Once the durable Objective claim wins,
            // its model-facing responsibility is an Objective Execution slice.
            focus.thread_kind = "execution".to_string();
        }
        let concurrent_activations = active_activations
            .iter()
            .filter(|item| !item.status.is_terminal())
            .filter(|item| activation_record.is_none_or(|current| current.id != item.id))
            .map(|item| concurrent_activation_view(item, &events))
            .collect::<Vec<_>>();
        self.record_context_build_phase(
            activation_record,
            context_id,
            active_session_id,
            "context.activation_causality_load",
            "activation_causality_load",
            phase_started.elapsed(),
        );
        phase_started = Instant::now();
        let now = Utc::now();
        let background_tasks = if !include_working_set {
            Vec::new()
        } else if let Some(snapshot) = execution_resources_snapshot.as_ref() {
            snapshot
                .background_jobs
                .iter()
                .map(|job| {
                    let live = get_tasks_map().get(&job.id);
                    background_task_view_from_job(job, live.as_deref(), &threads, now)
                })
                .collect::<Vec<_>>()
        } else if let Some(store) = self.execution_job_store.as_ref() {
            store
                .list_execution_jobs(ExecutionJobFilter {
                    context_id: Some(context_id.to_string()),
                    tool_name: Some("exec/background".to_string()),
                    include_terminal: false,
                    ..ExecutionJobFilter::default()
                })
                .await?
                .into_iter()
                .map(|job| {
                    let live = get_tasks_map().get(&job.id);
                    background_task_view_from_job(&job, live.as_deref(), &threads, now)
                })
                .collect::<Vec<_>>()
        } else {
            get_tasks_map()
                .iter()
                .filter(|task| task.context_id == context_id && !task.status.is_terminal())
                .map(|task| background_task_view_from_live(&task, now))
                .collect::<Vec<_>>()
        };
        self.record_context_build_phase(
            activation_record,
            context_id,
            active_session_id,
            "context.background_tasks_load",
            "background_tasks_load",
            phase_started.elapsed(),
        );
        phase_started = Instant::now();
        let thread_phases = threads
            .iter()
            .map(|thread| {
                (
                    thread.id.clone(),
                    derive_thread_phase(
                        thread,
                        &active_activations,
                        &thread_signals,
                        &schedules,
                        &background_tasks,
                    ),
                )
            })
            .collect::<BTreeMap<_, _>>();
        let parent_session_id = registry_sessions
            .iter()
            .find(|session| session.id == active_session_id)
            .and_then(|session| session.parent_session_id.clone())
            .or_else(|| {
                events.iter().find_map(|event| {
                    (event_session(event) == Some(active_session_id))
                        .then(|| {
                            event
                                .payload
                                .get("parent_session_id")
                                .and_then(|value| value.as_str())
                                .filter(|parent| *parent != active_session_id)
                                .map(ToOwned::to_owned)
                        })
                        .flatten()
                })
            });

        let active_frames = state
            .frames
            .iter()
            .filter(|frame| !state.retired.contains(&frame.id))
            .collect::<Vec<_>>();
        let causal_frontier = activation_record.map(|activation| {
            (
                activation,
                activation_root_sequence.unwrap_or(activation.trigger_sequence),
            )
        });
        let ready_set = current_session_ids.iter().cloned().collect::<HashSet<_>>();
        let annotation_receipts = self
            .visible_annotation_receipts(
                context_id,
                active_session_id,
                activation_record,
                activation_thread.as_ref(),
                &events,
                &state,
                excluded_observation_ids,
                causal_frontier,
            )
            .await;
        let mut thread_read_images = Vec::new();
        let mut visible_mobile_routes = HashSet::new();
        let mut requested_directory;
        let activation_owner =
            activation_record.zip(activation.as_ref().and_then(|a| a.thread_id.as_deref()));
        let (observations, estimated_tokens) = loop {
            thread_read_images.clear();
            visible_mobile_routes.clear();
            requested_directory = false;
            let full_set = sessions
                .iter()
                .filter(|entry| entry.projection == SessionProjection::Full)
                .map(|entry| entry.session.id.as_str())
                .collect::<HashSet<_>>();
            let candidate_observations = events
                .iter()
                .filter(|event| is_observation(event))
                .filter(|event| !state.retired.contains(&event.id))
                .filter(|event| match event_session(event) {
                    Some(session_id) => full_set.contains(session_id),
                    None => context_wide_observation_allowed(event),
                })
                // An Activation evaluates one causal snapshot of the whole shared Context,
                // not a live merge of every Session. Session-bound Observations that existed
                // when the root was accepted remain visible; later Observations are admitted
                // only when they belong to this Activation's causal route. Context-wide
                // Observations remain live broadcast signals by explicit contract.
                .filter(|event| {
                    if event_session(event).is_none() {
                        return true;
                    }
                    let Some((activation, root_sequence)) = causal_frontier else {
                        return true;
                    };
                    event_visible_at_causal_frontier(event, activation, root_sequence)
                })
                .inspect(|&event| {
                    // A read with a workspace:<node> reference can use a
                    // different node without changing the Thread binding.
                    // Native tool results omitted from Inbox to avoid double
                    // transmission still depend on the same physical route.
                    if event.event_type == TYPE_TOOL_OUTPUT {
                        requested_directory |= requested_target_directory(event, activation_owner);
                        if let Some(id) = event
                            .payload
                            .get("target_id")
                            .and_then(|v| v.as_str())
                            .filter(|id| crate::mobile_sandbox::is_mobile_edge_target(id))
                        {
                            visible_mobile_routes.insert(id);
                        }
                    }
                })
                .filter(|event| !excluded_observation_ids.contains(&event.id))
                .map(|event| {
                    if let Some(items) =
                        activation_owner.and_then(|(owner, id)| owned_image_read(event, owner, id))
                    {
                        for item in items {
                            if item
                                .get("media_type")
                                .and_then(|v| v.as_str())
                                .is_some_and(|t| t.starts_with("image/"))
                            {
                                thread_read_images.push((event.id.clone(), item.clone()));
                            }
                        }
                    }
                    let mut observation = self.to_observation(
                        event,
                        &state,
                        metadata.get(&event.id).cloned().unwrap_or_default(),
                    );
                    observation.response_annotation_receipt =
                        annotation_receipts.get(&event.id).cloned();
                    observation
                })
                .collect::<Vec<_>>();
            let candidate_tokens = active_frames
                .iter()
                .map(|frame| estimate_text_tokens(&frame.body) + 32)
                .sum::<usize>()
                + candidate_observations
                    .iter()
                    .map(|observation| {
                        if observation.session_io.is_some()
                            || observation.io_message.is_some()
                            || observation.response_annotation_receipt.is_some()
                        {
                            estimate_text_tokens(&render_inbox_observation(observation).to_string())
                        } else {
                            estimate_text_tokens(&observation.preview) + 128
                        }
                    })
                    .sum::<usize>()
                + render_session_io_definitions(&candidate_observations)
                    .map(|definitions| estimate_text_tokens(&definitions.to_string()))
                    .unwrap_or_default()
                + 1_000;
            let work_budget = budget_config
                .context_hard_token_limit
                .saturating_sub(budget_config.context_maintenance_reserve_tokens)
                .max(1);
            if candidate_tokens <= work_budget {
                break (candidate_observations, candidate_tokens);
            }
            let Some(index) = sessions.iter().rposition(|entry| {
                entry.projection == SessionProjection::Full
                    && !ready_set.contains(&entry.session.id)
            }) else {
                break (candidate_observations, candidate_tokens);
            };
            let session_id = sessions[index].session.id.clone();
            sessions[index].projection = SessionProjection::MetadataOnly;
            session_working_set
                .full_session_ids
                .retain(|candidate| candidate != &session_id);
            if !session_working_set
                .metadata_only_session_ids
                .contains(&session_id)
            {
                session_working_set
                    .metadata_only_session_ids
                    .push(session_id);
            }
            session_working_set.excluded.token_budget += 1;
        };
        let mut observations = observations;
        let estimated_tokens = fit_user_text(
            &mut observations,
            activation.as_ref(),
            estimated_tokens,
            budget_config
                .context_hard_token_limit
                .saturating_sub(budget_config.context_maintenance_reserve_tokens),
            budget_config.context_soft_token_limit,
        );
        let pressure = pressure_for(
            estimated_tokens,
            active_frames.len(),
            observations.len(),
            &budget_config,
        );
        // Inbox is an editable projection. Neither the wake cause nor the
        // execution budget may depend on which observations survived cleanup.
        let wake = if let Some(trigger) = activation_trigger_event.as_ref().filter(|event| {
            activation_record.is_some_and(|current| current.trigger_event_id == event.id)
                && event_session(event) == Some(active_session_id)
        }) {
            wake_for_event(trigger)
        } else {
            wake_for(
                &events
                    .iter()
                    .filter(|e| event_session(e) == Some(active_session_id))
                    .cloned()
                    .collect::<Vec<_>>(),
            )
        };
        let selections = match snapshot_turn_selections {
            Some(counts) => Some(counts),
            None => match activation_owner {
                Some((current, thread)) => {
                    self.store
                        .turn_selections(
                            current,
                            thread,
                            event_sequence_upper_bound.max(current.trigger_sequence),
                        )
                        .await?
                }
                None => None,
            },
        };
        let turn_budget = match selections {
            Some((attempts, transactions)) => {
                super::render::turn_budget_from_counts(attempts, transactions, &self.config)
            }
            None => {
                let causal_events = events
                    .iter()
                    .filter(|event| {
                        event_session(event) == Some(active_session_id)
                            && activation_record.is_none_or(|activation| {
                                event.id == activation.root_turn_id
                                    || event.id == activation.trigger_event_id
                                    || event
                                        .payload
                                        .get("root_turn_id")
                                        .and_then(|value| value.as_str())
                                        == Some(&activation.root_turn_id)
                            })
                    })
                    .cloned()
                    .collect::<Vec<_>>();
                turn_budget_for(&causal_events, &self.config)
            }
        };
        self.record_context_build_phase(
            activation_record,
            context_id,
            active_session_id,
            "context.materialize_view",
            "materialize_view",
            phase_started.elapsed(),
        );
        phase_started = Instant::now();
        let (mut execution_targets, target_authorizations) =
            match execution_resources_snapshot.take() {
                Some(snapshot) => (snapshot.execution_targets, snapshot.target_authorizations),
                None if !include_working_set => Default::default(),
                None => {
                    let targets = match &self.execution_target_store {
                        Some(store) => {
                            store
                                .list_execution_targets(ExecutionTargetFilter {
                                    visible_to_principal_id: active_principal_id.clone(),
                                    owner_principal_is_null: active_principal_id.is_none(),
                                    exclude_browser_edge: true,
                                    limit: Some(16),
                                    ..Default::default()
                                })
                                .await?
                        }
                        None => Vec::new(),
                    };
                    let authorizations = match (
                        &self.execution_target_authorization_store,
                        active_principal_id.as_deref(),
                    ) {
                        (Some(store), Some(principal_id)) => {
                            store
                                .list_execution_target_authorizations(
                                    ExecutionTargetAuthorizationFilter {
                                        owner_principal_id: Some(principal_id.to_string()),
                                        limit: Some(TARGET_GRANT_PAGE),
                                        ..Default::default()
                                    },
                                )
                                .await?
                        }
                        _ => Vec::new(),
                    };
                    (targets, authorizations)
                }
            };
        // Both the projection and the direct read hold registration-time
        // capabilities. Local browser pairing may change between activations.
        execution_targets = execution_targets
            .into_iter()
            .map(crate::browser_use::live_target)
            .collect();
        // General catalogs deliberately omit session-only browser routes.
        // Fetch only this activation's selected browser, never the other
        // profiles or workspaces belonging to the same account.
        if include_working_set {
            let browser = activation_thread
                .as_ref()
                .filter(|thread| thread.session_id == active_session_id)
                .and_then(|thread| thread.target_id.as_deref())
                .filter(|id| crate::browser_edge::is_browser_edge(id));
            if let (Some(id), Some(owner), Some(store)) = (
                browser,
                active_principal_id.as_deref(),
                &self.execution_target_store,
            ) {
                if let Some(target) = store.get_execution_target(id).await?.filter(|target| {
                    target.owner_principal_id.as_deref() == Some(owner)
                        && crate::browser_edge::accepts_session(target, active_session_id)
                        && target.status.accepts_jobs()
                        && target
                            .last_seen_at
                            .is_some_and(|at| at >= crate::browser_edge::freshness_cutoff())
                }) {
                    execution_targets.push(target);
                }
            }
        }
        let current_thread_id = activation_signals
            .first()
            .map(|signal| signal.thread_id.as_str())
            .or_else(|| {
                activation_record.and_then(|activation| {
                    threads
                        .iter()
                        .find(|thread| {
                            thread.root_turn_id == activation.root_turn_id
                                && thread.session_id == activation.session_id
                        })
                        .map(|thread| thread.id.as_str())
                })
            });
        let current_agent_id = activation_record.map(|activation| activation.agent_id.as_str());
        let mut execution_target_access = execution_targets
            .iter()
            .map(|target| {
                execution_target_access_view(
                    target,
                    &target_authorizations,
                    current_agent_id,
                    context_id,
                    current_thread_id,
                )
            })
            .collect::<Vec<_>>();
        let mut discoverable_mobile = BTreeSet::new();
        if let Some(current) = activation_record {
            if target_authorizations.len() >= TARGET_GRANT_PAGE {
                for (target, access) in execution_targets.iter().zip(&mut execution_target_access) {
                    let Some(owner) = target.owner_principal_id.as_deref() else {
                        continue;
                    };
                    let store = self
                        .execution_target_authorization_store
                        .as_deref()
                        .ok_or("Incomplete target authorizations require an authoritative store")?;
                    complete_target_access(
                        store,
                        owner,
                        &current.agent_id,
                        context_id,
                        current_thread_id,
                        access,
                    )
                    .await?;
                }
            }
            let mut allowed = execution_target_access
                .iter()
                .filter(|access| access.authorization_mode != "scoped_denied")
                .map(|access| access.target_id.clone())
                .collect::<HashSet<_>>();
            // Only the authorized view can supply candidates for discovery.
            // Never infer a route from a partially loaded or unavailable node.
            let route = activation_thread
                .as_ref()
                .filter(|t| {
                    Some(t.id.as_str()) == current_thread_id
                        && t.session_id == active_session_id
                        && t.context_id == context_id
                        && activation_signals.iter().all(|s| s.thread_id == t.id)
                })
                .and_then(|t| {
                    non_mobile_route(
                        current,
                        t,
                        activation_root_event.as_ref(),
                        sessions
                            .iter()
                            .find(|s| s.session.id == active_session_id)
                            .map(|s| &s.session),
                    )
                });
            let selected = route.filter(|id| allowed.contains(*id)).and_then(|id| {
                execution_targets
                    .iter()
                    .find(|t| t.id == id && t.status.accepts_jobs())
            });
            if let Some(selected) = selected {
                let mini = self
                    .tool_guidance
                    .get()
                    .is_some_and(|tools| tools.can_omit_mobile_directory(&selected.capabilities));
                // Extensions can select other nodes. Defer their projection
                // until we know if the actual route offers live discovery.
                let discoverable = !requested_directory
                    && crate::orchestrator::tool_guidance::supports_workspace(
                        &selected.capabilities,
                    );
                for target in &execution_targets {
                    if target.kind == crate::memory::ExecutionTargetKind::EdgeNode
                        && crate::mobile_sandbox::is_mobile_edge_target(&target.id)
                        && !visible_mobile_routes.contains(target.id.as_str())
                    {
                        if mini {
                            allowed.remove(&target.id);
                        } else if discoverable && allowed.contains(&target.id) {
                            discoverable_mobile.insert(target.id.clone());
                        }
                    }
                }
            }
            execution_targets.retain(|target| allowed.contains(target.id.as_str()));
            execution_target_access.retain(|access| allowed.contains(&access.target_id));
        }
        self.record_context_build_phase(
            activation_record,
            context_id,
            active_session_id,
            "context.execution_targets_load",
            "execution_targets_load",
            phase_started.elapsed(),
        );
        phase_started = Instant::now();
        let evaluation_model_policy = self
            .evaluation_model_policy
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        // The Projection snapshot supplies the normal frontier. A Context
        // build also joins bounded scheduler/causality snapshots which may
        // contain a later already-committed Signal. Never publish a manifest
        // whose boundary is below an Event identity physically encoded in the
        // same request.
        let event_sequence_upper_bound = events
            .iter()
            .filter_map(|event| event.sequence)
            .chain(
                active_activations
                    .iter()
                    .map(|activation| activation.trigger_sequence),
            )
            .chain(thread_signals.iter().map(|signal| signal.sequence))
            .chain(
                activation
                    .iter()
                    .flat_map(|focus| focus.signal_batch.iter().map(|signal| signal.sequence)),
            )
            .fold(event_sequence_upper_bound, u64::max);
        if include_encoding && include_working_set && !state.frames.is_empty() {
            match self
                .mind_source_names(
                    context_id,
                    &state,
                    event_sequence_upper_bound,
                    event_visibility_snapshot.as_deref(),
                )
                .await
            {
                Ok(names) => references.mind_source_names = names,
                #[cfg(feature = "remote-store")]
                Err(err) if err.is::<crate::memory::remote::ReadScopeAdvanced>() => {
                    return Err(err)
                }
                Err(_) => tracing::warn!(
                    event_code = "context.mind_alias_unavailable",
                    "Using full source IDs for this projection"
                ),
            }
        }
        let mut view = ContextView {
            thread_read_images,
            custom: None,
            compiled_custom: None,
            context_id: context_id.to_string(),
            event_sequence_upper_bound,
            event_visibility_snapshot,
            token_budget_policy,
            active_session_id: active_session_id.to_string(),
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
            thread_phases,
            schedules,
            activation,
            concurrent_activations,
            background_tasks,
            objectives,
            work_assignments,
            execution_targets,
            execution_target_access,
            discoverable_mobile,
            evaluation_model_policy,
            capability_bindings,
            cognitive_clock,
            state,
            observations,
            pressure,
            attribution: ContextAttribution::default(),
            turn_budget,
            wake,
            sexpr: Default::default(),
            references,
        };
        // Both the model and cross-turn Delta admission must see the same
        // scheduler projection, including when rendering is deferred.
        view.scope_session_work();
        view.omit_settled_thread_groups();
        if include_encoding {
            self.rerender_context_view(&mut view);
        }
        self.record_context_build_phase(
            activation_record,
            context_id,
            active_session_id,
            "context.render",
            "render",
            phase_started.elapsed(),
        );
        Ok(view)
    }

    pub(in crate::orchestrator::context) fn record_context_build_phase(
        &self,
        activation_record: Option<&ThreadActivationRecord>,
        context_id: &str,
        active_session_id: &str,
        stage: &'static str,
        operation: &'static str,
        duration: std::time::Duration,
    ) {
        self.observability
            .record_operation("context", operation, duration, "ok");
        if let Some(activation) = activation_record {
            self.observability.record_turn_stage(
                &activation.root_turn_id,
                Some(context_id),
                Some(active_session_id),
                stage,
                duration,
                "ok",
                None,
            );
        }
    }

    pub(in crate::orchestrator::context) async fn finalize_due_frame_retirements(
        &self,
        context_id: &str,
        acting_session_id: &str,
        mut initial: Option<(ContextCognitiveClock, Arc<MindState>)>,
    ) -> Result<bool, DynError> {
        let Some(clock_store) = &self.cognitive_clock_store else {
            return Ok(false);
        };
        const MAX_FINALIZATION_RETRIES: usize = 16;

        for attempt in 0..MAX_FINALIZATION_RETRIES {
            let (clock, state) = if attempt == 0 {
                match initial.take() {
                    Some(snapshot) => snapshot,
                    None => (
                        clock_store.get_context_cognitive_clock(context_id).await?,
                        self.load_current_mind_arc(context_id, None).await?,
                    ),
                }
            } else {
                (
                    clock_store.get_context_cognitive_clock(context_id).await?,
                    self.load_current_mind_arc(context_id, None).await?,
                )
            };
            let due = state
                .retiring
                .values()
                .filter(|retirement| retirement.eligible_at_tick <= clock.tick)
                .cloned()
                .collect::<Vec<_>>();
            if due.is_empty() {
                return Ok(false);
            }
            let mut items = vec![
                atom("context-tx"),
                list("base-version", vec![atom(state.version.to_string())]),
                list(
                    "reason",
                    vec![atom(
                        "the cognitive-organizing window expired and the Runtime finalized it after fencing",
                    )],
                ),
            ];
            items.extend(due.iter().map(|retirement| {
                list(
                    "finalize-retirement",
                    vec![
                        atom(&retirement.frame_id),
                        atom(retirement.generation.to_string()),
                        atom(retirement.requested_frame_revision.to_string()),
                        atom(retirement.eligible_at_tick.to_string()),
                    ],
                )
            }));
            let transaction = SExpr::List(items).to_string();
            match self
                .apply_context_transaction_authorized(
                    context_id,
                    acting_session_id,
                    &transaction,
                    ContextTransactionAuthority {
                        acting_principal_id: None,
                        allow_runtime_lifecycle_ops: true,
                        require_exact_base_version: true,
                        causally_protected_ids: &BTreeSet::new(),
                        transaction_id: None,
                        attribution: None,
                    },
                )
                .await
            {
                Ok(commit) => {
                    tracing::info!(
                        context_id,
                        cognitive_tick = clock.tick,
                        transaction_id = %commit.transaction_id,
                        finalized = due.len(),
                        event_code = "context.frame_retirement.window_effective",
                        "Frame retirement cognitive window became effective"
                    );
                    return Ok(true);
                }
                Err(error)
                    if error
                        .downcast_ref::<RuntimeContextVersionConflict>()
                        .is_some()
                        || error
                            .to_string()
                            .starts_with("Context transaction CAS conflict") =>
                {
                    let delay_millis = 1_u64 << attempt.min(4);
                    tokio::time::sleep(std::time::Duration::from_millis(delay_millis)).await;
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        // Finalization is derived lifecycle maintenance. Continuous writers
        // must not make Context compilation fail; the fenced intent remains
        // durable and the next compilation/clock pass will retry it.
        tracing::warn!(
            context_id,
            retries = MAX_FINALIZATION_RETRIES,
            event_code = "context.frame_retirement.finalization_deferred",
            "Frame retirement finalization was deferred because the Context remained busy"
        );
        Ok(false)
    }

    /// Replaces the Context-local character estimate with the model client's complete-Prompt
    /// measurement and re-encodes Context so the agent sees the actual pressure level this turn.
    pub async fn apply_prompt_token_count(
        &self,
        view: &mut ContextView,
        count: &crate::llm::PromptTokenCount,
    ) -> Result<(), DynError> {
        let active_frames = view
            .state
            .frames
            .iter()
            .filter(|frame| !view.state.retired.contains(&frame.id))
            .count();
        let mut budget_config = self.config.clone();
        budget_config.context_soft_token_limit = view.pressure.soft_limit;
        budget_config.context_hard_token_limit = view.pressure.hard_limit;
        budget_config.context_maintenance_reserve_tokens = view.pressure.maintenance_reserve;
        let mut pressure = pressure_for(
            count.tokens,
            active_frames,
            view.observations.len(),
            &budget_config,
        );
        pressure.token_source = count.source.clone();
        pressure.token_accuracy = count.accuracy.as_str().to_string();
        pressure.token_scope = "full-work-prompt".to_string();
        pressure.token_model = Some(count.model.clone());
        view.pressure = pressure;
        if view.sexpr.is_empty() {
            return Ok(());
        }
        view.sexpr = render_context_for_tools(
            self.tool_guidance.get(),
            ContextRenderInput {
                local_clock: (self.capture_local_time)(),
                custom: view.compiled_custom.as_ref(),
                context_id: &view.context_id,
                active_session_id: &view.active_session_id,
                active_principal_id: view.active_principal_id.as_deref(),
                parent_session_id: view.parent_session_id.as_deref(),
                sessions: &view.sessions,
                session_working_set: &view.session_working_set,
                active_activations: &view.active_activations,
                threads: &view.threads,
                thread_groups: &view.thread_groups,
                thread_group_members: &view.thread_group_members,
                thread_outcomes: &view.thread_outcomes,
                thread_signals: &view.thread_signals,
                schedules: &view.schedules,
                activation: view.activation.as_ref(),
                concurrent_activations: &view.concurrent_activations,
                background_tasks: &view.background_tasks,
                objectives: &view.objectives,
                work_assignments: &view.work_assignments,
                execution_targets: &view.execution_targets,
                execution_target_access: &view.execution_target_access,
                evaluation_model_policy: &view.evaluation_model_policy,
                capability_bindings: &view.capability_bindings,
                cognitive_clock: &view.cognitive_clock,
                frame_retirement_cooling_ticks: self.config.frame_retirement.cooling_ticks,
                state: &view.state,
                observations: &view.observations,
                pressure: &view.pressure,
                attribution: Some(&view.attribution),
                turn_budget: &view.turn_budget,
                wake: &view.wake,
                references: &view.references,
            },
        );
        Ok(())
    }

    /// A character estimate can cross the reserve while the complete, calibrated
    /// request still fits. Try the current inputs at measurement time. Only use
    /// text already present in this authorized view, never a prior seed or a
    /// storage read. The original projection remains the fallback.
    pub(in crate::orchestrator) fn active_text_candidate(
        &self,
        view: &ContextView,
    ) -> Option<ContextView> {
        let focus = view.activation.as_ref()?;
        let mut budget = view.pressure.maintenance_reserve;
        let mut candidate = None;
        for (index, row) in view.observations.iter().enumerate() {
            if !row.truncated
                || !row.budgeted_user_text()
                || !row.retrievable
                || row.protected
                || !row.preview.is_empty()
                || row.visible_chars != 0
                || row.representation != "preview"
                || row.session_id.as_deref() != Some(view.active_session_id.as_str())
                || !active_input(focus, row)
            {
                continue;
            }
            let crate::session_io::Content::Json {
                value: crate::session_io::Data::Object(fields),
            } = &row.io_message.as_ref()?.content
            else {
                return None;
            };
            let crate::session_io::Data::String(text) = fields.get("text")? else {
                return None;
            };
            // Bound the whole batch, including escaped form and attachments.
            // Do not progressively page individual members of an activation.
            if estimate_text_tokens(text) > budget || text.chars().count() != row.total_chars {
                return None;
            }
            let trial = candidate.get_or_insert_with(|| view.clone());
            let full = &mut trial.observations[index];
            full.truncated = false;
            full.preview.clone_from(text);
            full.visible_chars = full.total_chars;
            full.representation = "full".into();
            budget = budget.checked_sub(estimate_text_tokens(
                &render_inbox_observation(full).to_string(),
            ))?;
        }
        let mut trial = candidate?;
        self.rerender_context_view(&mut trial);
        Some(trial)
    }

    /// The complete model request includes tools, system text, custom
    /// instructions and any one-shot continuation. Account for them before
    /// entering critical maintenance. The caller remeasures the result.
    pub(crate) fn fit_measured_user_text(&self, view: &mut ContextView) -> bool {
        let tokens = view.pressure.estimated_tokens;
        let limit = view
            .pressure
            .hard_limit
            .saturating_sub(view.pressure.maintenance_reserve);
        if fit_user_text(
            &mut view.observations,
            view.activation.as_ref(),
            tokens,
            limit,
            view.pressure.soft_limit,
        ) == tokens
        {
            return false;
        }
        self.rerender_context_view(view);
        true
    }

    /// Replace an over-limit Inbox with a bounded semantic-maintenance slice.
    ///
    /// This is a projection only: omitted observations remain active in the
    /// immutable Events and in Session Projection. The current causal root is
    /// always retained, while the remaining capacity is filled with the
    /// oldest unprotected observations so the model can summarize/retire them
    /// in deterministic batches. Runtime never decides their semantic value.
    pub fn apply_critical_maintenance_projection(
        &self,
        view: &mut ContextView,
        max_observations: usize,
        max_preview_chars: usize,
    ) -> (usize, usize) {
        self.project_maintenance(view, max_observations, max_preview_chars, None)
    }

    /// Keep the authorized current inputs intact until even they cannot fit.
    /// Expand older evidence from newest to oldest within the measured budget.
    /// None is the bounded recovery path after a provider rejection.
    pub(crate) fn project_maintenance(
        &self,
        view: &mut ContextView,
        max_observations: usize,
        max_preview_chars: usize,
        full_history: Option<usize>,
    ) -> (usize, usize) {
        let total = view.observations.len();
        let mut required_ids = HashSet::<String>::new();
        if let Some(activation) = &mut view.activation {
            required_ids.insert(activation.root_event_id.clone());
            required_ids.insert(activation.trigger_event_id.clone());
            required_ids.extend(
                activation
                    .signal_batch
                    .iter()
                    .map(|signal| signal.event_id.clone()),
            );
            if let Some(fallback) = activation.trigger_fallback_preview.take() {
                activation.trigger_preview = fallback;
            }
        }

        let limit = max_observations.max(required_ids.len()).max(1);
        let mut selected_ids = view
            .observations
            .iter()
            .filter(|observation| required_ids.contains(observation.id.as_str()))
            .map(|observation| observation.id.clone())
            .collect::<HashSet<_>>();
        let mut candidates = view
            .observations
            .iter()
            .filter(|observation| {
                !observation.protected && !selected_ids.contains(observation.id.as_str())
            })
            .collect::<Vec<_>>();
        candidates.sort_by_key(|observation| observation.sequence);
        for observation in candidates {
            if selected_ids.len() >= limit {
                break;
            }
            selected_ids.insert(observation.id.clone());
        }

        let preview_limit = max_preview_chars.max(128);
        let mut projected = view
            .observations
            .iter()
            .filter(|observation| selected_ids.contains(observation.id.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        projected.sort_by_key(|observation| observation.sequence);
        let mut remaining = full_history.unwrap_or_default();
        for observation in projected.iter_mut().rev() {
            if full_history.is_some() {
                if required_ids.contains(&observation.id) {
                    // Preserve the original projection, including any format,
                    // visibility or resource limits already applied by ingress.
                    if matches!(
                        observation.kind.as_str(),
                        TYPE_USER_MESSAGE | crate::event::TYPE_SESSION_MESSAGE
                    ) || observation.io_page.is_some()
                    {
                        continue;
                    }
                } else if remaining > 0 && observation.preview.chars().count() > preview_limit {
                    remaining -= 1;
                    continue;
                }
            }
            let (preview, truncated) =
                bounded_maintenance_preview(&observation.preview, preview_limit);
            if truncated {
                observation.preview = preview;
                observation.truncated = true;
                observation.representation = "preview".to_string();
                observation.visible_chars = observation.preview.chars().count();
                observation.retrievable = true;
            }
        }
        let visible = projected.len();
        view.observations = projected;
        self.rerender_context_view(view);
        (total, visible)
    }

    /// Replace the Inbox after an explicit Provider safety refusal with a
    /// request-local recent-evidence slice.
    ///
    /// Replaying the identical historical Inbox cannot recover from that
    /// prompt-specific terminal. This projection
    /// always retains the current causal root and signals, fills the remaining
    /// capacity with the newest observations, and leaves durable Context state
    /// untouched. Unlike critical maintenance, the current causal observations
    /// keep their complete preview because they are the task being evaluated.
    pub fn apply_safety_refusal_recovery_projection(
        &self,
        view: &mut ContextView,
        max_observations: usize,
        max_preview_chars: usize,
    ) -> (usize, usize) {
        let total = view.observations.len();
        let mut required_ids = HashSet::<String>::new();
        if let Some(activation) = &view.activation {
            required_ids.insert(activation.root_event_id.clone());
            required_ids.insert(activation.trigger_event_id.clone());
            required_ids.extend(
                activation
                    .signal_batch
                    .iter()
                    .map(|signal| signal.event_id.clone()),
            );
        }

        let limit = max_observations.max(required_ids.len()).max(1);
        let mut selected_ids = view
            .observations
            .iter()
            .filter(|observation| required_ids.contains(observation.id.as_str()))
            .map(|observation| observation.id.clone())
            .collect::<HashSet<_>>();
        let mut candidates = view
            .observations
            .iter()
            .filter(|observation| !selected_ids.contains(observation.id.as_str()))
            .collect::<Vec<_>>();
        candidates.sort_by_key(|observation| std::cmp::Reverse(observation.sequence));
        for observation in candidates {
            if selected_ids.len() >= limit {
                break;
            }
            selected_ids.insert(observation.id.clone());
        }

        let preview_limit = max_preview_chars.max(128);
        let mut projected = view
            .observations
            .iter()
            .filter(|observation| selected_ids.contains(observation.id.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        projected.sort_by_key(|observation| observation.sequence);
        for observation in &mut projected {
            if required_ids.contains(observation.id.as_str()) {
                continue;
            }
            let (preview, truncated) =
                bounded_maintenance_preview(&observation.preview, preview_limit);
            if truncated {
                observation.preview = preview;
                observation.truncated = true;
                observation.representation = "preview".to_string();
                observation.visible_chars = observation.preview.chars().count();
                observation.retrievable = true;
            }
        }
        let visible = projected.len();
        view.observations = projected;
        self.rerender_context_view(view);
        (total, visible)
    }

    pub(crate) async fn mount_thread_custom(
        &self,
        view: &mut ContextView,
        manifest: crate::context::ThreadCustomManifest,
    ) -> Result<(), DynError> {
        // Defend even an embedded caller's hand-built manifest: authoring state
        // must not enter ContextView's serialized or model-facing projection.
        let manifest = manifest.without_authoring_state();
        let compiled = manifest.context_custom()?;
        if compiled.is_none() {
            return Ok(());
        }
        let focus = view
            .activation
            .as_ref()
            .ok_or("Custom may only be mounted in its bound Thread's Evaluation Context")?;
        let store = self
            .session_store
            .as_ref()
            .ok_or("Custom mount requires a persistent SessionStore")?;
        // Scheduled Threads have explicit durable IDs that are not hashes of
        // their synthetic roots. Neither a root-derived guess nor the bounded
        // model-facing Thread directory is an authorization source. Resolve
        // the exact immutable identity and its current generation instead.
        let (thread, activation) = tokio::try_join!(
            store.get_thread_by_root(&focus.root_turn_id),
            store.get_thread_activation(&focus.activation_id),
        )?;
        let thread = thread.ok_or("Custom mount Thread does not exist")?;
        let activation = activation.ok_or("Custom mount Activation does not exist")?;
        if manifest.thread_id != thread.id
            || manifest.agent_id != thread.agent_id
            || manifest.initiating_principal_id != thread.initiating_principal_id
            || activation.agent_id != thread.agent_id
            || activation.context_id != thread.context_id
            || activation.session_id != thread.session_id
            || activation.initiating_principal_id != thread.initiating_principal_id
            || activation.root_turn_id != thread.root_turn_id
            || activation.generation != thread.generation
            || view.context_id != thread.context_id
            || view.active_session_id != thread.session_id
            || focus.session_id != activation.session_id
            || focus.trigger_event_id != activation.trigger_event_id
            || focus.trigger_kind != activation.trigger_kind
            // A known persisted Principal is authoritative. Legacy unknown
            // bindings may have model-visible Event attribution fallback, but
            // that fallback never adds scoped Custom to the durable manifest.
            || activation.initiating_principal_id.as_ref().is_some_and(|principal| {
                focus.principal_id.as_ref() != Some(principal)
                    || view.active_principal_id.as_ref() != Some(principal)
            })
        {
            return Err(
                "Custom may only be mounted in its bound Thread's Evaluation Context".into(),
            );
        }
        view.compiled_custom = compiled;
        view.custom = Some(manifest);
        self.rerender_context_view(view);
        Ok(())
    }

    /// Scope the model-facing pair together, before measuring or signing
    /// the request. Never remove a row from only the Delta contract.
    pub(in crate::orchestrator) fn project_target_directory(
        &self,
        view: &mut ContextView,
        work_tools: &[crate::llm::ToolDefinition],
    ) {
        let omit = std::mem::take(&mut view.discoverable_mobile);
        if omit.is_empty() || !work_tools.iter().any(|tool| tool.name == "list_targets") {
            return;
        }
        view.execution_targets
            .retain(|target| !omit.contains(&target.id));
        view.execution_target_access
            .retain(|access| !omit.contains(&access.target_id));
        self.rerender_context_view(view);
    }

    pub(in crate::orchestrator) fn rerender_context_view(&self, view: &mut ContextView) {
        view.sexpr = render_context_for_tools(
            self.tool_guidance.get(),
            ContextRenderInput {
                local_clock: (self.capture_local_time)(),
                custom: view.compiled_custom.as_ref(),
                context_id: &view.context_id,
                active_session_id: &view.active_session_id,
                active_principal_id: view.active_principal_id.as_deref(),
                parent_session_id: view.parent_session_id.as_deref(),
                sessions: &view.sessions,
                session_working_set: &view.session_working_set,
                active_activations: &view.active_activations,
                threads: &view.threads,
                thread_groups: &view.thread_groups,
                thread_group_members: &view.thread_group_members,
                thread_outcomes: &view.thread_outcomes,
                thread_signals: &view.thread_signals,
                schedules: &view.schedules,
                activation: view.activation.as_ref(),
                concurrent_activations: &view.concurrent_activations,
                background_tasks: &view.background_tasks,
                objectives: &view.objectives,
                work_assignments: &view.work_assignments,
                execution_targets: &view.execution_targets,
                execution_target_access: &view.execution_target_access,
                evaluation_model_policy: &view.evaluation_model_policy,
                capability_bindings: &view.capability_bindings,
                cognitive_clock: &view.cognitive_clock,
                frame_retirement_cooling_ticks: self.config.frame_retirement.cooling_ticks,
                state: &view.state,
                observations: &view.observations,
                pressure: &view.pressure,
                attribution: Some(&view.attribution),
                turn_budget: &view.turn_budget,
                wake: &view.wake,
                references: &view.references,
            },
        );
    }
}
