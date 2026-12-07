//! Thin authenticated reads over Runtime's indexed Session Lane projections.
use super::*;

/// A transport read owner. Routes are immutable native projections and cached
/// only for this bounded connection; source bodies never enter this cache.
pub(super) struct ReadScope {
    pub selected: Option<crate::lane::TimelineScope>,
    session: String,
    principal: Option<String>,
    routes: std::collections::HashMap<String, Option<crate::lane::LaneRootRoute>>,
    order: std::collections::VecDeque<String>,
    last_auth_check: Option<std::time::Instant>,
}
impl ReadScope {
    pub fn new(
        session: &str,
        principal: Option<String>,
        lane: Option<&str>,
    ) -> Result<Self, &'static str> {
        let selected = crate::lane::TimelineScope::parse_lane_query(lane)?;
        Ok(Self {
            selected,
            session: session.into(),
            principal,
            routes: Default::default(),
            order: Default::default(),
            last_auth_check: None,
        })
    }
    pub async fn authorized(&self, state: &AppState) -> Result<(), crate::runtime::RuntimeError> {
        if self.selected.is_some() {
            if let Some(principal) = &self.principal {
                state
                    .sdk
                    .authorize_session(principal, &self.session)
                    .await?;
            }
        }
        Ok(())
    }
    pub async fn authorized_for_event(
        &mut self,
        state: &AppState,
        event: &Event,
    ) -> Result<(), crate::runtime::RuntimeError> {
        const EPHEMERAL_AUTH_RECHECK_INTERVAL: std::time::Duration =
            std::time::Duration::from_secs(5);
        if self.selected.is_none() || self.principal.is_none() {
            return Ok(());
        }
        if event.topic == "runtime/model_stream"
            && self
                .last_auth_check
                .is_some_and(|checked| checked.elapsed() < EPHEMERAL_AUTH_RECHECK_INTERVAL)
        {
            return Ok(());
        }
        self.authorized(state).await?;
        self.last_auth_check = Some(std::time::Instant::now());
        Ok(())
    }
    pub async fn available(
        &self,
        runtime: &MorphzRuntime,
    ) -> Result<bool, crate::runtime::RuntimeError> {
        if let Some(crate::lane::TimelineScope::Lane { id }) = &self.selected {
            return Ok(runtime
                .session_lane(&self.session, self.principal.as_deref(), id)
                .await?
                .is_some());
        }
        Ok(true)
    }
    pub fn filter(&self, filter: &mut QueryFilter) {
        match &self.selected {
            Some(crate::lane::TimelineScope::Main) => filter.main_presentation_only = true,
            Some(crate::lane::TimelineScope::Lane { id }) => filter.lane_id = Some(id.clone()),
            None => {}
        }
    }
    pub(super) fn activity(&self, runtime: &MorphzRuntime) -> Option<serde_json::Value> {
        let Some(crate::lane::TimelineScope::Lane { id }) = &self.selected else {
            return None;
        };
        Some(json!({
            "id": id,
            "responses": runtime.session_io_lane_activity(&self.session, id, self.principal.as_deref()),
        }))
    }
    pub async fn root(
        &mut self,
        runtime: &MorphzRuntime,
        root: &str,
    ) -> Result<bool, crate::runtime::RuntimeError> {
        if self.selected.is_none() {
            return Ok(true);
        }
        if root.is_empty() || root.len() > 512 {
            return Err("Invalid stream root identity".into());
        }
        if !self.routes.contains_key(root) {
            let route = runtime.lane_root_route(&self.session, root).await?;
            self.routes.insert(root.into(), route);
            self.order.push_back(root.into());
            while self.order.len() > 512 {
                if let Some(id) = self.order.pop_front() {
                    self.routes.remove(&id);
                }
            }
        }
        let route = self.routes.get(root).and_then(Option::as_ref);
        Ok(match &self.selected {
            Some(crate::lane::TimelineScope::Main) => route.is_none_or(|route| route.main_visible),
            Some(crate::lane::TimelineScope::Lane { id }) => route.is_some_and(|route| {
                &route.lane_id == id
                    && self
                        .principal
                        .as_deref()
                        .is_none_or(|principal| principal == route.principal_id)
            }),
            None => true,
        })
    }
    pub async fn event(
        &mut self,
        runtime: &MorphzRuntime,
        event: &Event,
    ) -> Result<bool, crate::runtime::RuntimeError> {
        if self.selected.is_none() {
            return Ok(true);
        }
        let root = ["root_turn_id", "trigger_event_id", "source_turn_id"]
            .iter()
            .find_map(|key| event.payload.get(*key).and_then(serde_json::Value::as_str));
        if let Some(root) = root {
            return self.root(runtime, root).await;
        }
        if crate::event::is_input_event(event) {
            return self.root(runtime, &event.id).await;
        }
        Ok(matches!(
            self.selected,
            Some(crate::lane::TimelineScope::Main)
        ))
    }
}

#[derive(serde::Deserialize)]
pub(super) struct ListQuery {
    #[serde(flatten)]
    auth: AuthQuery,
    source_key: Option<String>,
    before_time_micros: Option<i64>,
    before_id: Option<String>,
    limit: Option<usize>,
}

pub(super) async fn principal_scope(
    state: &AppState,
    headers: &HeaderMap,
    principal: Option<&str>,
    session: &str,
) -> Result<Option<String>, Response> {
    if !is_authorized(state, headers) {
        return Err(unauthorized_response());
    }
    authorize_session_read(state, headers, principal, session)
        .await
        .map_err(sdk_error_response)?;
    if is_operator_authorized(state, headers) && principal.is_none() {
        Ok(None)
    } else {
        Ok(Some(
            request_read_principal(state, headers, principal)
                .map_err(sdk_error_response)?
                .principal_id,
        ))
    }
}

pub(super) async fn list(
    State(state): State<Arc<AppState>>,
    Path(session): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ListQuery>,
) -> Response {
    let principal = match principal_scope(
        &state,
        &headers,
        query.auth.principal_id.as_deref(),
        &session,
    )
    .await
    {
        Ok(value) => value,
        Err(error) => return error,
    };
    if let Some(source_key) = query.source_key.as_deref() {
        if source_key.is_empty() || source_key.len() > 512 {
            return error_response(StatusCode::BAD_REQUEST, "A bounded source key is required");
        }
    }
    let before = match (query.before_time_micros, query.before_id) {
        (None, None) => None,
        (Some(created_at_micros), Some(id)) if !id.is_empty() && id.len() <= 128 => {
            Some(crate::lane::LaneCursor {
                created_at_micros,
                id,
            })
        }
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "A lane cursor requires its time and identity",
            )
        }
    };
    let limit = query
        .limit
        .unwrap_or(20)
        .clamp(1, crate::lane::MAX_PAGE_ROWS);
    match state
        .runtime
        .session_lanes(
            &session,
            principal.as_deref(),
            query.source_key.as_deref(),
            before.as_ref(),
            limit + 1,
        )
        .await
    {
        Ok(mut items) => {
            let has_earlier = items.len() > limit;
            if has_earlier {
                items.pop();
            }
            let next_before =
                has_earlier
                    .then(|| items.last())
                    .flatten()
                    .map(|item| crate::lane::LaneCursor {
                        created_at_micros: item.created_at_micros,
                        id: item.id.clone(),
                    });
            Json(json!({"items":items,"next_before":next_before})).into_response()
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

#[derive(serde::Deserialize)]
pub(super) struct DetailQuery {
    #[serde(flatten)]
    auth: AuthQuery,
    #[serde(default)]
    metadata_only: bool,
}

pub(super) async fn detail(
    State(state): State<Arc<AppState>>,
    Path((session, id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<DetailQuery>,
) -> Response {
    let principal = match principal_scope(
        &state,
        &headers,
        query.auth.principal_id.as_deref(),
        &session,
    )
    .await
    {
        Ok(value) => value,
        Err(error) => return error,
    };
    if id.is_empty() || id.len() > 128 {
        return error_response(StatusCode::BAD_REQUEST, "Invalid lane identity");
    }
    let lane = match state
        .runtime
        .session_lane(&session, principal.as_deref(), &id)
        .await
    {
        Ok(Some(value)) => value,
        Ok(None) => {
            return error_response(StatusCode::NOT_FOUND, "Lane is unavailable in this scope")
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    if query.metadata_only {
        return Json(json!({"lane":lane})).into_response();
    }
    match state.runtime.session_message_event(&session, &id).await {
        Ok(Some(event)) if event.id == lane.source_event_id => {
            match crate::lane::from_event(&event) {
                Ok(Some(input)) if input.id == id && input.source.is_some() => {
                    Json(json!({"lane":lane,"source":input.source})).into_response()
                }
                _ => error_response(
                    StatusCode::CONFLICT,
                    "Lane source projection does not match its accepted input",
                ),
            }
        }
        Ok(_) => error_response(
            StatusCode::CONFLICT,
            "Lane's accepted source input is unavailable",
        ),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) fn boundary_response(
    boundary: &crate::lane::PageBudgetBoundary,
    text_only: bool,
) -> Response {
    Json(json!({"entries":[],"text_only":text_only,"next_before":{"visible_at_micros":boundary.visible_at_micros,"entry_id":boundary.entry_id},"content_boundary":{
        "entry_id":boundary.entry_id,"event_id":boundary.event_id,"root_turn_id":boundary.root_turn_id,"visible_at_micros":boundary.visible_at_micros,"display_kind":boundary.display_kind,"attempt_id":boundary.attempt_id,"final_event":boundary.final_event,"content_bytes":boundary.content_bytes,
    }})).into_response()
}
#[derive(serde::Deserialize)]
pub(super) struct MessageQuery {
    #[serde(flatten)]
    auth: AuthQuery,
    event_id: String,
    #[serde(default)]
    offset: i64,
}
pub(super) async fn message_chunk(
    State(state): State<Arc<AppState>>,
    Path((session, id, entry)): Path<(String, String, String)>,
    headers: HeaderMap,
    Query(query): Query<MessageQuery>,
) -> Response {
    let principal = match principal_scope(
        &state,
        &headers,
        query.auth.principal_id.as_deref(),
        &session,
    )
    .await
    {
        Ok(principal) => principal,
        Err(error) => return error,
    };
    if id.is_empty()
        || id.len() > 128
        || entry.is_empty()
        || entry.len() > 256
        || query.event_id.is_empty()
        || query.event_id.len() > 512
        || query.offset < 0
        || query.offset > 10_000_000
    {
        return error_response(StatusCode::BAD_REQUEST, "Invalid message content boundary");
    }
    match state
        .runtime
        .lane_message_chunk(
            &session,
            principal.as_deref(),
            &id,
            &entry,
            &query.event_id,
            query.offset,
        )
        .await
    {
        Ok(Some(chunk)) => Json(json!({"message":chunk})).into_response(),
        Ok(None) => error_response(
            StatusCode::CONFLICT,
            "This message changed; open its current content again",
        ),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}
