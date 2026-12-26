use super::*;

pub(super) async fn handle_session_pending_approvals(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    Query(query): Query<crate::memory::ApprovalPageRequest>,
    headers: HeaderMap,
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
        .session_pending_approvals_page(&principal.principal_id, &session_id, &query)
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_session_approval(
    State(state): State<Arc<AppState>>,
    Path((session_id, approval_id)): Path<(String, String)>,
    headers: HeaderMap,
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
        .session_approval(&principal.principal_id, &session_id, &approval_id)
        .await
    {
        Ok(approval) => Json(approval).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_session_approval_decision(
    State(state): State<Arc<AppState>>,
    Path((session_id, approval_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<crate::runtime::SessionApprovalCommand>,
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
        .decide_session_approval(&principal, &session_id, &approval_id, command)
        .await
    {
        Ok(approval) => Json(approval).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_session_terminals(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<TerminalQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(p) => p,
        Err(e) => return sdk_error_response(e),
    };
    let roots = match query
        .root_ids
        .map(|raw| serde_json::from_str::<Vec<String>>(&raw))
        .transpose()
    {
        Ok(roots)
            if roots.as_ref().is_none_or(|r| {
                r.len() <= 50 && r.iter().all(|v| !v.is_empty() && v.len() <= 500)
            }) =>
        {
            roots
        }
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "root_ids must be a bounded JSON array of exact IDs",
            )
        }
    };
    let limit = query.limit.unwrap_or(50).clamp(1, 50);
    if crate::memory::terminal::TerminalCatalogCursor::decode(query.cursor.as_deref()).is_err() {
        return error_response(StatusCode::BAD_REQUEST, "invalid terminal cursor");
    }
    if query
        .scope_ref
        .as_ref()
        .is_some_and(|v| v.len() != 64 || !v.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return error_response(StatusCode::BAD_REQUEST, "invalid terminal scope reference");
    }
    match state
        .sdk
        .session_terminals(
            &principal.principal_id,
            &session_id,
            roots,
            query.scope_ref,
            query.cursor,
            limit + 1,
        )
        .await
    {
        Ok(mut terminals) => {
            let has_more = terminals.len() > limit;
            terminals.truncate(limit);
            let next_cursor = has_more
                .then(|| {
                    terminals
                        .last()
                        .map(crate::memory::terminal::TerminalCatalogCursor::for_record)
                })
                .flatten();
            Json(json!({"terminals":terminals,"limit":limit,"has_more":has_more,"next_cursor":next_cursor})).into_response()
        }
        Err(e) => sdk_error_response(e),
    }
}

pub(super) async fn handle_session_terminal(
    State(state): State<Arc<AppState>>,
    Path((session_id, terminal_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<TerminalQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(p) => p,
        Err(e) => return sdk_error_response(e),
    };
    if query.metadata_only == Some(true) {
        return match state
            .sdk
            .session_terminal_metadata(&principal.principal_id, &session_id, &terminal_id)
            .await
        {
            Ok(terminal) => Json(json!({"terminal":terminal})).into_response(),
            Err(e) => sdk_error_response(e),
        };
    }
    match state
        .sdk
        .session_terminal(
            &principal.principal_id,
            &session_id,
            &terminal_id,
            query.scrollback.unwrap_or(0),
        )
        .await
    {
        Ok(view) => Json(view).into_response(),
        Err(e) => sdk_error_response(e),
    }
}

pub(super) async fn handle_session_terminal_command(
    State(state): State<Arc<AppState>>,
    Path((session_id, terminal_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<crate::terminal::TerminalHumanCommand>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(p) => p,
        Err(e) => return sdk_error_response(e),
    };
    match state
        .sdk
        .session_terminal_command(&principal.principal_id, &session_id, &terminal_id, command)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(e) => sdk_error_response(e),
    }
}

pub(super) async fn handle_session_terminal_open(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<crate::terminal::TerminalHumanOpen>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(p) => p,
        Err(e) => return sdk_error_response(e),
    };
    match state.sdk.session_terminal_open(&principal.principal_id,&session_id,command).await { Ok(view)=>Json(json!({"command_id":view.terminal.creation_command_id,"terminal":view.terminal,"connected":view.connected})).into_response(),Err(e)=>sdk_error_response(e) }
}

pub(super) async fn handle_create_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateSessionRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let id = request.id.unwrap_or_else(|| api_id("session"));
    if let Err(error) = validate_identifier("session_id", &id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    if let Some(parent) = request.parent_session_id.as_deref() {
        if let Err(error) = validate_identifier("parent_session_id", parent) {
            return error_response(StatusCode::BAD_REQUEST, error);
        }
    }
    match state.runtime.get_session(&id).await {
        Ok(Some(_)) => return error_response(StatusCode::CONFLICT, "Session ID already exists"),
        Ok(None) => {}
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    // Resolve deterministic identity and parent authorization before creating
    // a requested Context. Otherwise a rejected Principal provider or foreign
    // parent can leave an orphan Context even though Session creation fails.
    if let Err(error) = state.runtime.ensure_principal(principal.clone()).await {
        return error_response(StatusCode::CONFLICT, error.to_string());
    }
    if let Some(parent_session_id) = request.parent_session_id.as_deref() {
        if let Err(error) = state
            .sdk
            .get_session(&principal.principal_id, parent_session_id)
            .await
        {
            return sdk_error_response(error);
        }
    }
    // Validate only after identity and parent authorization, but before a new
    // Context is mounted. A rejected selection cannot leave a container behind.
    let evaluation = match state
        .runtime
        .validate_initial_session_evaluation(request.initial_evaluation.unwrap_or_default())
        .await
    {
        Ok(evaluation) => evaluation,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
    };
    let mount = match resolve_context_mount(&state, request.agent_id, request.mount).await {
        Ok(mount) => mount,
        Err((status, error)) => return error_response(status, error),
    };
    match state
        .sdk
        .create_session_with_options(
            principal,
            NewSession {
                id,
                agent_id: mount.agent_id,
                context_id: mount.context_id,
                parent_session_id: request.parent_session_id,
                title: bounded_title(request.title, "New Session"),
                mount_kind: mount.mount_kind,
            },
            crate::memory::InitialSessionOptions {
                evaluation,
                context_sharing: request.context_sharing.unwrap_or_default(),
            },
        )
        .await
    {
        Ok(session) => (StatusCode::CREATED, Json(session)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_session(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        Ok(session) => Json(session).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

/// Native Session authorization remains authoritative when a hosted gateway
/// moves the long-lived read-only socket away from the compute process.
pub(super) async fn handle_get_session_observation_snapshot(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ProductPageHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let authorized = match authorize_session_read(
        &state,
        &headers,
        query.auth.principal_id.as_deref(),
        &session_id,
    )
    .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    let page = crate::memory::product_page::ReadPage::new(
        serde_json::to_string(&("attempts", authorized.context_id, &session_id))
            .expect("typed scope"),
        query.cursor.clone(),
        query.limit.unwrap_or(100),
    );
    if let Err(error) = page.key() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match model_attempt_snapshot_event(
        &state.runtime,
        &session_id,
        query.cursor.as_deref(),
        query.limit.unwrap_or(100),
    )
    .await
    {
        Ok(mut snapshot) => {
            if let Err(error) = authorize_session_read(
                &state,
                &headers,
                query.auth.principal_id.as_deref(),
                &session_id,
            )
            .await
            {
                return sdk_error_response(error);
            }
            // Attempt state is not a text-prefix snapshot. A reconnecting
            // client must not append suffixes to an unknowable active draft.
            snapshot
                .payload
                .insert("draft_recovery".into(), json!("discard_until_durable"));
            ([(header::CACHE_CONTROL, "no-store")], Json(snapshot)).into_response()
        }
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Observation snapshot is unavailable: {error}"),
        ),
    }
}

/// Returns the Session selection together with deployment availability. This
/// is intentionally richer than the global target directory so cloud clients
/// can distinguish "choose one of your devices" from "install morphz-edge".
pub(super) async fn handle_get_session_execution_targets(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    let mut targets = match state
        .sdk
        .list_execution_targets(&principal.principal_id)
        .await
    {
        Ok(targets) => targets,
        Err(error) => return sdk_error_response(error),
    };
    let browser_targets = match state
        .runtime
        .list_execution_targets(crate::memory::ExecutionTargetFilter {
            owner_principal_id: Some(principal.principal_id.clone()),
            browser_session_id: Some(session_id.clone()),
            limit: Some(32),
            ..Default::default()
        })
        .await
    {
        Ok(targets) => targets,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    targets.extend(browser_targets);
    if let Some(id) = session.default_target_id.as_deref().filter(|id| {
        crate::browser_edge::is_browser_edge(id) && !targets.iter().any(|target| target.id == *id)
    }) {
        if let Ok(mut target) = state
            .sdk
            .inspect_execution_target(&principal.principal_id, id)
            .await
        {
            if crate::browser_edge::accepts_session(&target, &session_id) {
                if target.status.accepts_jobs()
                    && !target
                        .last_seen_at
                        .is_some_and(|seen| seen >= crate::browser_edge::freshness_cutoff())
                {
                    target.status = crate::memory::ExecutionTargetStatus::Offline;
                }
                targets.push(target);
            }
        }
    }

    let local_enabled = state.runtime.config().execution_targets.local_enabled;
    let selected_target_id = session.default_target_id.as_deref().filter(|id| {
        !crate::browser_edge::is_browser_edge(id) || targets.iter().any(|target| target.id == *id)
    });
    let selected_target = selected_target_id
        .and_then(|target_id| targets.iter().find(|target| target.id == target_id));
    let local_target = targets
        .iter()
        .find(|target| target.id == crate::execution_target::DEFAULT_EXECUTION_TARGET_ID);
    let user_targets = targets
        .iter()
        .filter(|target| target.kind != crate::memory::ExecutionTargetKind::InProcessLocal)
        .collect::<Vec<_>>();

    let (effective_target_id, selection_source, ready, reason) =
        if let Some(target_id) = selected_target_id {
            match selected_target {
                Some(target) if target.status.accepts_jobs() => {
                    (Some(target_id), "session", true, "ready")
                }
                Some(_) => (Some(target_id), "session", false, "selected_target_offline"),
                None => (
                    Some(target_id),
                    "session",
                    false,
                    "selected_target_unavailable",
                ),
            }
        } else if local_enabled {
            match local_target {
                Some(target) if target.status.accepts_jobs() => (
                    Some(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID),
                    "runtime_local",
                    true,
                    "ready",
                ),
                _ => (
                    Some(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID),
                    "runtime_local",
                    false,
                    "local_target_unavailable",
                ),
            }
        } else if user_targets.is_empty() {
            (None, "none", false, "execution_target_required")
        } else {
            (None, "none", false, "target_selection_required")
        };
    let onboarding_required = reason == "execution_target_required";
    let allow_unowned = personal_target_authority(&state, &headers);
    let targets = targets
        .iter()
        .map(|target| {
            let mut view = json!(target);
            view["can_rename"] = json!(crate::sdk::MorphzSdk::can_rename_target(
                target,
                &principal.principal_id,
                &session_id,
                allow_unowned,
            ));
            view
        })
        .collect::<Vec<_>>();

    Json(json!({
        "session_id": session.id,
        "selected_target_id": selected_target_id,
        "effective_target_id": effective_target_id,
        "selection_source": selection_source,
        "ready": ready,
        "reason": reason,
        "local_default_enabled": local_enabled,
        "targets": targets,
        "onboarding": {
            "required": onboarding_required,
            "client": "morphz-edge",
            "pairing_endpoint": "/api/edge/pairing-codes",
            "documentation": "docs/morphz_edge_cli.md"
        }
    }))
    .into_response()
}

fn personal_target_authority(state: &AppState, headers: &HeaderMap) -> bool {
    state.identity.mode == ServerIdentityMode::Default
        && is_direct_operator_authorized(state, headers)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RenameSessionTargetRequest {
    target_id: String,
    expected_name: Option<String>,
    name: String,
}

pub(super) async fn handle_rename_session_target(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<RenameSessionTargetRequest>,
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
        .rename_session_target(
            &principal.principal_id,
            &session_id,
            &request.target_id,
            request.expected_name.as_deref(),
            &request.name,
            personal_target_authority(&state, &headers),
        )
        .await
    {
        Ok(name) => Json(json!({ "target_id": request.target_id, "name": name })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_update_session(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateSessionRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let title = request
        .title
        .map(|title| title.trim().chars().take(200).collect::<String>());
    if title.as_deref() == Some("") {
        return error_response(StatusCode::BAD_REQUEST, "title must not be empty");
    }
    let status = request.status;
    let operator_authorized = is_operator_authorized(&state, &headers);
    let operator_policy_only = operator_authorized
        && title.is_none()
        && status.is_none()
        && (request.model_alias.is_some() || request.reasoning_effort.is_some());
    let (principal, authorized_session) = if operator_policy_only {
        (None, None)
    } else {
        let principal = match request_principal(&state, &headers, None) {
            Ok(principal) => principal,
            Err(error) => return sdk_error_response(error),
        };
        let session = match state
            .sdk
            .authorize_session(&principal.principal_id, &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
        (Some(principal), Some(session))
    };
    let model_alias = match request.model_alias {
        None => None,
        Some(model) if model.trim().is_empty() => Some(None),
        Some(model) => {
            let model = model.trim().to_string();
            let options = match state.runtime.inference_model_options().await {
                Ok(options) => options,
                Err(error) => {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("failed to read the discovered and enabled model catalog: {error}"),
                    )
                }
            };
            if !options.iter().any(|option| option.id == model) {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!("model '{model}' is not in the discovered and enabled model catalog"),
                );
            }
            Some(Some(model))
        }
    };
    let reasoning_effort = match request.reasoning_effort {
        None => None,
        Some(value) if value.trim().is_empty() => Some(None),
        Some(value) => {
            let normalized = crate::llm::ReasoningEffort::parse(&value)
                .map(|effort| effort.as_str().to_string());
            let Some(normalized) = normalized else {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "unsupported reasoning effort '{value}'; choose an explicit level: none, low, medium, high, xhigh, or max"
                    ),
                );
            };
            Some(Some(normalized))
        }
    };
    if model_alias.is_some() || reasoning_effort.is_some() {
        let existing = match authorized_session {
            Some(session) => session,
            None => match state.runtime.get_session(&session_id).await {
                Ok(Some(session)) => session,
                Ok(None) => {
                    return error_response(
                        StatusCode::NOT_FOUND,
                        format!("Session '{session_id}' does not exist"),
                    )
                }
                Err(error) => {
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            },
        };
        let effective_model = match &model_alias {
            Some(Some(model)) => model.clone(),
            Some(None) => state.runtime.model(),
            None => existing
                .model_alias
                .clone()
                .unwrap_or_else(|| state.runtime.model()),
        };
        let effective_reasoning = match &reasoning_effort {
            Some(Some(reasoning)) => Some(reasoning.as_str()),
            Some(None) => None,
            None => existing.reasoning_effort.as_deref(),
        };
        if let Some(reasoning) = effective_reasoning {
            let options = match state.runtime.inference_model_options().await {
                Ok(options) => options,
                Err(error) => {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("failed to read the discovered and enabled model catalog: {error}"),
                    )
                }
            };
            if let Some(supported) = options
                .iter()
                .find(|option| option.id == effective_model)
                .and_then(|option| option.supported_reasoning_efforts.as_ref())
            {
                if !supported.iter().any(|candidate| candidate == reasoning) {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        format!(
                            "reasoning effort '{reasoning}' is not supported by model '{effective_model}'"
                        ),
                    );
                }
            } else if reasoning == "xhigh" {
                return error_response(StatusCode::BAD_REQUEST,
                    format!("reasoning effort 'xhigh' is not declared supported by model '{effective_model}'"));
            }
        }
    }
    if operator_policy_only {
        return match state
            .sdk
            .set_session_evaluation_policy_as_operator(&session_id, model_alias, reasoning_effort)
            .await
        {
            Ok(session) => Json(session).into_response(),
            Err(error) => sdk_error_response(error),
        };
    }
    let principal = principal.expect("non-operator session update resolved principal");
    match state
        .sdk
        .update_session(
            &principal.principal_id,
            &session_id,
            SessionUpdate {
                title,
                status,
                model_alias,
                reasoning_effort,
                ..Default::default()
            },
        )
        .await
    {
        Ok(session) => Json(session).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_update_session_policy(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<UpdateSessionPolicyRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let permission_mode = match request.permission_mode {
        None => None,
        Some(SessionPermissionModePatch::Inherit) => Some(None),
        Some(SessionPermissionModePatch::RequestApproval) => {
            Some(Some(crate::permission::PermissionMode::RequestApproval))
        }
        Some(SessionPermissionModePatch::AutoReview) => {
            Some(Some(crate::permission::PermissionMode::AutoReview))
        }
        Some(SessionPermissionModePatch::FullAccess) => {
            Some(Some(crate::permission::PermissionMode::FullAccess))
        }
        Some(SessionPermissionModePatch::Custom) => return error_response(
            StatusCode::BAD_REQUEST,
            "custom permission mode requires a complete Runtime policy and is not a Session preset",
        ),
    };
    let sandbox_mode = request.sandbox_mode;
    let default_target_id = match request.default_target_id {
        None => None,
        Some(value) if value.trim().is_empty() || value.trim() == "inherit" => Some(None),
        Some(value) => Some(Some(value.trim().to_string())),
    };
    let context_sharing = request.context_sharing;
    let operator_authorized = is_operator_authorized(&state, &headers);
    if operator_authorized {
        if default_target_id.is_some() {
            let principal =
                match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
                    Ok(principal) => principal,
                    Err(error) => return sdk_error_response(error),
                };
            if let Err(error) = state
                .sdk
                .update_session(
                    &principal.principal_id,
                    &session_id,
                    SessionUpdate {
                        default_target_id: default_target_id.clone(),
                        ..Default::default()
                    },
                )
                .await
            {
                return sdk_error_response(error);
            }
        }
        if permission_mode.is_some() || sandbox_mode.is_some() || context_sharing.is_some() {
            match state.runtime.get_session(&session_id).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    return error_response(
                        StatusCode::NOT_FOUND,
                        format!("Session '{session_id}' does not exist"),
                    )
                }
                Err(error) => {
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            }
            return match state
                .runtime
                .update_session(
                    &session_id,
                    SessionUpdate {
                        permission_mode,
                        sandbox_mode: sandbox_mode.map(Some),
                        context_sharing,
                        ..Default::default()
                    },
                )
                .await
            {
                Ok(Some(session)) => Json(session).into_response(),
                Ok(None) => error_response(
                    StatusCode::NOT_FOUND,
                    format!("Session '{session_id}' does not exist"),
                ),
                Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
            };
        }
        return match state.runtime.get_session(&session_id).await {
            Ok(Some(session)) => Json(session).into_response(),
            Ok(None) => error_response(
                StatusCode::NOT_FOUND,
                format!("Session '{session_id}' does not exist"),
            ),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .update_session(
            &principal.principal_id,
            &session_id,
            SessionUpdate {
                permission_mode,
                sandbox_mode: sandbox_mode.map(Some),
                default_target_id,
                context_sharing,
                ..Default::default()
            },
        )
        .await
    {
        Ok(session) => Json(session).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_send_message(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<SendMessageRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if !request.write_roots.is_empty()
        && (state.auth_token.is_none() || !is_delegated_operator_authorized(&state, &headers))
    {
        return error_response(
            StatusCode::FORBIDDEN,
            "write_roots requires Runtime operator authority",
        );
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let session = match state
        .sdk
        .get_session(&principal.principal_id, &session_id)
        .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    if session.status == SessionStatus::Archived {
        return error_response(
            StatusCode::CONFLICT,
            "an archived Session cannot receive new messages",
        );
    }
    if request.text.trim().is_empty()
        && request.attachments.is_empty()
        && request.staged_attachment_ids.is_empty()
        && request.references.is_empty()
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "message text, attachments, and references cannot all be empty",
        );
    }
    if request.text.chars().count() > 1_000_000 {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "message text exceeds 1,000,000 characters",
        );
    }
    let mut attachment_usage = crate::model_input::ModelInputUsage::default();
    for attachment in &request.attachments {
        let encoded = attachment
            .data_base64
            .split_once(',')
            .filter(|(prefix, _)| prefix.starts_with("data:") && prefix.ends_with(";base64"))
            .map(|(_, data)| data)
            .unwrap_or(&attachment.data_base64);
        let bytes = match crate::model_input::decoded_base64_len(encoded) {
            Ok(bytes) => bytes,
            Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
        };
        if let Err(error) = attachment_usage.add(bytes) {
            return error_response(StatusCode::PAYLOAD_TOO_LARGE, error.to_string());
        }
    }
    if let Err(error) = crate::model_input::validate_model_input_usage(
        attachment_usage,
        state.runtime.config().model_input.import_limits(),
        "Dashboard message attachment import",
    ) {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, error.to_string());
    }
    let client_message_id = request
        .client_message_id
        .unwrap_or_else(|| api_id("client"));
    if let Err(error) = validate_identifier("client_message_id", &client_message_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let mut attachments = Vec::with_capacity(request.attachments.len());
    for attachment in request.attachments {
        let encoded = attachment
            .data_base64
            .split_once(',')
            .filter(|(prefix, _)| prefix.starts_with("data:") && prefix.ends_with(";base64"))
            .map(|(_, data)| data)
            .unwrap_or(&attachment.data_base64);
        let data = match base64::engine::general_purpose::STANDARD.decode(encoded) {
            Ok(data) => data,
            Err(_) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!("attachment '{}' is not valid base64 data", attachment.name),
                )
            }
        };
        attachments.push(MessageAttachmentInput {
            name: attachment.name,
            media_type: attachment.media_type,
            data,
        });
    }
    match state
        .sdk
        .send_message(
            &principal,
            SendMessageCommand {
                write_roots: request.write_roots,
                initial_posture: request.initial_posture,
                response_annotations: request.response_annotations,
                input_destination: request.input_destination,
                session_id,
                text: request.text,
                actor: "User-API".to_string(),
                client_message_id: Some(client_message_id),
                attachments,
                staged_attachment_ids: request.staged_attachment_ids,
                references: request.references,
                harness: request.harness,
                dispatch_mode: request.dispatch_mode,
                model_alias: request.model_alias,
                reasoning_effort: request.reasoning_effort,
                target_id: request.target_id,
            },
        )
        .await
    {
        Ok(receipt) => {
            let status = if receipt.duplicate {
                StatusCode::OK
            } else {
                StatusCode::ACCEPTED
            };
            let trace_id = receipt.event_id.clone();
            let mut response = (
                status,
                Json(SendMessageResponse {
                    write_lease: receipt.write_lease,
                    accepted: true,
                    duplicate: receipt.duplicate,
                    interrupted: receipt.interrupted,
                    dispatch_mode: receipt.dispatch_mode,
                    event_id: receipt.event_id,
                    client_message_id: receipt.client_message_id,
                }),
            )
                .into_response();
            if let Ok(value) = HeaderValue::from_str(&trace_id) {
                response.headers_mut().insert("x-morphz-trace-id", value);
            }
            response
        }
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_create_message_attachment_stage(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateMessageAttachmentStageRequest>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let stage_id = request
        .stage_id
        .unwrap_or_else(|| api_id("attachment-stage"));
    match state
        .sdk
        .create_message_attachment_stage(
            &principal,
            CreateMessageAttachmentStageCommand {
                session_id,
                stage_id,
                client_message_id: request.client_message_id,
                name: request.name,
                media_type: request.media_type,
                size_bytes: request.size_bytes,
                expected_sha256: request.expected_sha256,
            },
        )
        .await
    {
        Ok(stage) => Json(stage).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_list_message_attachment_stages(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<MessageAttachmentStagesQuery>,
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
        .list_message_attachment_stages(
            &principal,
            &session_id,
            query.client_message_id.as_deref(),
            query.cursor.as_deref(),
            query.limit.unwrap_or(50),
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_message_attachment_stage(
    State(state): State<Arc<AppState>>,
    Path((session_id, stage_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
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
        .inspect_message_attachment_stage(&principal, &session_id, &stage_id)
        .await
    {
        Ok(stage) => Json(stage).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_upload_message_attachment_stage(
    State(state): State<Arc<AppState>>,
    Path((session_id, stage_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    body: Body,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let offset = match required_u64_header(&headers, "x-morphz-upload-offset") {
        Ok(offset) => offset,
        Err(response) => return response,
    };
    match state
        .sdk
        .upload_message_attachment_stage(
            &principal,
            &session_id,
            &stage_id,
            offset,
            body.into_data_stream(),
        )
        .await
    {
        Ok(stage) => Json(stage).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_cancel_message_attachment_stage(
    State(state): State<Arc<AppState>>,
    Path((session_id, stage_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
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
        .cancel_message_attachment_stage(&principal, &session_id, &stage_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_retry_dialogue_turn(
    State(state): State<Arc<AppState>>,
    Path((session_id, root_turn_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<RetryDialogueTurnRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let retry_request_id = request.retry_request_id.unwrap_or_else(|| api_id("retry"));
    if let Err(error) = validate_identifier("retry_request_id", &retry_request_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    match state
        .sdk
        .retry_dialogue_turn(
            &principal,
            RetryDialogueTurnCommand {
                session_id,
                root_turn_id,
                expected_thread_revision: request.expected_thread_revision,
                expected_result_event_id: request.expected_result_event_id,
                retry_request_id,
            },
        )
        .await
    {
        Ok(receipt) => {
            let status = if receipt.duplicate {
                StatusCode::OK
            } else {
                StatusCode::ACCEPTED
            };
            (status, Json(json!(receipt))).into_response()
        }
        Err(error) => sdk_error_response(error),
    }
}

/// The authenticated caller of this connection, not the sole "owner" of a
/// Session (which can contain several Principals). Never uses operator bypass.
pub(super) async fn handle_get_session_principal(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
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
        .get_session(&principal.principal_id, &session_id)
        .await
    {
        Ok(session) => Json(json!({
            "principal_id": principal.principal_id,
            "session_id": session.id,
            "context_id": session.context_id,
            "capabilities": ["session_turn_control", "session_schedules"],
        }))
        .into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_bind_session_principal(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if state.identity.mode != ServerIdentityMode::TrustedGateway {
        return error_response(
            StatusCode::BAD_REQUEST,
            "default identity mode does not require explicitly claiming a Session",
        );
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .bind_existing_session(principal, &session_id)
        .await
    {
        Ok(session) => Json(json!({ "session": session, "bound": true })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_session_events(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<EventQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    if query.head_only {
        if query.after_sequence.is_some()
            || query.before_sequence.is_some()
            || query.root_turn_id.is_some()
            || query.attempt_id.is_some()
            || query.lane.is_some()
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "A Session head is a metadata-only append frontier",
            );
        }
        return match state.runtime.session_event_sequence(&session_id).await {
            Ok(sequence) => {
                Json(json!({"events":[],"latest_sequence":sequence,"next_before_sequence":null}))
                    .into_response()
            }
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    let limit = query.limit.unwrap_or(100).clamp(1, 1_000);
    if query.after_sequence.is_some() && query.before_sequence.is_some() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "after_sequence and before_sequence cannot be used together",
        );
    }
    let read_principal = if query.lane.is_some() {
        match session_lanes_http::principal_scope(
            &state,
            &headers,
            query.principal_id.as_deref(),
            &session_id,
        )
        .await
        {
            Ok(principal) => principal,
            Err(error) => return error,
        }
    } else {
        None
    };
    let read_scope = match session_lanes_http::ReadScope::new(
        &session_id,
        read_principal,
        query.lane.as_deref(),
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
    let mut filter = match (SessionEventsQuery {
        session_id,
        after_sequence: query.after_sequence,
        before_sequence: query.before_sequence,
        conversation_only: query.conversation_only,
        limit,
    })
    .into_filter()
    {
        Ok(filter) => filter,
        Err(error) => return sdk_error_response(error),
    };
    read_scope.filter(&mut filter);
    if let Some(root_turn_id) = query.root_turn_id {
        if root_turn_id.is_empty() || root_turn_id.len() > 512 {
            return error_response(StatusCode::BAD_REQUEST, "Invalid root Turn ID");
        }
        filter.root_turn_id = Some(root_turn_id);
    }
    if let Some(attempt_id) = query.attempt_id {
        if attempt_id.is_empty() || attempt_id.len() > 256 || filter.root_turn_id.is_none() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "An attempt ID requires a valid root Turn ID",
            );
        }
        filter.attempt_id = Some(attempt_id);
    }
    match state.runtime.query_events(filter).await {
        Ok(events) => {
            let next_before_sequence = (events.len() == limit)
                .then(|| events.first().and_then(|event| event.sequence))
                .flatten();
            let latest_sequence = events.iter().filter_map(|event| event.sequence).max();
            Json(SessionEventsResponse {
                events,
                next_before_sequence,
                latest_sequence,
            })
            .into_response()
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// The Runtime owns chronological Session presentation, while the calling
/// product remains responsible for input-root-level domain authorization.
pub(super) async fn handle_get_session_timeline(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<SessionTimelineHttpQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    let before = match (query.before_time_micros, query.before_entry_id) {
        (None, None) => None,
        (Some(visible_at_micros), Some(entry_id))
            if !entry_id.is_empty() && entry_id.len() <= 256 =>
        {
            Some(SessionTimelineCursor {
                visible_at_micros,
                entry_id,
            })
        }
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "A timeline cursor requires a valid time and entry ID",
            )
        }
    };
    let scope = match crate::lane::TimelineScope::parse_lane_query(query.lane.as_deref()) {
        Ok(scope) => scope,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error),
    };
    let principal_scope = if scope.is_some() {
        if is_operator_authorized(&state, &headers) && query.principal_id.is_none() {
            None
        } else {
            match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
                Ok(principal) => Some(principal.principal_id),
                Err(error) => return sdk_error_response(error),
            }
        }
    } else {
        None
    };
    let limit = query
        .limit
        .unwrap_or(if scope.is_some() { 20 } else { 100 })
        .clamp(
            1,
            if scope.is_some() {
                crate::lane::MAX_PAGE_ROWS
            } else {
                100
            },
        );
    if let Some(crate::lane::TimelineScope::Lane { id }) = scope.as_ref() {
        match state
            .runtime
            .session_lane(&session_id, principal_scope.as_deref(), id)
            .await
        {
            Ok(Some(_)) => {}
            Ok(None) => {
                return error_response(StatusCode::NOT_FOUND, "Lane is unavailable in this scope")
            }
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        }
    }
    let page = if let Some(scope) = scope.as_ref() {
        state
            .runtime
            .query_scoped_session_timeline(
                &session_id,
                principal_scope.as_deref(),
                scope,
                before.as_ref(),
                limit + 1,
                query.text_only,
            )
            .await
    } else if query.text_only {
        state
            .runtime
            .query_session_text_timeline(&session_id, before.as_ref(), limit + 1)
            .await
    } else {
        state
            .runtime
            .query_session_timeline(&session_id, before.as_ref(), limit + 1)
            .await
    };
    match page {
        Ok(mut entries) => {
            let mut has_earlier =
                entries.len() > limit || entries.first().is_some_and(|entry| entry.earlier_omitted);
            if entries.len() > limit {
                entries.remove(0);
            }
            if matches!(scope, Some(crate::lane::TimelineScope::Lane { .. })) {
                let mut bytes = 0_usize;
                let mut retained = 0_usize;
                for entry in entries.iter().rev() {
                    let size = match serde_json::to_vec(entry) {
                        Ok(value) => value.len(),
                        Err(error) => {
                            return error_response(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                error.to_string(),
                            )
                        }
                    };
                    if retained == 0 && size > crate::lane::MAX_PAGE_BYTES {
                        return session_lanes_http::boundary_response(
                            &crate::lane::PageBudgetBoundary {
                                entry_id: entry.entry_id.clone(),
                                event_id: entry.event.id.clone(),
                                root_turn_id: entry.root_turn_id.clone(),
                                visible_at_micros: entry.visible_at_micros,
                                display_kind: entry.display_kind.clone(),
                                attempt_id: entry.attempt_id.clone(),
                                final_event: entry.final_event,
                                content_bytes: i64::try_from(size).unwrap_or(i64::MAX),
                            },
                            query.text_only,
                        );
                    }
                    if bytes.saturating_add(size) > crate::lane::MAX_PAGE_BYTES {
                        break;
                    }
                    bytes += size;
                    retained += 1;
                }
                if retained < entries.len() {
                    has_earlier = true;
                    entries.drain(..entries.len() - retained);
                }
            }
            let next_before =
                has_earlier
                    .then(|| entries.first())
                    .flatten()
                    .map(|entry| SessionTimelineCursor {
                        visible_at_micros: entry.visible_at_micros,
                        entry_id: entry.entry_id.clone(),
                    });
            let response = SessionTimelineResponse {
                entries,
                next_before,
                text_only: query.text_only,
                lane: query.lane,
            };
            Json(response).into_response()
        }
        Err(error) => {
            if let Some(boundary) = error.downcast_ref::<crate::lane::PageBudgetBoundary>() {
                return session_lanes_http::boundary_response(boundary, query.text_only);
            }
            error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
        }
    }
}

pub(super) async fn handle_get_session_timeline_entry(
    State(state): State<Arc<AppState>>,
    Path((session_id, entry_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    if entry_id.is_empty() || entry_id.len() > 256 {
        return error_response(StatusCode::BAD_REQUEST, "Invalid timeline entry identity");
    }
    match state
        .runtime
        .session_timeline_entry(&session_id, &entry_id)
        .await
    {
        Ok(Some(entry)) => Json(json!({ "entry": entry })).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Session timeline entry not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_session_turn_source(
    State(state): State<Arc<AppState>>,
    Path((session_id, root_turn_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    if root_turn_id.is_empty() || root_turn_id.len() > 256 {
        return error_response(StatusCode::BAD_REQUEST, "Invalid execution root identity");
    }
    match state
        .runtime
        .session_root_input(&session_id, &root_turn_id)
        .await
    {
        Ok(input_event) => Json(json!({ "input_event": input_event })).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_session_event(
    State(state): State<Arc<AppState>>,
    Path((session_id, event_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    match state
        .runtime
        .query_events(crate::memory::QueryFilter {
            event_id: Some(event_id),
            session_id: Some(session_id.clone()),
            ..Default::default()
        })
        .await
    {
        Ok(events) => match events.into_iter().next() {
            Some(event) => match state.runtime.session_event_input(&session_id, &event).await {
                Ok(input_event) => {
                    Json(json!({ "event": event, "input_event": input_event })).into_response()
                }
                Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
            },
            None => error_response(StatusCode::NOT_FOUND, "Session event not found"),
        },
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// Resolve an accepted input without scanning Session history. Authorization
/// is identical to exact Event reads; a client-supplied message ID is only a
/// lookup key and never grants access to the Event or its presentation data.
#[derive(Default, serde::Deserialize)]
pub(super) struct SessionMessageRead {
    pub(super) principal_id: Option<String>,
    #[serde(default)]
    pub(super) include_write_lease: bool,
}

pub(super) async fn handle_get_session_message_by_client_id(
    State(state): State<Arc<AppState>>,
    Path((session_id, client_message_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<SessionMessageRead>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    if client_message_id.is_empty() || client_message_id.len() > 128 {
        return error_response(StatusCode::BAD_REQUEST, "Invalid client message ID");
    }
    match state
        .runtime
        .session_message_event(&session_id, &client_message_id)
        .await
    {
        Ok(Some(event)) => {
            // Recover a lost admission or revocation response without retrying
            // the input or enumerating the principal's other leases.
            let mut result = json!({ "event": &event });
            if query.include_write_lease {
                let principal =
                    match request_principal(&state, &headers, query.principal_id.as_deref()) {
                        Ok(caller) => caller,
                        Err(error) => return sdk_error_response(error),
                    };
                let Some(receipt) = crate::permission::write_roots::receipt(&event) else {
                    return error_response(StatusCode::NOT_FOUND, "Message has no directory lease");
                };
                match state
                    .runtime
                    .get_owned_capability_lease(&receipt.id, &principal.principal_id)
                    .await
                {
                    Ok(Some(lease)) if lease.session_id == session_id => {
                        result["write_lease"] = json!({
                            "id":lease.id, "revision":lease.revision, "expires_at":lease.expires_at,
                            "status":lease.status, "requested":lease.requested,
                        });
                    }
                    Ok(_) => {
                        return error_response(StatusCode::NOT_FOUND, "Directory lease not found")
                    }
                    Err(error) => {
                        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                    }
                }
            }
            Json(result).into_response()
        }
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Session message not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// Minimal Thread provenance for a member of this Session. The broader
/// Context Thread detail remains an Operator-only inspection endpoint.
pub(super) async fn handle_get_session_thread(
    State(state): State<Arc<AppState>>,
    Path((session_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .session_thread_by_id(&session_id, &thread_id)
        .await
    {
        Ok(Some(thread)) if thread.context_id == session.context_id => Json(json!({
            "snapshot": {
                "thread": {
                    "id": thread.id,
                    "session_id": thread.session_id,
                    "context_id": thread.context_id,
                    "root_turn_id": thread.root_turn_id,
                    "revision": thread.revision,
                    "initiating_principal_id": thread.initiating_principal_id,
                    "agent_id": thread.agent_id,
                    "executor_kind": thread.executor_kind,
                    "executor_id": thread.executor_id,
                    // Provenance only, not management completion/origin data.
                    "supervision": {"parent_thread_id": thread.supervision.parent_thread_id},
                }
            }
        }))
        .into_response(),
        Ok(Some(_)) | Ok(None) => error_response(StatusCode::NOT_FOUND, "Session Thread not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_session_execution_records(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ExecutionRecordsHttpQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal =
        match request_read_principal(&state, &headers, query.auth.principal_id.as_deref()) {
            Ok(value) => value,
            Err(error) => return sdk_error_response(error),
        };
    let parse_ids = |value: Option<String>| -> Result<Vec<String>, serde_json::Error> {
        value
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .map(Option::unwrap_or_default)
    };
    let (roots, threads) = match (parse_ids(query.root_turn_ids), parse_ids(query.thread_ids)) {
        (Ok(roots), Ok(threads)) => (roots, threads),
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Execution record IDs must be JSON string arrays",
            )
        }
    };
    match state
        .sdk
        .session_execution_records(
            &principal.principal_id,
            &session_id,
            crate::runtime::ExecutionRecordsQuery {
                thread_id: query.thread_id,
                thread_ids: threads,
                root_turn_ids: roots,
                include_descendants: query.include_descendants,
                metadata_only: query.metadata_only,
                headers_only: query.headers_only.unwrap_or(true),
                cursor: query.cursor,
                limit: query.limit,
            },
        )
        .await
    {
        Ok(records) => Json(records).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_session_thread_input_source(
    State(state): State<Arc<AppState>>,
    Path((session_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<ThreadInputSourceHttpQuery>,
) -> Response {
    let auth = query.auth;
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let session =
        match authorize_session_read(&state, &headers, auth.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .session_thread_input_source(&session_id, &thread_id)
        .await
    {
        Ok(Some(mut view)) if view.thread.context_id == session.context_id => {
            if matches!(
                query.delegated_source.as_deref(),
                Some("reader" | "web-search")
            ) {
                // A shared Session may have multiple readers. Only the actual
                // initiator, or the local operator, may resolve this origin.
                let initiator = if is_operator_authorized(&state, &headers)
                    && auth.principal_id.is_none()
                {
                    view.thread.initiating_principal_id.clone()
                } else {
                    match request_read_principal(&state, &headers, auth.principal_id.as_deref()) {
                        Ok(principal) => Some(principal.principal_id),
                        Err(error) => return sdk_error_response(error),
                    }
                };
                if initiator.is_some() && view.thread.initiating_principal_id == initiator {
                    match state.runtime.delegated_thread_input(&view).await {
                        Ok(Some(source)) => view.source = Some(source),
                        Ok(None) => {}
                        Err(error) => {
                            return error_response(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                error.to_string(),
                            );
                        }
                    }
                }
            }
            Json(view).into_response()
        }
        Ok(_) => error_response(StatusCode::NOT_FOUND, "Session Thread not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_session_thread_family(
    State(state): State<Arc<AppState>>,
    Path((session_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<ThreadFamilyHttpQuery>,
) -> Response {
    let runtime = state.runtime.clone();
    let read_session_id = session_id.clone();
    read_session_thread_family_response(
        &state,
        &session_id,
        &headers,
        &query,
        |context_id, limit| async move {
            runtime
                .session_thread_family(&context_id, &read_session_id, &thread_id, limit)
                .await
        },
    )
    .await
}

// This private orchestration also makes read-during-revocation deterministic
// in tests without a public hook or a race against the storage scheduler.
pub(super) async fn read_session_thread_family_response<F, Fut>(
    state: &AppState,
    session_id: &str,
    headers: &HeaderMap,
    query: &ThreadFamilyHttpQuery,
    read: F,
) -> Response
where
    F: FnOnce(String, usize) -> Fut,
    Fut: std::future::Future<
        Output = Result<Option<crate::runtime::ThreadFamily>, crate::runtime::RuntimeError>,
    >,
{
    if !is_authorized(state, headers) {
        return unauthorized_response();
    }
    let limit = query.limit.unwrap_or(64);
    if !(1..=64).contains(&limit) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Thread family limit must be between 1 and 64",
        );
    }
    let authorize = || {
        authorize_session_read(
            state,
            headers,
            query.auth.principal_id.as_deref(),
            session_id,
        )
    };
    let session = match authorize().await {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    let family = match read(session.context_id.clone(), limit).await {
        Ok(Some(family)) => family,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Session Thread not found"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    match authorize().await {
        Ok(current) if current.context_id == session.context_id => Json(family).into_response(),
        Ok(_) => error_response(
            StatusCode::CONFLICT,
            "Session scope changed during Thread family read",
        ),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_session_thread_annotations(
    State(state): State<Arc<AppState>>,
    Path((session_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .session_thread_annotations(&session.context_id, &session_id, &thread_id)
        .await
    {
        Ok(Some(projection)) => Json(projection).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Session Thread not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_session_event_attachment(
    State(state): State<Arc<AppState>>,
    Path((session_id, event_id, attachment_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    let ticket_auth = if let Some(ticket) = query.ticket.as_deref() {
        match state
            .auth_tickets
            .consume(ticket, AuthTicketPurpose::Resource)
        {
            Some(issued) => Some(issued),
            None => return unauthorized_response(),
        }
    } else {
        if !is_authorized(&state, &headers) {
            return unauthorized_response();
        }
        None
    };
    let (session, reader_principal_id) = if let Some(issued) = ticket_auth {
        if issued.is_operator {
            let reader_principal = issued
                .principal
                .map(|p| p.principal_id)
                .unwrap_or_else(|| state.sdk.default_principal().principal_id);
            match state.runtime.get_session(&session_id).await {
                Ok(Some(session)) => (session, reader_principal),
                Ok(None) => return error_response(StatusCode::NOT_FOUND, "session not found"),
                Err(error) => {
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            }
        } else {
            let Some(principal) = issued.principal else {
                return unauthorized_response();
            };
            match state
                .sdk
                .get_session(&principal.principal_id, &session_id)
                .await
            {
                Ok(session) => (session, principal.principal_id),
                Err(error) => return sdk_error_response(error),
            }
        }
    } else if is_operator_authorized(&state, &headers) && query.principal_id.is_none() {
        let reader_principal = match request_principal(&state, &headers, None) {
            Ok(principal) => principal.principal_id,
            Err(error) => return sdk_error_response(error),
        };
        match state.runtime.get_session(&session_id).await {
            Ok(Some(session)) => (session, reader_principal),
            Ok(None) => {
                return error_response(
                    StatusCode::NOT_FOUND,
                    format!("Session '{session_id}' does not exist"),
                )
            }
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        }
    } else {
        let principal =
            match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
                Ok(principal) => principal,
                Err(error) => return sdk_error_response(error),
            };
        match state
            .sdk
            .get_session(&principal.principal_id, &session_id)
            .await
        {
            Ok(session) => (session, principal.principal_id),
            Err(error) => return sdk_error_response(error),
        }
    };
    let event = match state
        .runtime
        .query_events(QueryFilter {
            event_id: Some(event_id),
            context_id: Some(session.context_id),
            session_id: Some(session.id.clone()),
            latest_k: Some(1),
            ..QueryFilter::default()
        })
        .await
    {
        Ok(events) => match events.into_iter().next() {
            Some(event) => event,
            None => {
                return error_response(StatusCode::NOT_FOUND, "attachment Event does not exist")
            }
        },
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let attachment = match crate::model_input::attachment_metadata_in_event(
        &event,
        Some(&session.id),
        Some(&reader_principal_id),
        &attachment_id,
    ) {
        Ok(attachment) => attachment,
        Err(error) => {
            let message = error.to_string();
            return if message.starts_with("READ_FORBIDDEN:") {
                error_response(StatusCode::FORBIDDEN, message)
            } else {
                error_response(
                    StatusCode::NOT_FOUND,
                    "attachment does not exist in the Event",
                )
            };
        }
    };
    let media_type = attachment
        .get("media_type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("application/octet-stream");
    if !media_type.starts_with("image/")
        && !matches!(
            media_type,
            "application/pdf" | "text/plain" | "text/markdown"
        )
    {
        return error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "attachment media type is not previewable",
        );
    }
    let loaded = match crate::model_input::read_stored_attachment(
        &state.runtime.config().background_task.artifact_dir,
        &attachment,
    )
    .await
    {
        Ok(loaded) => loaded,
        Err(error) => return error_response(StatusCode::GONE, error.to_string()),
    };
    match Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, loaded.media_type)
        .header(
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        )
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(loaded.data))
    {
        Ok(response) => response,
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_session_context(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .context_projection(&session.context_id, &session_id)
        .await
    {
        Ok(context) => Json(context).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

#[derive(Default, serde::Deserialize)]
pub(crate) struct ContextEncodingQuery {
    pub(crate) principal_id: Option<String>,
    pub(crate) posture: Option<String>,
}

pub(super) async fn handle_get_session_context_encoding(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ContextEncodingQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Some(posture) = query.posture.as_deref() {
        if !matches!(posture, "active" | "chat" | "work") {
            return error_response(
                StatusCode::BAD_REQUEST,
                format!("Invalid posture '{posture}'; expected active, chat, or work"),
            )
            .into_response();
        }
    }
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .inspect_context_encoding_for_posture(
            &session.context_id,
            &session_id,
            query.posture.as_deref(),
        )
        .await
    {
        Ok((context, encoded, posture, active_posture)) => Json(json!({
            "context_id": context.context_id,
            "session_id": context.active_session_id,
            "mind_revision": context.state.version,
            "posture": posture,
            "active_posture": active_posture,
            "encoding": encoded,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

impl SessionTurnThreadView {
    pub(crate) fn from_thread(thread: &crate::memory::ThreadRecord) -> Self {
        Self {
            thread_id: thread.id.clone(),
            session_id: thread.session_id.clone(),
            root_turn_id: thread.root_turn_id.clone(),
            revision: thread.revision,
            kind: thread.kind,
            lifecycle: thread.lifecycle,
        }
    }
}

pub(super) fn session_turn_thread_view(thread: &crate::memory::ThreadRecord) -> Value {
    serde_json::to_value(SessionTurnThreadView::from_thread(thread))
        .expect("SessionTurnThreadView is serializable")
}

pub(super) async fn handle_create_session_schedule(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<crate::sdk::SessionScheduleRequest>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .create_session_schedule(&principal.principal_id, &session_id, request)
        .await
    {
        Ok(record) => Json(record).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_session_schedule(
    State(state): State<Arc<AppState>>,
    Path((session_id, schedule_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .session_schedule(&principal.principal_id, &session_id, &schedule_id)
        .await
    {
        Ok(record) => Json(record).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_control_session_schedule(
    State(state): State<Arc<AppState>>,
    Path((session_id, schedule_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<MutateScheduleRequest>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    if let Err(error) = state
        .sdk
        .session_schedule(&principal.principal_id, &session_id, &schedule_id)
        .await
    {
        return sdk_error_response(error);
    }
    if request.action != ScheduleControlAction::Reschedule
        && request.model_selection != Default::default()
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "model and reasoning_effort require reschedule",
        );
    }
    let result = match request.action {
        ScheduleControlAction::Reschedule => {
            state
                .runtime
                .reschedule_with_model_selection(
                    &schedule_id,
                    request.expected_revision,
                    request.not_before,
                    request.interval_seconds,
                    request.model_selection,
                )
                .await
        }
        ScheduleControlAction::Pause => {
            state
                .runtime
                .pause_schedule(&schedule_id, request.expected_revision)
                .await
        }
        ScheduleControlAction::Resume => {
            state
                .runtime
                .resume_schedule(&schedule_id, request.expected_revision)
                .await
        }
        ScheduleControlAction::Cancel => {
            state
                .runtime
                .cancel_schedule(&schedule_id, request.expected_revision)
                .await
        }
    };
    match result {
        Ok(ScheduleMutation::Updated(record)) => Json(record).into_response(),
        Ok(ScheduleMutation::Conflict { current })
        | Ok(ScheduleMutation::Rejected { current, .. }) => {
            (StatusCode::CONFLICT, Json(current)).into_response()
        }
        Ok(ScheduleMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Schedule not found")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_session_turn_thread(
    State(state): State<Arc<AppState>>,
    Path((session_id, root_turn_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .session_thread(&principal.principal_id, &session_id, &root_turn_id)
        .await
    {
        Ok(thread) => match state
            .sdk
            .session_input_handoff(&principal.principal_id, &session_id, &root_turn_id)
            .await
        {
            Ok(handoff) => {
                let mut view = session_turn_thread_view(&thread);
                view["input_handoff"] = json!(handoff);
                Json(view).into_response()
            }
            Err(error) => sdk_error_response(error),
        },
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_cancel_session_turn_thread(
    State(state): State<Arc<AppState>>,
    Path((session_id, root_turn_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CancelSessionTurnRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .cancel_session_thread(
            &principal.principal_id,
            &session_id,
            &root_turn_id,
            request.expected_revision,
        )
        .await
    {
        Ok(ThreadMutation::Updated(thread)) => {
            Json(session_turn_thread_view(&thread)).into_response()
        }
        Ok(ThreadMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(session_turn_thread_view(&current)),
        )
            .into_response(),
        Ok(ThreadMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Session Thread does not exist")
        }
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_cancel_session(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let session = match state
        .sdk
        .get_session(&principal.principal_id, &session_id)
        .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    let cancelled_threads = match state
        .runtime
        .cancel_session_durable(&session_id, "Session cancelled from Dashboard")
        .await
    {
        Ok(cancelled) => cancelled,
        Err(error) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
    };
    let was_running = cancelled_threads > 0;
    let payload = vec![
        ("context_id".to_string(), json!(session.context_id)),
        ("session_id".to_string(), json!(session_id)),
        ("principal_id".to_string(), json!(principal.principal_id)),
        ("status".to_string(), json!("cancelled")),
        ("was_running".to_string(), json!(was_running)),
        (
            "text".to_string(),
            json!(if was_running {
                "Current Session execution was cancelled."
            } else {
                "The Session has no running execution; subsequent background wakeups are paused until the next user message."
            }),
        ),
    ]
    .into_iter()
    .collect();
    let event = Event::new(
        api_id("cancel"),
        "User-API".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/cancelled".to_string(),
        payload,
    );
    let _ = state.runtime.publish(event).await;
    Json(json!({ "cancelled": true, "was_running": was_running })).into_response()
}

pub(super) async fn handle_list_cognitive_versions(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<CognitiveVersionsQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let limit = query.limit.unwrap_or(32).clamp(1, 64);
    match state
        .sdk
        .list_cognitive_versions(
            &principal.principal_id,
            &session_id,
            query.before_created.as_deref(),
            query.before_event_id.as_deref(),
            limit,
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_inspect_cognitive_version(
    State(state): State<Arc<AppState>>,
    Path((session_id, event_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<CognitiveVersionInspectQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    if let Err(error) = validate_identifier("client_message_id", &query.client_message_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    if let Err(error) = validate_identifier("event_id", &event_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    match state
        .sdk
        .inspect_cognitive_version(
            &principal.principal_id,
            &session_id,
            &query.client_message_id,
            &event_id,
        )
        .await
    {
        Ok(summary) => Json(summary).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_cognitive_rewind(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<CognitiveRewindRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    if let Err(error) = validate_identifier("client_message_id", &request.client_message_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    if let Err(error) = validate_identifier("event_id", &request.event_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    if let Err(error) = validate_identifier("command_id", &request.command_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    match state
        .sdk
        .cognitive_rewind(
            &principal,
            &session_id,
            &request.client_message_id,
            &request.event_id,
            &request.command_id,
            crate::runtime::RewindOptions {
                title: request.title,
                summarize_external_material: request.summarize_external_material,
            },
        )
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}
