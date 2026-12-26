use super::*;

pub(super) async fn handle_install_harness_package(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<InstallHarnessPackageRequest>,
) -> Response {
    // This is a control-plane operation, NOT an Agent tool. A gateway or an
    // asserted end-user identity cannot install executable cognitive programs.
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .install_harness_source(&request.source, request.artifact_hash.as_deref())
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_list_harness_packages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    Json(json!({"harnesses":state.sdk.list_harnesses(), "retained_harnesses":state.sdk.retained_harnesses()})).into_response()
}

pub(super) async fn handle_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let mut status = state.sdk.runtime_status();
    if !is_direct_operator_authorized(&state, &headers) {
        let principal = match request_principal(&state, &headers, None) {
            Ok(principal) => principal,
            Err(error) => return sdk_error_response(error),
        };
        status.principal_id = principal.principal_id;
    }
    match state.runtime.inference_model_options().await {
        Ok(options) => {
            status.models = options.iter().map(|option| option.id.clone()).collect();
            status.model_options = options;
        }
        Err(error) => {
            status.models.clear();
            status.model_catalog_error = Some(error.to_string());
        }
    }
    Json(DashboardStatusResponse {
        runtime: status,
        api_contract_version: "1",
        sdk_contract_version: crate::sdk::SDK_CONTRACT_VERSION,
        identity_mode: state.identity.mode,
        identity_provider_id: state.identity.provider_id.clone(),
    })
    .into_response()
}

pub(super) async fn handle_prometheus_metrics(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(state.runtime.prometheus_metrics()))
        .expect("Prometheus metrics response must be valid")
}

pub(super) async fn handle_recent_turn_traces(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ObservabilityQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let limit = query.limit.unwrap_or(50).clamp(1, 512);
    let turns = state.runtime.observability().recent_turns(limit);
    Json(json!({
        "turns": turns,
        "retention": "process_local_bounded",
        "limit": limit,
    }))
    .into_response()
}

pub(super) async fn handle_turn_trace(
    State(state): State<Arc<AppState>>,
    Path(root_turn_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.observability().turn(&root_turn_id) {
        Some(turn) => Json(turn).into_response(),
        None => error_response(
            StatusCode::NOT_FOUND,
            format!("No retained observability timeline exists for turn '{root_turn_id}'"),
        ),
    }
}

pub(super) async fn handle_get_system_prompt(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let inspection = match crate::orchestrator::orchestrator::production_system_prompt_inspection()
    {
        Ok(inspection) => inspection,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error),
    };
    let bytes = inspection.content.as_bytes();
    let sha256 = format!("sha256:{:x}", Sha256::digest(bytes));
    Json(json!({
        "profile": inspection.profile,
        "content": inspection.content,
        "sha256": sha256,
        "bytes": bytes.len(),
        "chars": inspection.content.chars().count(),
        "stable": true,
    }))
    .into_response()
}

pub(super) async fn handle_list_approvals(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<PendingApprovalQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if query.session_id.is_none() && (query.thread_id.is_some() || query.root_ids.is_some()) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Approval Thread or roots require their Session",
        );
    }
    if let Some(session_id) = query.session_id {
        let Some(context_id) = query.context_id else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Approval Session requires its Context",
            );
        };
        let root_ids = match query
            .root_ids
            .map(|raw| serde_json::from_str::<Vec<String>>(&raw))
            .transpose()
        {
            Ok(ids) => ids.unwrap_or_default(),
            Err(_) => return error_response(StatusCode::BAD_REQUEST, "Invalid Approval roots"),
        };
        let scope = crate::memory::approval_page::ExecutionApprovalScope {
            context_id,
            session_id,
            thread_id: query.thread_id,
            root_ids,
            human_only: query.human_only,
        };
        if let Err(error) = scope.cursor(query.cursor.as_deref()) {
            return error_response(StatusCode::BAD_REQUEST, error.to_string());
        }
        return match state
            .runtime
            .execution_pending_approvals_page(
                &scope,
                query.cursor.as_deref(),
                query.limit.unwrap_or(50),
            )
            .await
        {
            Ok(page) => Json(json!(page)).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    if let Err(error) =
        crate::memory::approval_page::pending_key(query.cursor.as_deref(), query.human_only)
    {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state
        .runtime
        .admin_pending_approvals_page(
            query.cursor.as_deref(),
            query.limit.unwrap_or(50),
            query.human_only,
        )
        .await
    {
        Ok(page) => Json(json!(page)).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_pending_approval(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.get_pending_approval(&id).await {
        Ok(Some(approval)) => Json(json!(approval)).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Approval is no longer pending"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_decide_approval(
    State(state): State<Arc<AppState>>,
    Path(approval_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<DecideApprovalRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let rationale = request
        .rationale
        .unwrap_or_else(|| "the user decided through the Morphz approval channel".to_string());
    let reusable_scope = match request.decision {
        crate::runtime::SessionApprovalChoice::AllowThread => {
            Some(crate::memory::CapabilityLeaseScope::Thread)
        }
        crate::runtime::SessionApprovalChoice::AllowObjective => {
            Some(crate::memory::CapabilityLeaseScope::Objective)
        }
        crate::runtime::SessionApprovalChoice::AllowSession => {
            Some(crate::memory::CapabilityLeaseScope::Session)
        }
        crate::runtime::SessionApprovalChoice::AllowPrincipal => {
            Some(crate::memory::CapabilityLeaseScope::Principal)
        }
        crate::runtime::SessionApprovalChoice::AllowOnce
        | crate::runtime::SessionApprovalChoice::Deny => None,
    };
    if request.app_interaction
        && !matches!(
            reusable_scope,
            Some(
                crate::memory::CapabilityLeaseScope::Thread
                    | crate::memory::CapabilityLeaseScope::Principal
            )
        )
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "App interaction requires a task or principal grant",
        );
    }
    if let Some(scope) = reusable_scope {
        return match state
            .runtime
            .allow_scoped_approval(&approval_id, scope, rationale, request.app_interaction)
            .await
        {
            Ok(()) => Json(json!({
                "approval_id": approval_id,
                "accepted": true,
                "scope": scope.as_str(),
            }))
            .into_response(),
            Err(error) => error_response(StatusCode::CONFLICT, error),
        };
    }
    let decision = match request.decision {
        crate::runtime::SessionApprovalChoice::AllowOnce => ApprovalDecision::AllowOnce {
            rationale,
            risk_tags: vec!["human-approved".to_string()],
        },
        crate::runtime::SessionApprovalChoice::Deny => ApprovalDecision::Deny {
            rationale,
            risk_tags: vec!["human-denied".to_string()],
        },
        _ => unreachable!("reusable scopes handled above"),
    };
    match state.runtime.decide_approval(&approval_id, decision).await {
        Ok(()) => Json(json!({ "approval_id": approval_id, "accepted": true })).into_response(),
        Err(error) => error_response(StatusCode::NOT_FOUND, error),
    }
}

pub(super) async fn handle_list_agents(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SessionListQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    runtime_directory_response(
        &state,
        query,
        crate::memory::RuntimeDirectoryKind::Agents,
        None,
    )
    .await
}

pub(super) async fn handle_list_custom(
    State(state): State<Arc<AppState>>,
    Path(agent_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<CustomQuery>,
) -> axum::response::Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .list_custom_as_operator(
            &agent_id,
            query.principal_scope.as_deref(),
            query.cursor.as_deref(),
            query.limit.unwrap_or(32),
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_custom(
    State(state): State<Arc<AppState>>,
    Path((agent_id, namespace)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<CustomQuery>,
) -> axum::response::Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let key = crate::context::CustomKey {
        agent_id,
        namespace,
        principal_scope: query.principal_scope,
    };
    let result = match query.revision {
        Some(revision) => {
            state
                .sdk
                .get_custom_revision_as_operator(&key, revision)
                .await
        }
        None => state.sdk.get_custom_as_operator(&key).await,
    };
    match result {
        Ok(Some(record)) => Json(record).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Custom entry does not exist"),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_put_custom(
    State(state): State<Arc<AppState>>,
    Path((agent_id, namespace)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<CustomQuery>,
    Json(command): Json<crate::context::PutCustomCommand>,
) -> axum::response::Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if command.key.agent_id != agent_id
        || command.key.namespace != namespace
        || command.key.principal_scope != query.principal_scope
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Custom route/query must match command key",
        );
    }
    // The credential grants Runtime operator authority; request text does not
    // nominate an actor. Private principal_scope is a target, never auth proof.
    match state
        .sdk
        .put_custom_as_operator(command, "http-operator")
        .await
    {
        Ok(mutation) => {
            let status = match &mutation {
                crate::context::CustomMutation::Committed { .. } => StatusCode::OK,
                crate::context::CustomMutation::Conflict { .. } => StatusCode::CONFLICT,
                crate::context::CustomMutation::NotFound => StatusCode::NOT_FOUND,
            };
            (status, Json(mutation)).into_response()
        }
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_thread_custom(
    State(state): State<Arc<AppState>>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> axum::response::Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.get_thread_custom_as_operator(&thread_id).await {
        Ok(Some(manifest)) => Json(manifest).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Thread Custom has not been bound"),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_agent_provider_bindings(
    State(state): State<Arc<AppState>>,
    Path(agent_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.agent_provider_bindings(&agent_id).await {
        Ok(bindings) => Json(bindings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_set_agent_provider_policy(
    State(state): State<Arc<AppState>>,
    Path(agent_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<PutAgentProviderPolicyRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .set_agent_provider_policy(
            &agent_id,
            request.mode,
            &request.accounts,
            request.expected_revision,
        )
        .await
    {
        Ok(policy) => Json(policy).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_bind_agent_provider_account(
    State(state): State<Arc<AppState>>,
    Path((agent_id, account_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .bind_agent_provider_account(&agent_id, &account_id)
        .await
    {
        Ok(bindings) => Json(bindings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_unbind_agent_provider_account(
    State(state): State<Arc<AppState>>,
    Path((agent_id, account_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .unbind_agent_provider_account(&agent_id, &account_id)
        .await
    {
        Ok(bindings) => Json(bindings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_create_agent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateAgentRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let agent_id = request.id.unwrap_or_else(|| api_id("agent"));
    let context_id = request.root_context_id.unwrap_or_else(|| api_id("context"));
    let session_id = request
        .initial_session_id
        .unwrap_or_else(|| api_id("session"));
    for (kind, id) in [
        ("agent_id", agent_id.as_str()),
        ("root_context_id", context_id.as_str()),
        ("initial_session_id", session_id.as_str()),
    ] {
        if let Err(error) = validate_identifier(kind, id) {
            return error_response(StatusCode::BAD_REQUEST, error);
        }
    }
    let bundle = match state
        .runtime
        .create_agent_bundle(
            NewAgent {
                id: agent_id.clone(),
                title: bounded_title(request.title, "New Agent"),
                root_context_id: context_id.clone(),
            },
            NewCognitiveContext {
                id: context_id.clone(),
                agent_id: agent_id.clone(),
                title: bounded_title(request.root_context_title, "Root Context"),
            },
            NewSession {
                id: session_id,
                agent_id,
                context_id,
                parent_session_id: None,
                title: bounded_title(request.initial_session_title, "Initial Session"),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
    {
        Ok(bundle) => bundle,
        Err(error) => return error_response(StatusCode::CONFLICT, error.to_string()),
    };
    if let Err(error) = state
        .sdk
        .bind_existing_session(principal, &bundle.initial_session.id)
        .await
    {
        return sdk_error_response(error);
    }
    (StatusCode::CREATED, Json(bundle)).into_response()
}

pub(super) async fn handle_list_sessions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SessionListQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    // Operator read authority stays distinct from Principal participation.
    let principal_id = if is_operator_authorized(&state, &headers) {
        None
    } else {
        match request_principal(&state, &headers, None) {
            Ok(principal) => Some(principal.principal_id),
            Err(error) => return sdk_error_response(error),
        }
    };
    runtime_directory_response(
        &state,
        query,
        crate::memory::RuntimeDirectoryKind::Sessions,
        principal_id,
    )
    .await
}

pub(super) async fn handle_search_operator_principals(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<PrincipalDirectoryQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let query_text = query.query.trim();
    if query_text.chars().count() > 200 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Principal search term exceeds 200 characters",
        );
    }
    if query
        .cursor
        .as_deref()
        .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 512)
    {
        return error_response(StatusCode::BAD_REQUEST, "invalid Principal cursor");
    }
    match state
        .runtime
        .search_principals(
            query_text,
            query.cursor.as_deref(),
            query.limit.unwrap_or(20).clamp(1, 100),
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_list_operator_principal_sessions(
    State(state): State<Arc<AppState>>,
    Path(principal_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<OperatorPrincipalSessionsQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) = validate_principal_id(&principal_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    runtime_directory_response(
        &state,
        SessionListQuery {
            include_archived: query.include_archived,
            cursor: query.cursor,
            limit: query.limit,
            context_id: query.context_id,
            agent_id: query.agent_id,
            ids: query.ids,
        },
        crate::memory::RuntimeDirectoryKind::Sessions,
        Some(principal_id),
    )
    .await
}

pub(super) async fn handle_list_contexts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SessionListQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    runtime_directory_response(
        &state,
        query,
        crate::memory::RuntimeDirectoryKind::Contexts,
        None,
    )
    .await
}

pub(super) async fn handle_get_context_working_set(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.get_context(&context_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Context does not exist"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    let active_session_id = match query.session_id {
        Some(session_id) => match state.runtime.get_session(&session_id).await {
            Ok(Some(session))
                if session.context_id == context_id && session.status == SessionStatus::Active =>
            {
                session.id
            }
            Ok(_) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "session_id does not belong to the target Context, or the Session is archived",
                )
            }
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        },
        None => match state
            .runtime
            .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
                kind: crate::memory::RuntimeDirectoryKind::Sessions,
                context_id: Some(context_id.clone()),
                include_archived: false,
                limit: 1,
                ..Default::default()
            })
            .await
        {
            Ok(page) => match page.sessions.into_iter().next() {
                Some(session) => session.id,
                None => {
                    return error_response(StatusCode::CONFLICT, "Context has no active Session")
                }
            },
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        },
    };
    match state
        .runtime
        .context_encoding(&context_id, &active_session_id)
        .await
    {
        Ok(context) => Json(json!({
            "context_id": context_id,
            "active_session_id": active_session_id,
            "working_set": context.session_working_set,
            "session_directory": context.sessions,
            "active_activations": context.active_activations,
            "pressure": context.pressure,
            "context_version": context.state.version,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_context_activations(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ProductPageHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let page = crate::memory::product_page::ReadPage::new(
        serde_json::to_string(&("activations", &context_id, query.auth.session_id.as_deref()))
            .expect("typed scope"),
        query.cursor.clone(),
        query.limit.unwrap_or(100),
    );
    if let Err(error) = page.key() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.get_context(&context_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Context does not exist"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    match state.runtime.active_activation_page(&context_id, query.auth.session_id.as_deref(), query.cursor.as_deref(), query.limit.unwrap_or(100)).await {
        Ok(activations) => Json(json!({
            "context_id": context_id,
            "activations": activations.items, "has_more":activations.has_more, "next_cursor":activations.next_cursor,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_get_context_overview(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ContextOverviewHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .context_overview(
            &context_id,
            ContextOverviewQuery {
                active_session_id: query.session_id,
                include_scheduler_summary: query.include_scheduler_summary,
            },
        )
        .await
    {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_runtime_overview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<RuntimeOverviewHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .runtime_overview(RuntimeOverviewQuery {
            include_archived: query.include_archived,
            context_limit: query.context_limit,
            sessions_per_context: query.sessions_per_context,
            context_id: query.context_id,
        })
        .await
    {
        Ok(overview) => Json(overview).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_model_usage(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ModelUsageHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .model_usage(
            &context_id,
            ModelUsageQuery {
                session_id: query.session_id,
                before_sequence: query.before_sequence,
                limit: query.limit,
            },
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_group_member_page(
    State(state): State<Arc<AppState>>,
    Path((context_id, group_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<GroupMemberHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        crate::memory::group_page::GroupMemberCursor::decode(query.cursor.as_deref())
    {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state
        .runtime
        .scheduler_group_member_page(
            &context_id,
            &group_id,
            query.cursor,
            query.limit.unwrap_or(64),
            query.expected_revision,
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => {
            let status = if error.to_string().contains("revision conflict") {
                StatusCode::CONFLICT
            } else if error.to_string().contains("does not exist") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            error_response(status, error.to_string())
        }
    }
}

pub(super) async fn handle_get_scheduler_snapshot(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<SchedulerSnapshotHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    use crate::memory::activity_page::{ActivityCollection as K, ActivityPageQuery as Q};
    for (collection, cursor, include_terminal) in [
        (K::Threads, query.thread_cursor.clone(), false),
        (
            K::Objectives,
            query.objective_cursor.clone(),
            query.include_terminal,
        ),
        (
            K::Schedules,
            query.schedule_cursor.clone(),
            query.include_terminal,
        ),
    ] {
        if (Q {
            context_id: context_id.clone(),
            collection,
            cursor,
            include_terminal,
            limit: query.limit.unwrap_or(200),
            metadata_only: !query.include_job_details.unwrap_or(true),
        })
        .key()
        .is_err()
        {
            return error_response(StatusCode::BAD_REQUEST, "invalid activity cursor or scope");
        }
    }
    match state
        .sdk
        .scheduler_snapshot(
            &context_id,
            SchedulerQuery {
                include_job_details: query.include_job_details.unwrap_or(true),
                thread_cursor: query.thread_cursor,
                objective_cursor: query.objective_cursor,
                schedule_cursor: query.schedule_cursor,
                collection: query.collection,
                include_terminal: query.include_terminal,
                history_only: query.history_only,
                history_cursor: query.history_cursor,
                thread_kind: query.thread_kind,
                limit: query.limit.unwrap_or(200),
            },
        )
        .await
    {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) if error.to_string().contains("does not exist") => {
            error_response(StatusCode::NOT_FOUND, error.to_string())
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_list_attention_acknowledgements(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AttentionAcknowledgementsQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .attention_acknowledgements_page(
            &context_id,
            query.after_sequence,
            query.limit.unwrap_or(250),
        )
        .await
    {
        Ok(page) => Json(json!({
            "context_id": context_id,
            "acknowledgements": page.acknowledgements,
            "latest_sequence": page.latest_sequence,
            "has_more": page.has_more,
        }))
        .into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_acknowledge_attention(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<AcknowledgeAttentionRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .acknowledge_attention(
            &context_id,
            AcknowledgeAttentionCommand {
                key: request.key,
                source_kind: request.source_kind,
                source_id: request.source_id,
                source_revision: request.source_revision,
                rationale: request.rationale,
            },
        )
        .await
    {
        Ok(acknowledgement) => Json(acknowledgement).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_thread_cache_usage(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .runtime()
        .thread_cache_usage(&context_id, &thread_id)
        .await
    {
        Ok(usage) => Json(usage).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

pub(super) async fn handle_thread_inspection_page(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<crate::memory::inspection_page::ThreadInspectionQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if query.key(&thread_id).is_err() {
        return (
            StatusCode::BAD_REQUEST,
            "invalid inspection cursor or scope",
        )
            .into_response();
    }
    match state
        .sdk
        .runtime()
        .thread_inspection_page(&context_id, &thread_id, query)
        .await
    {
        Ok(Some(page)) => Json(page).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
    }
}

pub(super) async fn handle_get_thread_detail(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<ThreadDetailHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if query.metadata_only {
        return match state
            .sdk
            .runtime()
            .thread_detail_metadata(&context_id, &thread_id)
            .await
        {
            Ok(Some(detail)) => Json(detail).into_response(),
            Ok(None) => StatusCode::NOT_FOUND.into_response(),
            Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
        };
    }
    match state.sdk.thread_detail(&context_id, &thread_id).await {
        Ok(detail) => Json(detail).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_control_thread(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ControlThreadRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user controlled the Thread through the Dashboard");
    match state
        .sdk
        .control_thread(
            &context_id,
            &thread_id,
            request.expected_revision,
            request.action,
            reason,
        )
        .await
    {
        Ok(ThreadMutation::Updated(thread)) => Json(json!({
            "updated": true,
            "thread": thread,
        }))
        .into_response(),
        Ok(ThreadMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Thread revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ThreadMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Thread does not exist")
        }
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_thread_evaluation_policy(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .thread_evaluation_policy_as_operator(&context_id, &thread_id)
        .await
    {
        Ok(Some(policy)) => Json(policy).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Thread does not exist"),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_set_thread_evaluation_policy(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<SetThreadEvaluationPolicyRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.set_thread_evaluation_policy_as_operator(
        &context_id, &thread_id, request.expected_revision,
        crate::model_selection::ModelSelection {
            model: request.model_alias,
            reasoning_effort: request.reasoning_effort,
        },
    ).await {
        Ok(ThreadMutation::Updated(thread)) => Json(json!({"updated": true, "thread": thread})).into_response(),
        Ok(ThreadMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({"error": "Thread revision or lifecycle conflict; read the current policy", "current": current})),
        ).into_response(),
        Ok(ThreadMutation::NotFound) => error_response(StatusCode::NOT_FOUND, "Thread does not exist"),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_supersede_thread(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<SupersedeThreadRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user revised the Thread through the Dashboard");
    match state
        .sdk
        .supersede_thread(
            &context_id,
            &thread_id,
            request.expected_revision,
            &request.intent,
            reason,
        )
        .await
    {
        Ok(ThreadMutation::Updated(thread)) => Json(json!({
            "updated": true,
            "thread": thread,
        }))
        .into_response(),
        Ok(ThreadMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Thread revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ThreadMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Thread does not exist")
        }
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_query_event_history(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<EventHistoryHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .query_event_history(EventHistoryQuery {
            context_id,
            session_id: query.session_id,
            principal_id: query.principal_id,
            thread_id: query.thread_id,
            activation_id: query.activation_id,
            actor: query.actor,
            event_type: query.event_type,
            topic: query.topic,
            search_query: query.query,
            after_sequence: query.after_sequence,
            before_sequence: query.before_sequence,
            start_time: query.start_time,
            end_time: query.end_time,
            limit: query.limit.unwrap_or(100),
        })
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_audit_mind_projection(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.audit_mind_projection(&context_id).await {
        Ok(audit) => Json(audit).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_mutate_schedule(
    State(state): State<Arc<AppState>>,
    Path(schedule_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<MutateScheduleRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if request.action != ScheduleControlAction::Reschedule
        && request.model_selection != Default::default()
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "model and reasoning_effort require reschedule",
        );
    }
    let mutation = match request.action {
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
        ScheduleControlAction::Cancel => {
            state
                .runtime
                .cancel_schedule(&schedule_id, request.expected_revision)
                .await
        }
    };
    match mutation {
        Ok(ScheduleMutation::Updated(schedule)) => Json(json!({
            "outcome": "updated",
            "schedule": schedule,
        }))
        .into_response(),
        Ok(ScheduleMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Schedule revision was updated by another writer",
                "outcome": "conflict",
                "schedule": current,
            })),
        )
            .into_response(),
        Ok(ScheduleMutation::Rejected { current, reason }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": reason,
                "outcome": "rejected",
                "schedule": current,
            })),
        )
            .into_response(),
        Ok(ScheduleMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Schedule does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_create_context(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateContextRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let id = request.id.unwrap_or_else(|| api_id("context"));
    if let Err(error) = validate_identifier("context_id", &id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let agent_id = request
        .agent_id
        .unwrap_or_else(|| state.default_agent_id.clone());
    if let Err(error) = validate_identifier("agent_id", &agent_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    match state.runtime.get_agent(&agent_id).await {
        Ok(Some(_)) => {}
        Ok(None) => {
            return error_response(
                StatusCode::NOT_FOUND,
                format!(
                    "Agent '{}' does not exist; call create_agent first",
                    agent_id
                ),
            )
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    let title = request
        .title
        .unwrap_or_else(|| "New Cognitive Context".to_string())
        .trim()
        .chars()
        .take(200)
        .collect::<String>();
    match state
        .sdk
        .create_context(NewCognitiveContext {
            id,
            agent_id,
            title,
        })
        .await
    {
        Ok(context) => (StatusCode::CREATED, Json(context)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_update_context(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateContextRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let title = request
        .title
        .map(|title| title.trim().chars().take(200).collect::<String>());
    if title.as_deref() == Some("") {
        return error_response(StatusCode::BAD_REQUEST, "title must not be empty");
    }
    match state
        .sdk
        .update_context(
            &context_id,
            ContextUpdate {
                title,
                status: request.status,
            },
        )
        .await
    {
        Ok(context) => Json(context).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_context_token_budget(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ContextTokenBudgetQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let model = query
        .model
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(model) = model {
        if model.len() > 256 || model.chars().any(char::is_control) {
            return error_response(StatusCode::BAD_REQUEST, "invalid model");
        }
    }
    let budget = if let Some(session_id) = query.auth.session_id.as_deref() {
        state
            .sdk
            .context_token_budget_for_session_model(&context_id, session_id, model)
            .await
    } else if model.is_some() {
        state
            .sdk
            .context_token_budget_for_model(&context_id, model)
            .await
    } else {
        state.sdk.context_token_budget(&context_id).await
    };
    match budget {
        Ok(budget) => Json(budget).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_update_context_token_budget(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateContextTokenBudgetRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if request.requested_hard_token_limit == Some(0) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "requested_hard_token_limit must be greater than 0; use null to restore automatic mode",
        );
    }
    match state
        .sdk
        .update_context_token_budget(
            &context_id,
            request.requested_hard_token_limit,
            request.expected_revision,
        )
        .await
    {
        Ok(crate::runtime::ContextTokenBudgetUpdate::Updated(budget)) => {
            Json(json!({ "outcome": "updated", "budget": budget })).into_response()
        }
        Ok(crate::runtime::ContextTokenBudgetUpdate::Conflict(budget)) => (
            StatusCode::CONFLICT,
            Json(json!({
                "outcome": "conflict",
                "error": "Context token budget was updated by another writer",
                "budget": budget,
            })),
        )
            .into_response(),
        Ok(crate::runtime::ContextTokenBudgetUpdate::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Context does not exist")
        }
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_context_capability_binding(
    State(state): State<Arc<AppState>>,
    Path((context_id, capability_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let feature = match crate::experimental::feature(&capability_id) {
        Ok(feature) => feature,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
    };
    match state.runtime.get_context(&context_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Context does not exist"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    let feature_status = match state.runtime.experimental_feature_statuses() {
        Ok(statuses) => statuses
            .into_iter()
            .find(|status| status.name == feature.name),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    match state
        .sdk
        .context_capability_binding(&context_id, feature.name)
        .await
    {
        Ok(binding) => Json(json!({
            "context_id": context_id,
            "capability_id": feature.name,
            "enabled": binding.as_ref().is_some_and(|binding| binding.enabled),
            "revision": binding.as_ref().map_or(0, |binding| binding.revision),
            "updated_at": binding.as_ref().map(|binding| binding.updated_at),
            "feature": feature_status,
        }))
        .into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_update_context_capability_binding(
    State(state): State<Arc<AppState>>,
    Path((context_id, capability_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateContextCapabilityBindingRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let feature = match crate::experimental::feature(&capability_id) {
        Ok(feature) => feature,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
    };
    match state
        .sdk
        .update_context_capability_binding(
            &context_id,
            feature.name,
            request.enabled,
            request.expected_revision,
        )
        .await
    {
        Ok(crate::runtime::ContextCapabilityBindingUpdate::Updated(binding)) => {
            Json(json!({ "outcome": "updated", "binding": binding })).into_response()
        }
        Ok(crate::runtime::ContextCapabilityBindingUpdate::Conflict(binding)) => (
            StatusCode::CONFLICT,
            Json(json!({
                "outcome": "conflict",
                "error": "Context capability binding was updated by another writer",
                "binding": binding,
            })),
        )
            .into_response(),
        Ok(crate::runtime::ContextCapabilityBindingUpdate::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Context does not exist")
        }
        Err(error) => error_response(StatusCode::CONFLICT, error.to_string()),
    }
}
