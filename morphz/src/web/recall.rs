use super::*;

pub(super) async fn handle_search_recall(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<RecallSearchHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let query_text = query.query.unwrap_or_default();
    if query_text.trim().is_empty() && query.start_time.is_none() && query.end_time.is_none() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "query or time range must not be empty",
        );
    }
    match state
        .runtime
        .search_recall(RecallSearchRequest {
            context_id,
            query: query_text,
            start_time: query.start_time,
            end_time: query.end_time,
            limit: query.limit.unwrap_or(20).clamp(1, 100),
            cursor: query.cursor,
            view_manifest: None,
        })
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// Search the human-facing transcript rather than the complete Event History.
///
/// Recall remains the lexical candidate engine, but this read model only
/// admits persisted messages which can actually be opened in Dialogue. Frame,
/// transaction, diagnostic, raw tool and scheduler Events never leak into the
/// result set.
pub(super) async fn handle_search_dialogue_history(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<DialogueHistorySearchHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let scope_principal = match query.principal_id.as_deref() {
        Some(principal_id) => {
            if let Err(error) = validate_principal_id(principal_id) {
                return error_response(StatusCode::BAD_REQUEST, error);
            }
            Some(principal_id.to_string())
        }
        None => None,
    };
    let query_text = query.query.trim();
    if query_text.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "query must not be empty");
    }
    let limit = query.limit.unwrap_or(30).clamp(1, 100);
    // A one-row scoped existence proof avoids searching a forbidden Context.
    let scope = state
        .runtime
        .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
            kind: crate::memory::RuntimeDirectoryKind::Sessions,
            principal_id: scope_principal.clone(),
            context_id: Some(context_id.clone()),
            include_archived: true,
            limit: 1,
            ..Default::default()
        })
        .await;
    match scope {
        Ok(page) if page.sessions.is_empty() => {
            return Json(json!({"context_id":context_id,"query":query_text,"matches":[]}))
                .into_response()
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        _ => {}
    }

    // Fetch more lexical candidates than the UI limit because Frame and
    // control-plane documents are intentionally removed below.
    let candidate_limit = limit.saturating_mul(8).clamp(limit, 500);
    let recall = match state
        .runtime
        .search_recall(RecallSearchRequest {
            context_id: context_id.clone(),
            query: query_text.to_string(),
            start_time: None,
            end_time: None,
            limit: candidate_limit,
            cursor: None,
            view_manifest: None,
        })
        .await
    {
        Ok(page) => page,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let event_hits = recall
        .matches
        .into_iter()
        .filter(|hit| hit.document_kind == crate::memory::RecallDocumentKind::Event)
        .collect::<Vec<_>>();
    if event_hits.is_empty() {
        return Json(json!({
            "context_id": context_id,
            "query": query_text,
            "matches": [],
        }))
        .into_response();
    }
    let event_ids = event_hits
        .iter()
        .map(|hit| hit.document_id.clone())
        .collect::<Vec<_>>();
    let candidate_sessions = match state
        .runtime
        .event_session_points(&context_id, &event_ids)
        .await
    {
        Ok(ids) => ids,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let mut visible_session_ids = HashSet::new();
    for ids in candidate_sessions.chunks(50) {
        let page = state
            .runtime
            .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
                kind: crate::memory::RuntimeDirectoryKind::Sessions,
                principal_id: scope_principal.clone(),
                context_id: Some(context_id.clone()),
                ids: Some(ids.to_vec()),
                include_archived: true,
                limit: 50,
                ..Default::default()
            })
            .await;
        match page {
            Ok(page) => {
                visible_session_ids.extend(page.sessions.into_iter().map(|session| session.id))
            }
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        }
    }
    if visible_session_ids.is_empty() {
        return Json(json!({"context_id":context_id,"query":query_text,"matches":[]}))
            .into_response();
    }
    let events = match state
        .runtime
        .query_events(QueryFilter {
            context_id: Some(context_id.clone()),
            session_ids: visible_session_ids.iter().cloned().collect(),
            event_ids,
            top_k: Some(event_hits.len()),
            ..QueryFilter::default()
        })
        .await
    {
        Ok(events) => events,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let events_by_id = events
        .into_iter()
        .filter(|event| {
            let event_session_id = event
                .payload
                .get("session_id")
                .and_then(|value| value.as_str());
            matches!(
                event.topic.as_str(),
                "chat/user_message"
                    | "chat/steering"
                    | "chat/reply"
                    | "runtime/dialogue_interrupted"
                    | "chat/outbound_message"
                    | "chat/session_signal"
            ) && event_session_id.is_some_and(|session_id| visible_session_ids.contains(session_id))
        })
        .map(|event| (event.id.clone(), event))
        .collect::<HashMap<_, _>>();
    let matches = event_hits
        .into_iter()
        .filter_map(|hit| {
            let event = events_by_id.get(&hit.document_id)?;
            let kind = match event.topic.as_str() {
                "chat/user_message" | "chat/steering" => "user",
                "chat/session_signal" => "coordination",
                "chat/reply" | "chat/outbound_message"
                    if event
                        .payload
                        .get("delivery_kind")
                        .and_then(|value| value.as_str())
                        == Some("thread_delivery")
                        || event
                            .payload
                            .get("thread_kind")
                            .and_then(|value| value.as_str())
                            .is_some_and(|kind| kind != "dialogue_turn")
                        || event.payload.get("objective_id").is_some() =>
                {
                    "execution_result"
                }
                _ => "agent",
            };
            Some(json!({
                "event_id": event.id,
                "sequence": event.sequence,
                "session_id": event.payload.get("session_id"),
                "topic": event.topic,
                "timestamp": event.timestamp,
                "actor": event.actor,
                "kind": kind,
                "score": hit.score,
                "retired": hit.retired,
                "preview": hit.preview,
            }))
        })
        .take(limit)
        .collect::<Vec<_>>();
    Json(json!({
        "context_id": context_id,
        "query": query_text,
        "matches": matches,
    }))
    .into_response()
}

pub(super) async fn handle_recall_frame(
    State(state): State<Arc<AppState>>,
    Path((context_id, frame_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<FrameRecallHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .runtime
        .recall_frame(FrameRecallRequest {
            context_id,
            frame_id,
            depth: query.depth.unwrap_or(0),
            direction: query.direction.unwrap_or_default(),
            include_bodies: query.include_bodies.unwrap_or(true),
            include_events: query.include_events.unwrap_or(false),
            frames_only: query.frames_only.unwrap_or(false),
            max_nodes: query.max_nodes.unwrap_or(32),
            cursor: query.cursor.filter(|cursor| !cursor.trim().is_empty()),
            view_manifest: None,
        })
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

pub(super) async fn handle_inspect_recall_index(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.inspect_recall_index(&context_id).await {
        Ok(audit) => Json(audit).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_rebuild_recall_index(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.rebuild_recall_index(&context_id).await {
        Ok(audit) => Json(audit).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_mutate_frame_lifecycle(
    State(state): State<Arc<AppState>>,
    Path((context_id, frame_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<MutateFrameLifecycleRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let action = request.action.as_str();
    let Some(session) = (match state.runtime.get_session(&request.session_id).await {
        Ok(session) => session,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }) else {
        return error_response(StatusCode::NOT_FOUND, "Session does not exist");
    };
    if session.context_id != context_id {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Session does not belong to the target Context",
        );
    }
    let reason = request
        .reason
        .unwrap_or_else(|| format!("Dashboard requested Frame action {action}"));
    let transaction = format!(
        "(context-tx (base-version {}) (reason {}) ({} {}))",
        request.expected_version,
        crate::sexpr::SExpr::Atom(reason),
        action,
        crate::sexpr::SExpr::Atom(frame_id)
    );
    match state
        .runtime
        .apply_context_transaction(&context_id, &request.session_id, &transaction)
        .await
    {
        Ok(commit) => Json(commit).into_response(),
        Err(error) => error_response(StatusCode::CONFLICT, error.to_string()),
    }
}
