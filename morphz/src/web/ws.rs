use super::*;

pub(super) const DASHBOARD_DURABLE_EVENT_RETRY_DELAY: std::time::Duration =
    std::time::Duration::from_millis(500);

pub(super) const DASHBOARD_WEBSOCKET_HEARTBEAT_INTERVAL: std::time::Duration =
    std::time::Duration::from_secs(20);

pub(super) const DASHBOARD_DURABLE_EVENT_BATCH_SIZE: usize = 256;

pub(super) const DASHBOARD_RECENT_EVENT_IDS: usize = 16_384;

pub(super) struct RecentDashboardEventIds {
    pub(super) pending: HashSet<String>,
    pub(super) changed: tokio::sync::watch::Sender<u64>,
    pub(super) ids: HashSet<String>,
    pub(super) order: VecDeque<String>,
}

impl Default for RecentDashboardEventIds {
    fn default() -> Self {
        Self {
            ids: HashSet::new(),
            order: VecDeque::new(),
            pending: HashSet::new(),
            changed: tokio::sync::watch::channel(0).0,
        }
    }
}

pub(super) async fn claim_dashboard_event(
    recent: &Arc<Mutex<RecentDashboardEventIds>>,
    id: &str,
) -> bool {
    loop {
        let mut changed = {
            let mut state = recent.lock().await;
            if state.ids.contains(id) {
                return false;
            }
            if state.pending.insert(id.to_owned()) {
                return true;
            }
            state.changed.subscribe()
        };
        if changed.changed().await.is_err() {
            return false;
        }
    }
}

impl RecentDashboardEventIds {
    pub(super) fn completed(&mut self, id: &str) {
        self.pending.remove(id);
        self.insert(id);
        self.changed
            .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }
    pub(super) fn failed(&mut self, id: &str) {
        self.pending.remove(id);
        self.changed
            .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }
    pub(super) fn insert(&mut self, event_id: &str) -> bool {
        if !self.ids.insert(event_id.to_string()) {
            return false;
        }
        self.order.push_back(event_id.to_string());
        while self.order.len() > DASHBOARD_RECENT_EVENT_IDS {
            if let Some(expired) = self.order.pop_front() {
                self.ids.remove(&expired);
            }
        }
        true
    }

    #[cfg(test)]
    pub(super) fn remove(&mut self, event_id: &str) {
        self.ids.remove(event_id);
        self.order.retain(|candidate| candidate != event_id);
    }
}

pub(super) static WEBSOCKET_OBSERVER_COUNTER: AtomicU64 = AtomicU64::new(0);

pub(super) async fn handle_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<WebSocketReadQuery>,
    #[cfg(feature = "remote-store")] gate: Option<
        axum::Extension<Arc<crate::memory::remote::host_lifecycle::HostRequestGate>>,
    >,
) -> impl IntoResponse {
    let WebSocketReadQuery {
        auth: query,
        changes_only,
        lane,
    } = query;
    let ticket_auth = if let Some(ticket) = query.ticket.as_deref() {
        match state.auth_tickets.consume(ticket, AuthTicketPurpose::Ws) {
            Some(issued) => Some(issued),
            None => return unauthorized_response(),
        }
    } else {
        if state.auth_token.is_none()
            && state.gateway_token.is_none()
            && headers
                .get(header::ORIGIN)
                .is_some_and(|origin| !super::is_loopback_web_origin(origin))
        {
            return error_response(
                StatusCode::FORBIDDEN,
                "cross-origin WebSocket upgrade is rejected in unauthenticated local mode",
            );
        }
        if !is_authorized(&state, &headers) {
            return unauthorized_response();
        }
        None
    };
    let ws_is_operator = ticket_auth
        .as_ref()
        .map(|issued| issued.is_operator)
        .unwrap_or_else(|| is_operator_authorized(&state, &headers));
    if query.observe_model_requests && !ws_is_operator {
        return error_response(
            StatusCode::FORBIDDEN,
            "observe_model_requests requires operator authorization",
        );
    }
    let mut ticket_principal: Option<PrincipalAssertion> =
        ticket_auth.and_then(|issued| issued.principal);
    if let Some(session_id) = query.session_id.as_deref() {
        if !ws_is_operator {
            let principal = match ticket_principal.clone() {
                Some(principal) => principal,
                None => match request_principal(&state, &headers, query.principal_id.as_deref()) {
                    Ok(principal) => {
                        ticket_principal = Some(principal.clone());
                        principal
                    }
                    Err(error) => return sdk_error_response(error),
                },
            };
            if let Err(error) = state
                .sdk
                .authorize_session(&principal.principal_id, session_id)
                .await
            {
                return sdk_error_response(error);
            }
        }
    } else if !ws_is_operator {
        return error_response(
            StatusCode::BAD_REQUEST,
            "a non-Operator WebSocket subscription must specify session_id",
        );
    }
    if query.session_id.is_none() && lane.is_some() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "A lane transport requires its Session",
        );
    }
    let principal = if ws_is_operator {
        if lane.is_some() {
            query
                .principal_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned)
        } else {
            None
        }
    } else {
        ticket_principal.as_ref().map(|p| p.principal_id.clone())
    };
    let read_scope = match session_lanes_http::ReadScope::new(
        query.session_id.as_deref().unwrap_or_default(),
        principal,
        lane.as_deref(),
    ) {
        Ok(scope) => scope,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error),
    };
    match read_scope.available(&state.runtime).await {
        Ok(true) => {}
        Ok(false) => {
            return error_response(StatusCode::NOT_FOUND, "Lane is unavailable in this scope")
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    #[cfg(feature = "remote-store")]
    let connection_permit = match gate {
        Some(axum::Extension(gate)) => match gate.enter(true) {
            Some(permit) => Some(permit),
            None => return crate::memory::remote::host_lifecycle::parking_response(),
        },
        None => None,
    };
    ws.on_upgrade(move |socket| async move {
        #[cfg(feature = "remote-store")]
        let _connection_permit = connection_permit;
        handle_ws(
            socket,
            state,
            query.session_id,
            query.observe_model_requests && !changes_only,
            changes_only,
            read_scope,
        )
        .await
    })
}

#[cfg(test)]
pub(super) fn websocket_may_subscribe_globally(state: &AppState, headers: &HeaderMap) -> bool {
    is_operator_authorized(state, headers)
}

pub(super) fn dashboard_event_requires_session_touch(event: &Event) -> bool {
    // Provider deltas and model-request snapshots are
    // observability data, not user activity. Replaying them in the Dashboard
    // must not make an otherwise inactive Session look active.
    !matches!(
        event.topic.as_str(),
        "runtime/model_stream"
            | "runtime/model_reasoning_summary"
            | "runtime/model_usage"
            | "runtime/model_attempt_state"
            | "runtime/model_attempt_snapshot"
            | "runtime/model_request_snapshot"
            | "chat/context_inspect"
            | "runtime/terminal_changed"
    )
}

pub(super) async fn ensure_dashboard_event_session_route(
    runtime: &MorphzRuntime,
    default_agent_id: &str,
    default_context_id: &str,
    identity_mode: ServerIdentityMode,
    session_id: &str,
    declared_context_id: Option<&str>,
    parent_session_id: Option<String>,
) -> Result<(), crate::runtime::RuntimeError> {
    if let Some(existing) = runtime.get_session(session_id).await? {
        if let Some(declared_context_id) = declared_context_id {
            if existing.context_id != declared_context_id {
                return Err(format!(
                    "Event route rejected: Session '{}' belongs to Context '{}', while the Event declares '{}'",
                    session_id, existing.context_id, declared_context_id
                )
                .into());
            }
        }
        return Ok(());
    }

    if identity_mode == ServerIdentityMode::TrustedGateway {
        return Err(
            format!("trusted Gateway mode refuses to create unknown Session '{session_id}' implicitly from an Event").into(),
        );
    }

    // An Event that only carries a Session route cannot authoritatively name a
    // Context. Falling back to `session_id` here used to create Cognitive
    // Contexts named `session_*`, collapsing two distinct domain identities.
    // Default mode may still adopt an unknown local Session, but it must mount
    // it into the configured default Context unless the Event explicitly names
    // another Context.
    let context_id = declared_context_id.unwrap_or(default_context_id);
    let agent_id = match runtime.get_context(context_id).await? {
        Some(context) => context.agent_id,
        None => {
            runtime
                .ensure_context(NewCognitiveContext {
                    id: context_id.to_string(),
                    agent_id: default_agent_id.to_string(),
                    title: if context_id == default_context_id {
                        "Default Cognitive Context".to_string()
                    } else {
                        context_id.to_string()
                    },
                })
                .await?;
            default_agent_id.to_string()
        }
    };
    runtime
        .ensure_session(NewSession {
            id: session_id.to_string(),
            agent_id,
            context_id: context_id.to_string(),
            parent_session_id,
            title: session_id.to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;
    Ok(())
}

pub(super) async fn mirror_dashboard_event(
    runtime: &MorphzRuntime,
    broadcast_tx: &broadcast::Sender<Event>,
    default_agent_id: &str,
    default_context_id: &str,
    identity_mode: ServerIdentityMode,
    event: Event,
) -> Result<(), crate::runtime::RuntimeError> {
    // Model stream events are deliberately ephemeral. They must reach the
    // browser with the lowest possible latency and must not mutate durable
    // Session metadata once per token/chunk. Persisted events below still pass
    // through normal routing validation and activity touch.
    if dashboard_event_requires_session_touch(&event) {
        if let Some(session_id) = event
            .payload
            .get("session_id")
            .and_then(|value| value.as_str())
        {
            let declared_context_id = event
                .payload
                .get("context_id")
                .and_then(|value| value.as_str());
            let parent_session_id = event
                .payload
                .get("parent_session_id")
                .and_then(|value| value.as_str())
                .map(ToOwned::to_owned);
            ensure_dashboard_event_session_route(
                runtime,
                default_agent_id,
                default_context_id,
                identity_mode,
                session_id,
                declared_context_id,
                parent_session_id,
            )
            .await?;
            runtime.touch_session(session_id, event.timestamp).await?;
        }
    }
    let _ = broadcast_tx.send(event);
    Ok(())
}

pub(super) async fn mirror_durable_dashboard_events(
    runtime: MorphzRuntime,
    broadcast_tx: broadcast::Sender<Event>,
    defaults: ServerDefaults,
    identity_mode: ServerIdentityMode,
    recent_event_ids: Arc<Mutex<RecentDashboardEventIds>>,
    after_sequence: impl Into<crate::memory::event_tail::EventTailCursor>,
    mut changes: tokio::sync::watch::Receiver<u64>,
) {
    let ServerDefaults {
        agent_id: default_agent_id,
        context_id: default_context_id,
    } = defaults;
    let mut cursor = after_sequence.into();
    let mut wait_before_query = true;
    let mut failed = false;
    loop {
        if failed {
            // A failed read/mirror owns bounded retry. Healthy idle never
            // enters this branch and never queries the Store on a timer.
            tokio::time::sleep(DASHBOARD_DURABLE_EVENT_RETRY_DELAY).await;
            failed = false;
        } else if wait_before_query && changes.changed().await.is_err() {
            tracing::error!(
                event_code = "web.websocket.durable_tail_notifications_closed",
                "Durable Event notification source closed"
            );
            return;
        }
        changes.borrow_and_update();
        let page = match runtime
            .read_event_tail_page(&cursor, DASHBOARD_DURABLE_EVENT_BATCH_SIZE)
            .await
        {
            Ok(page) => page,
            Err(error) => {
                tracing::warn!(
                    event_code = "web.websocket.durable_tail_failed",
                    %error,
                    "Durable Dashboard Event tail failed; retaining its cursor for retry"
                );
                failed = true;
                continue;
            }
        };
        wait_before_query = !page.has_more;
        for locator in &page.records {
            if !claim_dashboard_event(&recent_event_ids, &locator.id).await {
                continue;
            }
            let event = match runtime
                .query_events(QueryFilter {
                    event_id: Some(locator.id.clone()),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await
            {
                Ok(mut events) if events.len() == 1 => events.remove(0),
                Ok(_) => {
                    tracing::error!(event_code="web.websocket.durable_locator_missing",event_id=%locator.id,"Committed Event locator lost its original body");
                    recent_event_ids.lock().await.failed(&locator.id);
                    failed = true;
                    break;
                }
                Err(error) => {
                    tracing::warn!(%error,event_code="web.websocket.durable_locator_read_failed","Retaining Event cursor for retry");
                    recent_event_ids.lock().await.failed(&locator.id);
                    failed = true;
                    break;
                }
            };
            if event.sequence != Some(locator.sequence) {
                recent_event_ids.lock().await.failed(&locator.id);
                failed = true;
                break;
            }
            let event_id = event.id.clone();
            // Raw draft records have no output sequence or projected prefix.
            // Only their process-local EventBus copy can drive the UI stream.
            // Peer recovery reads durable replies, not raw partial text.
            if event.topic == "runtime/model_stream" {
                recent_event_ids.lock().await.completed(&event_id);
                continue;
            }
            if let Err(error) = mirror_dashboard_event(
                &runtime,
                &broadcast_tx,
                &default_agent_id,
                &default_context_id,
                identity_mode,
                event,
            )
            .await
            {
                recent_event_ids.lock().await.failed(&event_id);
                tracing::warn!(
                    event_code = "web.websocket.durable_event_mirror_failed",
                    %error,
                    "Could not mirror a peer Runtime's durable Event to Dashboard WebSockets"
                );
                failed = true;
                break;
            }
            recent_event_ids.lock().await.completed(&event_id);
        }
        if !failed {
            cursor = page.next;
        }
    }
}

pub(super) async fn handle_ws(
    socket: WebSocket,
    state: Arc<AppState>,
    session_filter: Option<String>,
    observe_model_requests: bool,
    changes_only: bool,
    read_scope: session_lanes_http::ReadScope,
) {
    let mut rx = state.broadcast_tx.subscribe();
    let observer_id = observe_model_requests
        .then(|| {
            format!(
                "dashboard-ws-{}",
                WEBSOCKET_OBSERVER_COUNTER.fetch_add(1, Ordering::Relaxed) + 1
            )
        })
        .filter(|_| session_filter.is_some());
    if let (Some(observer_id), Some(session_id)) = (&observer_id, &session_filter) {
        state.runtime.request_ephemeral_observation(
            observer_id,
            "runtime/model_request_snapshot",
            session_id,
        );
    }

    handle_ws_connection(
        socket,
        Arc::clone(&state),
        session_filter,
        observe_model_requests,
        changes_only,
        &mut rx,
        read_scope,
    )
    .await;

    if let Some(observer_id) = observer_id {
        state.runtime.clear_ephemeral_observations(&observer_id);
    }
}

pub(super) fn websocket_event_text(
    event: &Event,
    changes_only: bool,
) -> Result<String, crate::runtime::RuntimeError> {
    if !changes_only {
        return Ok(serde_json::to_string(event)?);
    }
    if event.id.len() > 512 || event.topic.len() > 256 {
        return Err("Event invalidation metadata budget exceeded".into());
    }
    let mut payload = serde_json::Map::new();
    for key in ["context_id", "session_id"] {
        if let Some(value) = event.payload.get(key).and_then(serde_json::Value::as_str) {
            if value.len() > 512 {
                return Err("Event invalidation scope budget exceeded".into());
            }
            payload.insert(key.into(), json!(value));
        }
    }
    if event.topic == "runtime/terminal_changed" {
        for key in [
            "terminal_id",
            "principal_id",
            "root_turn_id",
            "scope_ref",
            "kind",
        ] {
            if let Some(value) = event.payload.get(key).and_then(serde_json::Value::as_str) {
                if value.len() > 512 {
                    return Err("Terminal invalidation metadata budget exceeded".into());
                }
                payload.insert(key.into(), json!(value));
            }
        }
    }
    Ok(serde_json::to_string(
        &json!({"id":event.id,"sequence":event.sequence,"topic":event.topic,"payload":payload}),
    )?)
}

pub(super) async fn handle_ws_connection(
    mut socket: WebSocket,
    state: Arc<AppState>,
    session_filter: Option<String>,
    observe_model_requests: bool,
    changes_only: bool,
    rx: &mut broadcast::Receiver<Event>,
    mut read_scope: session_lanes_http::ReadScope,
) {
    // Subscribe before reading the durable state. Events committed during the
    // snapshot query remain queued in `rx`, so the client sees a consistent
    // snapshot followed by its incremental suffix instead of losing the
    // transition that raced with reconnect.
    if let Some(session_id) = session_filter.as_deref().filter(|_| {
        !changes_only
            && !matches!(
                read_scope.selected,
                Some(crate::lane::TimelineScope::Lane { .. })
            )
    }) {
        match model_attempt_snapshot_event(&state.runtime, session_id, None, 100).await {
            Ok(mut snapshot) => {
                if read_scope.selected.is_some() {
                    if let Some(attempts) = snapshot
                        .payload
                        .get_mut("attempts")
                        .and_then(serde_json::Value::as_array_mut)
                    {
                        let previous = std::mem::take(attempts);
                        for attempt in previous {
                            if let Some(root) = attempt
                                .get("root_turn_id")
                                .and_then(serde_json::Value::as_str)
                            {
                                match read_scope.root(&state.runtime, root).await {
                                    Ok(true) => attempts.push(attempt),
                                    Ok(false) => {}
                                    Err(_) => return,
                                }
                            }
                        }
                    }
                }
                if let Ok(json_str) = serde_json::to_string(&snapshot) {
                    if socket.send(WsMessage::Text(json_str)).await.is_err() {
                        return;
                    }
                }
            }
            Err(error) => {
                tracing::warn!(event_code = "web.model_attempt_snapshot.rebuild_failed", session_id, %error, "Failed to rebuild the Model Attempt WebSocket snapshot");
            }
        }
    }

    let mut heartbeat = tokio::time::interval(DASHBOARD_WEBSOCKET_HEARTBEAT_INTERVAL);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    // Forward EventBus broadcasts to WebSocket while maintaining the connection heartbeat.
    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                // Browser WebSocket implementations answer protocol Pings with
                // Pongs automatically. Besides keeping intermediaries from
                // expiring an otherwise idle Dashboard, a failed send closes
                // the server task so the client can reconnect promptly.
                if socket.send(WsMessage::Ping(Vec::new())).await.is_err() {
                    break;
                }
            }
            // Receive new Events from the broadcast channel and push them to the browser in real time.
            broadcast_msg = rx.recv() => {
                match broadcast_msg {
                    Ok(ev) => {
                        if changes_only && matches!(ev.topic.as_str(), "runtime/model_stream" | "runtime/model_request_snapshot" | "runtime/model_attempt_snapshot") { continue; }
                        if ev.topic == "runtime/model_request_snapshot" && !observe_model_requests {
                            continue;
                        }
                        if let Some(ref expected_session) = session_filter {
                            let event_session = ev
                                .payload
                                .get("session_id")
                                .and_then(|value| value.as_str());
                            if event_session != Some(expected_session.as_str()) {
                                continue;
                            }
                        }
                        match read_scope.event(&state.runtime,&ev).await {Ok(true)=>{if read_scope.authorized(&state).await.is_err(){break;}},Ok(false)=>continue,Err(_)=>break}
                        match websocket_event_text(&ev,changes_only) {
                            Ok(json_str) => if socket.send(WsMessage::Text(json_str)).await.is_err() { break; },
                            Err(error) => {tracing::warn!(%error,event_code="web.websocket.metadata_budget_exceeded","Closing invalidation stream for current-state resynchronization");break;}
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        // Continuing would render a syntactically valid but incomplete
                        // model draft. Drop the connection so the client discards all
                        // transient text and reconnects to the durable snapshot.
                    tracing::warn!(event_code = "web.websocket.events_lagged", skipped, "Dashboard WebSocket lost Events; closing the connection for resynchronization");
                        break;
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        break;
                    }
                }
            }
            // Receive browser messages only for keepalive or diagnostics.
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(WsMessage::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {} // Ignore normal heartbeats and messages.
                }
            }
        }
    }
}

pub(super) async fn model_attempt_snapshot_event(
    runtime: &MorphzRuntime,
    session_id: &str,
    cursor: Option<&str>,
    limit: usize,
) -> Result<Event, crate::runtime::RuntimeError> {
    let session = runtime
        .get_session(session_id)
        .await?
        .ok_or_else(|| format!("Session '{session_id}' does not exist"))?;
    let page = runtime
        .active_attempt_page(&session.context_id, session_id, cursor, limit)
        .await?;
    let active_activation_ids = page
        .items
        .iter()
        .map(|row| row.id.clone())
        .collect::<HashSet<_>>();
    let mut events = Vec::new();
    for row in page.items {
        let Some(payload) = row.payload else {
            continue;
        };
        let payload = payload
            .as_object()
            .ok_or("active model state has an invalid payload")?
            .clone();
        let timestamp = chrono::DateTime::parse_from_rfc3339(
            row.timestamp
                .as_deref()
                .ok_or("active model state omitted its timestamp")?,
        )?
        .with_timezone(&chrono::Utc);
        events.push(Event {
            id: format!("model-state-{}", row.id),
            sequence: None,
            timestamp,
            actor: "Runtime".into(),
            event_type: "runtime_control".into(),
            topic: "runtime/model_attempt_state".into(),
            payload,
        });
    }
    let attempts = fold_active_model_attempts(events, &active_activation_ids);
    Ok(Event::new(
        format!(
            "model_attempt_snapshot_{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ),
        "Runtime-Web".to_string(),
        "runtime_ephemeral".to_string(),
        "runtime/model_attempt_snapshot".to_string(),
        [
            ("context_id".to_string(), json!(session.context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempts".to_string(), json!(attempts)),
            ("activation_ids".to_string(), json!(active_activation_ids)),
            ("has_more".to_string(), json!(page.has_more)),
            ("next_cursor".to_string(), json!(page.next_cursor)),
            (
                "complete".to_string(),
                json!(!page.has_more && cursor.is_none()),
            ),
        ]
        .into_iter()
        .collect(),
    ))
}

pub(super) fn fold_active_model_attempts(
    events: Vec<Event>,
    active_activation_ids: &HashSet<String>,
) -> Vec<serde_json::Value> {
    let mut latest = HashMap::<String, Event>::new();
    for event in events {
        let Some(attempt_id) = event
            .payload
            .get("attempt_id")
            .and_then(serde_json::Value::as_str)
        else {
            continue;
        };
        latest.insert(attempt_id.to_string(), event);
    }
    let mut attempts = latest
        .into_values()
        .filter(|event| {
            !event
                .payload
                .get("terminal")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false)
                && event
                    .payload
                    .get("activation_id")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|id| active_activation_ids.contains(id))
        })
        .map(|event| {
            json!({
                "attempt_id": event.payload.get("attempt_id"),
                "activation_id": event.payload.get("activation_id"),
                "thread_id": event.payload.get("thread_id"),
                "root_turn_id": event.payload.get("root_turn_id"),
                "thread_kind": event.payload.get("thread_kind"),
                "objective_id": event.payload.get("objective_id"),
                "state": event.payload.get("state"),
                "continuation_pending": event.payload.get("continuation_pending"),
                "detail": event.payload.get("detail"),
                "timestamp": event.timestamp,
            })
        })
        .collect::<Vec<_>>();
    attempts.sort_by(|left, right| {
        left.get("timestamp")
            .and_then(serde_json::Value::as_str)
            .cmp(&right.get("timestamp").and_then(serde_json::Value::as_str))
    });
    attempts
}
