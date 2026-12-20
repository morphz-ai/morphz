use super::*;

pub(super) async fn handle_provision_browser_edge(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Json(command): Json<crate::sdk::ProvisionBrowserEdge>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .provision_browser_edge(&principal.principal_id, &session_id, command)
        .await
    {
        Ok(binding) => Json(binding).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_browser_edge_wakeups(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    #[cfg(feature = "remote-store")] permit: Option<
        axum::Extension<Arc<crate::memory::remote::host_lifecycle::RequestPermit>>,
    >,
) -> Response {
    use axum::response::sse::{Event, KeepAlive, Sse};
    use tokio::sync::broadcast::error::RecvError;
    let token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let receiver = match state.sdk.subscribe_browser_edge_jobs(&node_id, token).await {
        Ok(receiver) => receiver,
        Err(error) => return sdk_error_response(error),
    };
    #[cfg(feature = "remote-store")]
    if let Some(axum::Extension(permit)) = &permit {
        let _ = permit.pause_empty_edge_poll();
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(14 * 60);
    let changes = futures_util::stream::unfold(
        (node_id, receiver, true),
        move |(node, mut receiver, first)| {
            #[cfg(feature = "remote-store")]
            let permit = permit.clone();
            async move {
                if !first {
                    loop {
                        let receive =
                            async { tokio::time::timeout_at(deadline, receiver.recv()).await };
                        #[cfg(feature = "remote-store")]
                        let next = if let Some(axum::Extension(permit)) = &permit {
                            tokio::select! {
                                value = receive => value,
                                () = permit.wait_for_parking() => return None,
                            }
                        } else {
                            receive.await
                        };
                        #[cfg(not(feature = "remote-store"))]
                        let next = receive.await;
                        match next {
                            Ok(Ok(id)) if id != node && id != "*" => continue,
                            Ok(Ok(_)) | Ok(Err(RecvError::Lagged(_))) => break,
                            Ok(Err(RecvError::Closed)) | Err(_) => return None,
                        }
                    }
                }
                Some((
                    Ok::<_, std::convert::Infallible>(Event::default().event("ready").data("1")),
                    (node, receiver, false),
                ))
            }
        },
    );
    Sse::new(changes)
        .keep_alive(KeepAlive::default())
        .into_response()
}

pub(super) async fn handle_list_execution_targets(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<InventoryHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let request = crate::memory::RuntimeInventoryQuery {
        kind: crate::memory::RuntimeInventoryKind::Targets,
        principal_id: principal.principal_id.clone(),
        context_id: None,
        thread_id: query.thread_id,
        target_id: query.target_id,
        scope: None,
        scope_id: None,
        active_only: query.active_only,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50),
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_operator_inventory_page(request).await {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_register_execution_target(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(registration): Json<ExecutionTargetRegistration>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .register_execution_target(&principal.principal_id, registration)
        .await
    {
        Ok(target) => (StatusCode::CREATED, Json(target)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_inspect_execution_target(
    State(state): State<Arc<AppState>>,
    Path(target_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .inspect_execution_target(&principal.principal_id, &target_id)
        .await
    {
        Ok(target) => Json(target).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_mutate_execution_target(
    State(state): State<Arc<AppState>>,
    Path(target_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<MutateExecutionTargetRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .set_execution_target_status(
            &principal.principal_id,
            &target_id,
            request.expected_revision,
            request.status,
        )
        .await
    {
        Ok(target) => Json(target).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_authorize_execution_target(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<AuthorizeExecutionTargetCommand>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .authorize_execution_target(&principal.principal_id, command)
        .await
    {
        Ok(authorization) => (StatusCode::CREATED, Json(authorization)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_list_execution_target_authorizations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<TargetAuthorizationQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .list_execution_target_authorizations(
            &principal.principal_id,
            query.target_id,
            query.active_only,
        )
        .await
    {
        Ok(authorizations) => Json(json!({ "authorizations": authorizations })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_revoke_execution_target_authorization(
    State(state): State<Arc<AppState>>,
    Path(authorization_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<RevokeTargetAuthorizationRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("revoked explicitly by the current Principal");
    match state
        .sdk
        .revoke_execution_target_authorization(
            &principal.principal_id,
            &authorization_id,
            request.expected_revision,
            reason,
        )
        .await
    {
        Ok(authorization) => Json(authorization).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_list_capability_leases(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<InventoryHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let request = crate::memory::RuntimeInventoryQuery {
        kind: crate::memory::RuntimeInventoryKind::Leases,
        principal_id: principal.principal_id.clone(),
        context_id: None,
        thread_id: query.thread_id,
        target_id: query.target_id,
        scope: query.scope,
        scope_id: None,
        active_only: query.active_only,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50),
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_operator_inventory_page(request).await {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_revoke_capability_lease(
    State(state): State<Arc<AppState>>,
    Path(lease_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<RevokeCapabilityLeaseRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("revoked explicitly by the current Principal");
    match state
        .sdk
        .revoke_capability_lease(
            &principal.principal_id,
            &lease_id,
            request.expected_revision,
            reason,
        )
        .await
    {
        Ok(lease) => Json(lease).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_restrict_capability_lease(
    State(state): State<Arc<AppState>>,
    Path(lease_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<RestrictCapabilityLeaseRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .restrict_capability_lease(
            &principal.principal_id,
            &lease_id,
            request.expected_revision,
            CapabilityLeaseRestriction {
                requested: request.requested,
                expires_at: request.expires_at,
            },
        )
        .await
    {
        Ok(lease) => Json(lease).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_create_node_pairing_code(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<CreateNodePairingCodeCommand>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .create_node_pairing_code(&principal.principal_id, command)
        .await
    {
        Ok(pairing) => (StatusCode::CREATED, Json(pairing)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_pair_execution_node(
    State(state): State<Arc<AppState>>,
    Json(command): Json<PairExecutionNodeCommand>,
) -> impl IntoResponse {
    // The one-shot, short-lived pairing code is the authority for this route.
    // Requiring the Dashboard bearer token here would prevent a new device
    // from pairing before it owns a device credential.
    match state.sdk.pair_execution_node(command).await {
        Ok(paired) => (StatusCode::CREATED, Json(paired)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_create_execution_node_challenge(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
) -> impl IntoResponse {
    // A challenge has no authority by itself. Only a valid signature from the
    // paired device key can exchange it for a short-lived connection token.
    match state
        .sdk
        .create_execution_node_identity_challenge(&node_id)
        .await
    {
        Ok(challenge) => Json(challenge).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_connect_execution_node(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    Json(command): Json<ConnectExecutionNodeCommand>,
) -> impl IntoResponse {
    match state.sdk.connect_execution_node(&node_id, command).await {
        Ok(connection) => Json(connection).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_rotate_execution_node_key(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    Json(command): Json<RotateExecutionNodeKeyCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .rotate_execution_node_key(&node_id, device_token, command)
        .await
    {
        Ok(node) => Json(node).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_list_execution_nodes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<InventoryHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let request = crate::memory::RuntimeInventoryQuery {
        kind: crate::memory::RuntimeInventoryKind::Nodes,
        principal_id: principal.principal_id.clone(),
        context_id: None,
        thread_id: query.thread_id,
        target_id: query.target_id,
        scope: None,
        scope_id: None,
        active_only: query.active_only,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50),
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_operator_inventory_page(request).await {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_revoke_execution_node(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<RevokeExecutionNodeRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .revoke_execution_node(&principal.principal_id, &node_id, request.expected_revision)
        .await
    {
        Ok(node) => Json(node).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_heartbeat_execution_node(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    Json(command): Json<ExecutionNodeHeartbeatCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .heartbeat_execution_node(&node_id, device_token, command)
        .await
    {
        Ok(node) => Json(node).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_claim_edge_command(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<EdgeClaimQuery>,
    #[cfg(feature = "remote-store")] permit: Option<
        axum::Extension<Arc<crate::memory::remote::host_lifecycle::RequestPermit>>,
    >,
    Json(command): Json<ClaimEdgeCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token.to_string(),
        Err(response) => return response,
    };
    let wait = std::time::Duration::from_secs(query.wait_seconds.unwrap_or(20).min(25));
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        #[cfg(feature = "remote-store")]
        if let Some(axum::Extension(permit)) = &permit {
            if !permit.resume_edge_poll() {
                return crate::memory::remote::host_lifecycle::parking_response();
            }
        }
        match state
            .sdk
            .claim_edge_command(&node_id, &device_token, command.clone())
            .await
        {
            Ok(Some(job)) => return Json(json!({ "job": job })).into_response(),
            Ok(None) if tokio::time::Instant::now() < deadline => {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                // Local producers wake this immediately. Five seconds is the
                // durable/cross-process fallback, replacing the previous 250ms
                // write-poll loop without weakening crash recovery.
                let changed = state
                    .runtime
                    .wait_for_edge_command_change(remaining.min(std::time::Duration::from_secs(5)));
                #[cfg(feature = "remote-store")]
                if let Some(axum::Extension(permit)) = &permit {
                    if !permit.pause_empty_edge_poll() {
                        changed.await;
                        continue;
                    }
                    tokio::select! {
                        () = changed => {},
                        () = permit.wait_for_parking() => {
                            return crate::memory::remote::host_lifecycle::parking_response();
                        }
                    }
                    continue;
                }
                changed.await;
            }
            Ok(None) => return StatusCode::NO_CONTENT.into_response(),
            Err(error) => return sdk_error_response(error),
        }
    }
}

pub(super) async fn handle_heartbeat_edge_command(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<HeartbeatEdgeCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .heartbeat_edge_command(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_finish_edge_command(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<FinishEdgeCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .finish_edge_command(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_escalate_edge_command_approval(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<EscalateEdgeCommandApproval>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .escalate_edge_command_approval(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_materialize_edge_command_secrets(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<crate::sdk::MaterializeEdgeCommandSecretsCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => {
            let mut response = response;
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
                .headers_mut()
                .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
            return response;
        }
    };
    let mut response = match state
        .sdk
        .materialize_edge_command_secrets(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(materialized) => Json(materialized).into_response(),
        Err(error) => sdk_error_response(error),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

pub(super) async fn handle_reserve_edge_background_execution(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<ReserveEdgeBackgroundExecutionCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .reserve_edge_background_execution(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(lease) => Json(lease).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_heartbeat_edge_background_execution(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id, task_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(command): Json<HeartbeatEdgeBackgroundExecutionCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .heartbeat_edge_background_execution(&node_id, device_token, &job_id, &task_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_finish_edge_background_execution(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id, task_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(command): Json<FinishEdgeBackgroundExecutionCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .finish_edge_background_execution(&node_id, device_token, &job_id, &task_id, command)
        .await
    {
        Ok(committed) => Json(json!({ "committed": committed })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_cancel_edge_background_execution(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id, task_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(command): Json<CancelEdgeBackgroundExecutionCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .cancel_edge_background_execution(&node_id, device_token, &job_id, &task_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_append_edge_command_output(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<AppendEdgeOutputCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .append_edge_command_output(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(chunk) => Json(chunk).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_download_edge_artifact(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<EdgeArtifactDownloadQuery>,
) -> Response {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let claim_token = match edge_claim_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let (_, channel) = match state
        .sdk
        .authorize_edge_artifact_channel(
            &node_id,
            device_token,
            &job_id,
            claim_token,
            EdgeArtifactDataDirection::RuntimeToEdge,
        )
        .await
    {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    let path = state
        .runtime
        .artifact_transfer_stages()
        .stage_path(&job_id, ArtifactTransferStageKind::RuntimeSource);
    let metadata = match tokio::fs::metadata(&path).await {
        Ok(metadata) if metadata.is_file() => metadata,
        Ok(_) => {
            return error_response(StatusCode::CONFLICT, "Artifact stage is not a regular file")
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return error_response(StatusCode::NOT_FOUND, "Artifact stage does not exist")
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    if channel
        .size_bytes
        .is_some_and(|expected| expected != metadata.len())
    {
        return error_response(
            StatusCode::CONFLICT,
            "Artifact stage size does not match the frozen channel",
        );
    }
    if query.offset > metadata.len() {
        return error_response(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "Artifact download offset exceeds the frozen size",
        );
    }
    let mut file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    use tokio::io::AsyncSeekExt as _;
    if let Err(error) = file.seek(std::io::SeekFrom::Start(query.offset)).await {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let stream = futures_util::stream::try_unfold(file, |mut file| async move {
        use tokio::io::AsyncReadExt as _;
        let mut buffer = vec![0_u8; 128 * 1024];
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            Ok::<_, std::io::Error>(None)
        } else {
            buffer.truncate(count);
            Ok(Some((axum::body::Bytes::from(buffer), file)))
        }
    });
    let mut response = Body::from_stream(stream).into_response();
    if let Ok(value) =
        header::HeaderValue::from_str(&metadata.len().saturating_sub(query.offset).to_string())
    {
        response.headers_mut().insert(header::CONTENT_LENGTH, value);
    }
    if let Ok(value) = header::HeaderValue::from_str(&query.offset.to_string()) {
        response.headers_mut().insert(
            header::HeaderName::from_static("x-morphz-artifact-offset"),
            value,
        );
    }
    if let Ok(value) = header::HeaderValue::from_str(&metadata.len().to_string()) {
        response.headers_mut().insert(
            header::HeaderName::from_static("x-morphz-artifact-total-size"),
            value,
        );
    }
    if query.offset > 0 {
        *response.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    if let Some(digest) = channel.expected_digest {
        if let Ok(value) = header::HeaderValue::from_str(&digest) {
            response.headers_mut().insert(
                header::HeaderName::from_static("x-morphz-content-digest"),
                value,
            );
        }
    }
    response
}

pub(super) async fn handle_inspect_edge_artifact_upload(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let claim_token = match edge_claim_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    if let Err(error) = state
        .sdk
        .authorize_edge_artifact_channel(
            &node_id,
            device_token,
            &job_id,
            claim_token,
            EdgeArtifactDataDirection::EdgeToRuntime,
        )
        .await
    {
        return sdk_error_response(error);
    }
    let final_path = state
        .runtime
        .artifact_transfer_stages()
        .stage_path(&job_id, ArtifactTransferStageKind::EdgeUpload);
    let partial_path = final_path.with_extension("partial");
    let (path, completed) = if tokio::fs::try_exists(&final_path).await.unwrap_or(false) {
        (final_path, true)
    } else {
        (partial_path, false)
    };
    let size_bytes = tokio::fs::metadata(path)
        .await
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    Json(json!({
        "job_id": job_id,
        "offset": size_bytes,
        "completed": completed,
    }))
    .into_response()
}

pub(super) async fn handle_upload_edge_artifact(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let claim_token = match edge_claim_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let (_, channel) = match state
        .sdk
        .authorize_edge_artifact_channel(
            &node_id,
            device_token,
            &job_id,
            claim_token,
            EdgeArtifactDataDirection::EdgeToRuntime,
        )
        .await
    {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    let requested_offset = match required_u64_header(&headers, "x-morphz-artifact-offset") {
        Ok(value) => value,
        Err(response) => return response,
    };
    let claimed_total = match required_u64_header(&headers, "x-morphz-artifact-total-size") {
        Ok(value) => value,
        Err(response) => return response,
    };
    let claimed_digest = match headers
        .get("x-morphz-content-digest")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
    {
        Some(value) => value,
        None => return error_response(StatusCode::BAD_REQUEST, "missing Artifact digest"),
    };
    if channel
        .size_bytes
        .is_some_and(|expected| expected != claimed_total)
        || channel
            .max_size_bytes
            .is_some_and(|max_size| claimed_total > max_size)
        || channel
            .expected_digest
            .as_deref()
            .is_some_and(|expected| expected != claimed_digest)
    {
        if channel
            .max_size_bytes
            .is_some_and(|max_size| claimed_total > max_size)
        {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Artifact upload exceeds the allowed file size limit",
            );
        }
        return error_response(
            StatusCode::CONFLICT,
            "upload declaration does not match the frozen channel",
        );
    }
    let final_path = match state
        .runtime
        .artifact_transfer_stages()
        .prepare_stage_path(&job_id, ArtifactTransferStageKind::EdgeUpload)
        .await
    {
        Ok(path) => path,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let partial_path = final_path.with_extension("partial");
    if tokio::fs::try_exists(&final_path).await.unwrap_or(false) {
        let metadata = match tokio::fs::metadata(&final_path).await {
            Ok(metadata) => metadata,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        return Json(json!({
            "job_id": job_id,
            "content_digest": claimed_digest,
            "size_bytes": metadata.len()
        }))
        .into_response();
    }
    let current_offset = tokio::fs::metadata(&partial_path)
        .await
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    if requested_offset != current_offset {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": {
                    "code": "conflict",
                    "message": "Artifact upload offset conflict",
                },
                "expected_offset": current_offset,
            })),
        )
            .into_response();
    }
    let mut hasher = Sha256::new();
    if current_offset > 0 {
        let mut prefix = match tokio::fs::File::open(&partial_path).await {
            Ok(prefix) => prefix,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        use tokio::io::AsyncReadExt as _;
        let mut buffer = vec![0_u8; 128 * 1024];
        loop {
            let count = match prefix.read(&mut buffer).await {
                Ok(count) => count,
                Err(error) => {
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            };
            if count == 0 {
                break;
            }
            hasher.update(&buffer[..count]);
        }
    }
    let mut file = match tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&partial_path)
        .await
    {
        Ok(file) => file,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let mut stream = body.into_data_stream();
    let mut size_bytes = current_offset;
    use tokio::io::AsyncWriteExt as _;
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(error) => {
                // Keep the flushed prefix. The Edge client asks for the
                // authoritative offset and resumes instead of restarting.
                let _ = file.flush().await;
                return error_response(StatusCode::BAD_REQUEST, error.to_string());
            }
        };
        size_bytes = size_bytes.saturating_add(chunk.len() as u64);
        if size_bytes > claimed_total
            || channel
                .size_bytes
                .is_some_and(|expected| size_bytes > expected)
            || channel
                .max_size_bytes
                .is_some_and(|max_size| size_bytes > max_size)
        {
            drop(file);
            let _ = tokio::fs::remove_file(&partial_path).await;
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Artifact upload exceeds the frozen size",
            );
        }
        hasher.update(&chunk);
        if let Err(error) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(&partial_path).await;
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
    }
    if size_bytes != claimed_total {
        let _ = file.flush().await;
        return error_response(
            StatusCode::CONFLICT,
            "Artifact upload has not reached the declared size",
        );
    }
    let digest = format!("sha256:{:x}", hasher.finalize());
    if channel
        .expected_digest
        .as_deref()
        .is_some_and(|expected| expected != digest)
        || channel
            .size_bytes
            .is_some_and(|expected| expected != size_bytes)
    {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return error_response(
            StatusCode::CONFLICT,
            "Artifact upload digest or size does not match the frozen channel",
        );
    }
    if digest != claimed_digest {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return error_response(
            StatusCode::CONFLICT,
            "Artifact upload digest does not match the declaration",
        );
    }
    if let Err(error) = file.sync_all().await {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    drop(file);
    if let Err(error) = tokio::fs::rename(&partial_path, &final_path).await {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    Json(json!({
        "job_id": job_id,
        "content_digest": digest,
        "size_bytes": size_bytes
    }))
    .into_response()
}

// Axum handlers use `Response` directly as their rejection type throughout this boundary.
#[allow(clippy::result_large_err)]
pub(super) fn required_u64_header(
    headers: &HeaderMap,
    name: &'static str,
) -> Result<u64, Response> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                format!("missing or invalid Header: {name}"),
            )
        })
}

pub(super) async fn handle_list_edge_command_output(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<EdgeOutputQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .list_edge_command_output(
            &job_id,
            query.after_sequence.unwrap_or(0),
            query.limit.unwrap_or(200),
        )
        .await
    {
        Ok(chunks) => Json(json!({ "chunks": chunks })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_list_execution_jobs(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ExecutionJobHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .list_execution_jobs(
            &principal.principal_id,
            ExecutionJobQuery {
                cursor: query.cursor,
                context_id: query.context_id,
                session_id: query.session_id,
                thread_id: query.thread_id,
                thread_ids: Vec::new(),
                root_turn_ids: Vec::new(),
                target_id: query.target_id,
                status: query.status,
                include_terminal: query.include_terminal,
                newest_first: query.newest_first,
                limit: query.limit,
            },
        )
        .await
    {
        Ok(page) => Json(json!({"jobs":page.items,"has_more":page.has_more,"next_cursor":page.next_cursor,"metadata_only":true})).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_submit_artifact_transfer(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<SubmitArtifactTransferCommand>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .submit_artifact_transfer(&principal.principal_id, command)
        .await
    {
        Ok(execution) => (StatusCode::ACCEPTED, Json(execution)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_inspect_artifact_transfer(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .inspect_execution_job(&principal.principal_id, &job_id)
        .await
    {
        Ok(job) if job.tool_name == crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME => {
            Json(job).into_response()
        }
        Ok(_) => error_response(
            StatusCode::BAD_REQUEST,
            "Execution Job is not an Artifact Transfer",
        ),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_artifact_transfer_output(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .artifact_transfer_output(&principal.principal_id, &job_id)
        .await
    {
        Ok(output) => Json(output).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_inspect_execution_job(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .inspect_execution_job(&principal.principal_id, &job_id)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_execution_workspace_file(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Json(command): Json<crate::runtime::ExecutionWorkspaceRead>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .read_execution_workspace_file(&principal.principal_id, &job_id, command)
        .await
    {
        Ok(file) => ([(header::CACHE_CONTROL, "no-store")], Json(file)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

fn percent_encode_header_value(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn ascii_fallback_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "download".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

pub(super) async fn handle_read_session_target_file(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Json(command): Json<crate::runtime::SessionTargetFileRead>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    use crate::runtime::{FileDeliveryMode, SessionTargetFileDelivery};
    let local_open_target_id = headers
        .get("x-morphz-local-open-target")
        .and_then(|h| h.to_str().ok());
    let file = match state
        .sdk
        .deliver_session_target_file(
            &principal.principal_id,
            &session_id,
            command,
            local_open_target_id,
            match headers.get("x-morphz-file-delivery") {
                None => FileDeliveryMode::Buffered,
                Some(value) if value == "stream" => FileDeliveryMode::Stream,
                Some(value) if value == "location" => FileDeliveryMode::LocationOnly,
                _ => return error_response(StatusCode::BAD_REQUEST, "Unknown file delivery mode"),
            },
        )
        .await
    {
        Ok(SessionTargetFileDelivery::Bytes(file)) => file.map_body(axum::body::Body::from),
        Ok(SessionTargetFileDelivery::Stream(file)) => {
            file.into_chunks().map_body(axum::body::Body::from_stream)
        }
        Ok(SessionTargetFileDelivery::Location(location)) => {
            return (
                [
                    (header::CACHE_CONTROL, "private, no-store"),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                ],
                Json(location),
            )
                .into_response();
        }
        Err(error) => return sdk_error_response(error),
    };

    let encoded_name = percent_encode_header_value(&file.name);
    let ascii_name = ascii_fallback_filename(&file.name);
    let content_disposition =
        format!("attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{encoded_name}");
    let mut response = (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
            (
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static("default-src 'none'"),
            ),
        ],
        file.bytes,
    )
        .into_response();

    let headers_mut = response.headers_mut();
    headers_mut.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from(file.size_bytes as u64),
    );
    if let Ok(v) = HeaderValue::from_str(&content_disposition) {
        headers_mut.insert(header::CONTENT_DISPOSITION, v);
    }
    for (name, value) in [
        ("x-morphz-file-name", encoded_name),
        (
            "x-morphz-file-path",
            percent_encode_header_value(&file.resolved_path),
        ),
        (
            "x-morphz-file-target-id",
            percent_encode_header_value(&file.target_id),
        ),
        (
            "x-morphz-file-target-name",
            percent_encode_header_value(&file.target_name),
        ),
        ("x-morphz-file-sha256", file.sha256),
        ("x-morphz-file-size", file.size_bytes.to_string()),
        (
            "x-morphz-file-media-type",
            percent_encode_header_value(&file.media_type),
        ),
    ] {
        if let Ok(v) = HeaderValue::from_str(&value) {
            headers_mut.insert(header::HeaderName::from_static(name), v);
        }
    }
    response
}

pub(super) async fn handle_execution_job_result(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .inspect_execution_job_result(&principal.principal_id, &job_id)
        .await
    {
        Ok(event) => Json(json!({ "job_id": job_id, "event": event })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_cancel_execution_job(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<CancelExecutionJobRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .cancel_execution_job(
            &principal.principal_id,
            &job_id,
            request.expected_revision,
            request.reason.as_deref(),
        )
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

// The error is an axum `Response` because this short-circuits a handler with a
// ready-to-send reply. Boxing it would add an allocation on the rejection path
// without changing anything a caller does with it.
#[allow(clippy::result_large_err)]
pub(super) fn node_device_token(headers: &HeaderMap) -> Result<&str, Response> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            error_response(
                StatusCode::UNAUTHORIZED,
                "Edge Node requires Authorization: Bearer <device-token>",
            )
        })?;
    Ok(token)
}
