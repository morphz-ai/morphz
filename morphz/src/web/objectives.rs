use super::*;
use crate::memory::DelegationRecord;
use serde::{Deserialize, Serialize};

#[derive(Serialize)]
struct DelegationHttpRecord {
    #[serde(flatten)]
    record: DelegationRecord,
    #[serde(skip_serializing_if = "Option::is_none")]
    sealed_summary: Option<crate::orchestrator::context::cognitive_version::SealedForkSummary>,
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct SealedDelegationQuery {
    #[serde(default)]
    include_result: bool,
}

async fn enrich_delegation(
    state: &AppState,
    record: DelegationRecord,
) -> DelegationHttpRecord {
    let sealed_summary = if record.context_scope == "cognitive_sealed" {
        state
            .runtime
            .sealed_fork_summary(&record)
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    DelegationHttpRecord {
        record,
        sealed_summary,
    }
}

pub(super) async fn handle_list_delegations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<DelegationHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let request = crate::memory::delegation_page::DelegationPageQuery {
        context_id: query.context_id,
        session_id: query.session_id,
        include_terminal: query.include_terminal,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50),
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.delegation_page(&request).await {
        Ok(page) => {
            let mut delegations = Vec::with_capacity(page.delegations.len());
            for record in page.delegations {
                delegations.push(enrich_delegation(&state, record).await);
            }
            Json(json!({
                "delegations": delegations,
                "has_more": page.has_more,
                "next_cursor": page.next_cursor,
                "bodies_loaded": page.bodies_loaded,
            }))
            .into_response()
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_list_objectives(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ListObjectivesQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let context_id = if is_operator_authorized(&state, &headers) {
        if let Some(session_id) = query.session_id.as_deref() {
            match state.runtime.get_session(session_id).await {
                Ok(Some(session)) => session.context_id,
                Ok(None) => return error_response(StatusCode::NOT_FOUND, "Session not found"),
                Err(error) => {
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            }
        } else {
            query
                .context_id
                .unwrap_or_else(|| state.default_context_id.clone())
        }
    } else {
        let Some(session_id) = query.session_id.as_deref() else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "A non-Operator objectives query must specify session_id",
            );
        };
        let session = match authorize_session_read(&state, &headers, None, session_id).await {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
        if let Some(requested_context) = query.context_id.as_deref() {
            if requested_context != session.context_id {
                return error_response(
                    StatusCode::FORBIDDEN,
                    "Requested context_id does not match the authorized Session",
                );
            }
        }
        session.context_id
    };
    if let Err(error) = validate_identifier("context_id", &context_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let limit = query.limit.unwrap_or(50).clamp(1, 100);
    let metadata_only = query.metadata_only.unwrap_or(true);
    match state
        .runtime
        .activity_collection_page(&crate::memory::activity_page::ActivityPageQuery {
            context_id,
            collection: crate::memory::activity_page::ActivityCollection::Objectives,
            include_terminal: query.include_terminal,
            cursor: query.cursor,
            limit,
            metadata_only,
        })
        .await
    {
        Ok(page) => Json(json!({
            "objectives": page.objectives,
            "bodies_loaded": !metadata_only,
            "has_more": page.has_more,
            "next_cursor": page.next_cursor,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_read_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    match authorize_objective_request(&state, &headers, &objective_id).await {
        Ok(objective) => Json(objective).into_response(),
        Err(response) => response,
    }
}

pub(super) async fn handle_create_objective(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let stated_objective = request.stated_objective.trim().to_string();
    if stated_objective.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "stated_objective must not be empty",
        );
    }
    if request.token_budget == Some(0) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "token_budget must be greater than 0",
        );
    }
    let coordinator = match state
        .sdk
        .get_session(&principal.principal_id, &request.coordinator_session_id)
        .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    let delivery_session_id = request
        .delivery_session_id
        .unwrap_or_else(|| coordinator.id.clone());
    let delivery = match state
        .sdk
        .get_session(&principal.principal_id, &delivery_session_id)
        .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    if delivery.context_id != coordinator.context_id || delivery.agent_id != coordinator.agent_id {
        return error_response(
            StatusCode::BAD_REQUEST,
            "coordinator and delivery Session must belong to the same Agent/Context",
        );
    }
    let objective_id = request.id.unwrap_or_else(|| api_id("objective"));
    if let Err(error) = validate_identifier("objective_id", &objective_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let source_event_id = api_id("objective_request");
    match state
        .sdk
        .create_objective(
            &principal,
            CreateObjectiveCommand {
                model_selection: request.model_selection,
                id: objective_id,
                coordinator_session_id: coordinator.id,
                delivery_session_id: Some(delivery.id),
                parent_objective_id: request.parent_objective_id,
                stated_objective,
                token_budget: request.token_budget,
                source_event_id,
                source_origin: ObjectiveRequestOrigin::Http,
                harness: request.harness,
            },
        )
        .await
    {
        Ok(result) => (StatusCode::CREATED, Json(result)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_edit_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<EditObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) = authorize_objective_request(&state, &headers, &objective_id).await {
        return error;
    }
    let stated_objective = request.stated_objective.trim();
    if stated_objective.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "stated_objective must not be empty",
        );
    }
    match state
        .runtime
        .edit_objective(&objective_id, request.expected_revision, stated_objective)
        .await
    {
        Ok(ObjectiveMutation::Updated(updated)) => Json(json!({
            "edited": true,
            "objective": updated,
        }))
        .into_response(),
        Ok(ObjectiveMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Objective revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ObjectiveMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Objective does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_resume_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ResumeObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let objective = match authorize_objective_request(&state, &headers, &objective_id).await {
        Ok(objective) => objective,
        Err(error) => return error,
    };
    if !matches!(
        objective.status,
        ObjectiveStatus::Blocked | ObjectiveStatus::Paused
    ) {
        return error_response(
            StatusCode::CONFLICT,
            format!(
                "Objective is currently '{}'; only blocked or paused Objectives can be resumed explicitly",
                objective.status.as_str()
            ),
        );
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user explicitly resumed the Objective through the Dashboard");
    match state
        .runtime
        .resume_objective(&objective_id, request.expected_revision, reason)
        .await
    {
        Ok(ObjectiveMutation::Updated(updated)) => Json(json!({
            "resumed": true,
            "objective": updated,
        }))
        .into_response(),
        Ok(ObjectiveMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Objective revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ObjectiveMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Objective does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_pause_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ResumeObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let objective = match authorize_objective_request(&state, &headers, &objective_id).await {
        Ok(objective) => objective,
        Err(error) => return error,
    };
    if objective.status != ObjectiveStatus::Active {
        return error_response(
            StatusCode::CONFLICT,
            format!(
                "Objective is currently '{}'; only active Objectives can be paused explicitly",
                objective.status.as_str()
            ),
        );
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user explicitly paused the Objective through the Dashboard");
    match state
        .runtime
        .pause_objective(&objective_id, request.expected_revision, reason)
        .await
    {
        Ok(ObjectiveMutation::Updated(updated)) => Json(json!({
            "paused": true,
            "objective": updated,
        }))
        .into_response(),
        Ok(ObjectiveMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Objective revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ObjectiveMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Objective does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// Remove an Objective from the live control plane without erasing its audit
/// history. Internally this is the `cancelled` terminal transition: it stops
/// the current evaluation and prevents the Supervisor from continuing it.
pub(super) async fn handle_delete_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ResumeObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) = authorize_objective_request(&state, &headers, &objective_id).await {
        return error;
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user deleted the Objective through the Dashboard");
    match state
        .runtime
        .cancel_objective(&objective_id, request.expected_revision, reason)
        .await
    {
        Ok(ObjectiveMutation::Updated(updated)) => Json(json!({
            "deleted": true,
            "objective_id": updated.id,
            "terminal_status": updated.status,
        }))
        .into_response(),
        Ok(ObjectiveMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Objective revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ObjectiveMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Objective does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_delegation(
    State(state): State<Arc<AppState>>,
    Path(delegation_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.get_delegation(&delegation_id).await {
        Ok(Some(delegation)) => Json(enrich_delegation(&state, delegation).await).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Delegation does not exist"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_sealed_delegation(
    State(state): State<Arc<AppState>>,
    Path(delegation_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<SealedDelegationQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let delegation = match state.runtime.get_delegation(&delegation_id).await {
        Ok(Some(delegation)) => delegation,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Delegation does not exist"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    if delegation.context_scope != "cognitive_sealed" {
        return error_response(
            StatusCode::NOT_FOUND,
            "Delegation is not a sealed cognitive fork",
        );
    }
    match state
        .runtime
        .inspect_sealed_fork(&delegation, query.include_result)
        .await
    {
        Ok(detail) => Json(detail).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_cancel_delegation(
    State(state): State<Arc<AppState>>,
    Path(delegation_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let delegation = match state.runtime.get_delegation(&delegation_id).await {
        Ok(Some(delegation)) => delegation,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Delegation does not exist"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    if matches!(
        delegation.status,
        DelegationStatus::Completed | DelegationStatus::Failed | DelegationStatus::Cancelled
    ) {
        return error_response(
            StatusCode::CONFLICT,
            format!(
                "Delegation is already terminal with status '{}' and cannot be cancelled",
                delegation.status.as_str()
            ),
        );
    }
    match state.runtime.cancel_delegation_tree(&delegation_id).await {
        Ok(cancelled) => Json(json!({
            "cancelled": true,
            "cancelled_count": cancelled.len(),
            "delegation": cancelled.iter().find(|item| item.id == delegation_id),
            "cancelled_delegations": cancelled
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}
