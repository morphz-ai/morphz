use super::*;

pub(super) async fn handle_list_managed_secrets(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SecretCatalogHttpQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let limit = query.limit.unwrap_or(50);
    if !(1..=100).contains(&limit)
        || query
            .cursor
            .as_ref()
            .is_some_and(|v| v.is_empty() || v.len() > 8192)
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid Secret page budget or cursor",
        );
    }
    let collection = query.collection.as_deref().unwrap_or("secrets");
    if !matches!(collection, "secrets" | "imports" | "backends" | "usage")
        || (collection == "imports" && query.backend.as_deref().is_none_or(str::is_empty))
        || (collection != "imports" && query.backend.is_some())
        || (collection != "secrets" && query.name.is_some())
        || (collection == "usage" && query.cursor.is_some())
    {
        return error_response(StatusCode::BAD_REQUEST, "invalid Secret collection scope");
    }
    let exact_name = match query.name.as_deref() {
        Some(name) => {
            let trimmed = name.trim();
            if let Err(error) = crate::secret_store::validate_secret_name(trimmed) {
                return error_response(StatusCode::BAD_REQUEST, error);
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    let sdk = state.sdk.clone();
    match tokio::task::spawn_blocking(move || -> crate::sdk::SdkResult<serde_json::Value> {
        let collection=query.collection.as_deref().unwrap_or("secrets");
        let mut response=json!({"collection":collection,"secrets":[],"backends":[],"import_candidates":[],"recent_usage":[],"default_value_backend":sdk.secret_backend_id(),"has_more":false,"next_cursor":null});
        match collection {
            "secrets"=>{
                if let Some(name) = exact_name.as_deref() {
                    if let Some(secret) = sdk.managed_secret_metadata(name)? {
                        response["secrets"] = json!([secret]);
                    }
                } else {
                    let page=sdk.list_managed_secrets(query.cursor.as_deref(),limit)?;
                    response["secrets"]=json!(page.items);response["has_more"]=json!(page.has_more);response["next_cursor"]=json!(page.next_cursor);
                    if query.cursor.is_none() {
                        let backends=sdk.secret_backend_descriptors(None,50)?;
                        response["backends"]=json!(backends.items);response["backends_has_more"]=json!(backends.has_more);response["backends_next_cursor"]=json!(backends.next_cursor);
                    }
                }
            }
            "backends"=>{
                let page=sdk.secret_backend_descriptors(query.cursor.as_deref(),limit)?;
                response["backends"]=json!(page.items);response["has_more"]=json!(page.has_more);response["next_cursor"]=json!(page.next_cursor);
            }
            "imports"=>{
                let page=sdk.secret_import_page(query.backend.as_deref().expect("validated backend"),query.cursor.as_deref(),limit)?;
                response["import_candidates"]=json!(page.items);response["has_more"]=json!(page.has_more);response["next_cursor"]=json!(page.next_cursor);
            }
            "usage"=>{
                response["recent_usage"]=json!(sdk.recent_secret_usage(limit)?);
                response["snapshot"]=json!({"kind":"recent_usage","limit":limit,"complete_history":false});
            }
            _=>unreachable!(),
        }
        Ok(response)
    }).await {
        Ok(Ok(response))=>Json(response).into_response(),
        Ok(Err(error))=>sdk_error_response(error),
        Err(_)=>error_response(StatusCode::INTERNAL_SERVER_ERROR,"Secret metadata worker failed"),
    }
}

pub(super) async fn handle_put_managed_secret(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<PutManagedSecretRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let PutManagedSecretRequest {
        name,
        value,
        scope_kind,
        scope_id,
        value_backend,
    } = request;
    let sdk = state.sdk.clone();
    let name = name.trim().to_string();
    let value = zeroize::Zeroizing::new(value);
    let scope_id = scope_id.map(|id| id.trim().to_string());
    match tokio::task::spawn_blocking(move || match value_backend.as_deref() {
        Some(value_backend) => sdk.put_managed_secret_with_backend(
            &name,
            value.as_str(),
            scope_kind,
            scope_id,
            value_backend,
        ),
        None => sdk.put_managed_secret(&name, value.as_str(), scope_kind, scope_id),
    })
    .await
    {
        Ok(Ok(secret)) => (StatusCode::CREATED, Json(secret)).into_response(),
        Ok(Err(error)) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Secret Store worker failed: {error}"),
        ),
    }
}

pub(super) async fn handle_import_managed_secret(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ImportManagedSecretRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let sdk = state.sdk.clone();
    let name = request.name.trim().to_string();
    let scope_id = request.scope_id.map(|id| id.trim().to_string());
    let value_backend = request.value_backend;
    match tokio::task::spawn_blocking(move || {
        sdk.import_managed_secret(&name, request.scope_kind, scope_id, &value_backend)
    })
    .await
    {
        Ok(Ok(secret)) => (StatusCode::CREATED, Json(secret)).into_response(),
        Ok(Err(error)) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Secret Store worker failed: {error}"),
        ),
    }
}

pub(super) async fn handle_secret_scope_options(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<InventoryHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let kind = query.scope_kind.as_deref().unwrap_or("runtime");
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    if kind == "runtime" {
        return Json(json!({"contexts":[],"sessions":[],"objectives":[],"execution_targets":[],"has_more":false,"next_cursor":null})).into_response();
    }
    if matches!(kind, "context" | "session") {
        let request = crate::memory::RuntimeDirectoryQuery {
            kind: if kind == "context" {
                crate::memory::RuntimeDirectoryKind::Contexts
            } else {
                crate::memory::RuntimeDirectoryKind::Sessions
            },
            context_id: if kind == "session" {
                query.context_id
            } else {
                None
            },
            principal_id: if kind == "session" {
                query.principal_id
            } else {
                None
            },
            cursor: query.cursor,
            limit,
            ..Default::default()
        };
        if let Err(error) = request.validate() {
            return error_response(StatusCode::BAD_REQUEST, error.to_string());
        }
        return match state.runtime.read_runtime_directory_page(request).await {
            Ok(page)=>Json(json!({"contexts":page.contexts,"sessions":page.sessions,"objectives":[],"execution_targets":[],"has_more":page.has_more,"next_cursor":page.next_cursor})).into_response(),
            Err(error)=>error_response(StatusCode::INTERNAL_SERVER_ERROR,error.to_string()),
        };
    }
    let principal = match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let inventory_kind = match kind {
        "objective" if query.context_id.is_some() => {
            crate::memory::RuntimeInventoryKind::Objectives
        }
        "execution_target" => crate::memory::RuntimeInventoryKind::Targets,
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Scope picker requires a supported kind and exact Context for Objectives",
            )
        }
    };
    let request = crate::memory::RuntimeInventoryQuery {
        kind: inventory_kind,
        principal_id: principal.principal_id,
        context_id: query.context_id,
        thread_id: None,
        target_id: None,
        scope: None,
        scope_id: None,
        active_only: true,
        cursor: query.cursor,
        limit,
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_operator_inventory_page(request).await {
        Ok(page)=>Json(json!({"contexts":[],"sessions":[],"objectives":page.objectives,"execution_targets":page.targets,"has_more":page.has_more,"next_cursor":page.next_cursor})).into_response(),
        Err(error)=>error_response(StatusCode::INTERNAL_SERVER_ERROR,error.to_string()),
    }
}

pub(super) async fn handle_delete_managed_secret(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let sdk = state.sdk.clone();
    match tokio::task::spawn_blocking(move || sdk.delete_managed_secret(&name)).await {
        Ok(Ok(true)) => StatusCode::NO_CONTENT.into_response(),
        Ok(Ok(false)) => error_response(StatusCode::NOT_FOUND, "managed credential does not exist"),
        Ok(Err(error)) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Secret Store worker failed: {error}"),
        ),
    }
}

pub(super) async fn handle_provider_control_snapshot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.provider_control_snapshot().await {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_discover_provider_models(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<DiscoverProviderModelsRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .discover_provider_models(request.protocol, &request.base_url, &request.api_key)
        .await
    {
        Ok(models) => Json(DiscoverProviderModelsResponse { models }).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

pub(super) async fn handle_recent_provider_attempts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ProviderAttemptsQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .recent_provider_attempts(query.limit.unwrap_or(50))
        .await
    {
        Ok(records) => Json(records).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_diagnose_model_route(
    State(state): State<Arc<AppState>>,
    Path(route_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ModelRouteDiagnosticRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .diagnose_model_route(&route_id, request.account_id.as_deref())
        .await
    {
        Ok(diagnostic) => Json(diagnostic).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_refresh_model_catalog(
    State(state): State<Arc<AppState>>,
    Path(route_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ModelRouteDiagnosticRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .refresh_model_catalog(&route_id, request.account_id.as_deref())
        .await
    {
        Ok(diagnostic) => Json(diagnostic).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_diagnose_provider_account(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ProviderAccountDiagnosticRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .diagnose_provider_account(&account_id, request.model.as_deref())
        .await
    {
        Ok(diagnostic) => Json(diagnostic).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_provider_subscription_usage(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.provider_subscription_usage(&account_id).await {
        Ok(usage) => Json(usage).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_refresh_provider_account_catalog(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ProviderAccountDiagnosticRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .refresh_provider_account_catalog(&account_id, request.model.as_deref())
        .await
    {
        Ok(diagnostic) => Json(diagnostic).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_put_provider_instance_config(
    State(state): State<Arc<AppState>>,
    Path(provider_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(provider): Json<ProviderInstanceConfig>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz model configuration path",
        );
    };
    match state
        .sdk
        .put_provider_instance_config(path, &provider_id, provider)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_api_connection(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.api_connection_settings(&account_id) {
        Ok(settings) => Json(settings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_update_api_connection(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(update): Json<crate::sdk::ApiConnectionUpdate>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Model configuration path is unavailable",
        );
    };
    match state
        .sdk
        .update_api_connection(path, &account_id, update)
        .await
    {
        Ok(settings) => Json(settings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn bind_dashboard_default_agent_provider_account(
    state: &AppState,
    account_id: &str,
) -> Result<(), SdkError> {
    let agent_exists = state
        .runtime
        .get_agent(&state.default_agent_id)
        .await
        .map_err(|error| SdkError::new(SdkErrorCode::Internal, error.to_string()))?
        .is_some();
    if !agent_exists {
        // Some embedded hosts construct the HTTP surface before Runtime
        // start. Startup initializes inheritance once the Agent exists.
        return Ok(());
    }
    if state
        .sdk
        .agent_provider_bindings(&state.default_agent_id)
        .await?
        .mode
        == crate::memory::AgentProviderPolicyMode::Inherit
    {
        // Catalog saves must not undo an explicit exclusion. Inheritance
        // already makes newly enabled accounts available without a grant.
        return Ok(());
    }
    state
        .sdk
        .bind_agent_provider_account(&state.default_agent_id, account_id)
        .await
        .map(|_| ())
}

pub(super) async fn handle_put_provider_catalog_setup(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<PutProviderCatalogSetupRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    let account_id_for_binding = request.account_id.trim().to_string();
    let credential = match (request.credential_id.as_deref(), request.credential) {
        (Some(id), Some(config)) => Some((id, config)),
        (None, None) => None,
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "credential_id and credential must be provided or omitted together",
            )
        }
    };
    if request.managed_secret.is_some() && credential.is_none() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "managed_secret may be submitted only with credential_id and credential",
        );
    }
    if let (Some(secret), Some((credential_id, credential_config))) =
        (request.managed_secret.as_ref(), credential.as_ref())
    {
        let secret_name = secret.name.trim();
        if request.account.credential_ref.trim() != *credential_id
            || credential_config.source != crate::config::CredentialSource::Env
            || credential_config.name.as_deref().map(str::trim) != Some(secret_name)
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "managed_secret, credential, and account credential_ref must reference the same credential",
            );
        }
        if secret.scope_kind != crate::secret_store::SecretScopeKind::Runtime
            || secret.scope_id.is_some()
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Provider API Key must use Runtime scope and must not set scope_id",
            );
        }
        if request.account.secret_backend.as_deref() != secret.value_backend.as_deref() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "managed_secret value_backend must match the account secret_backend",
            );
        }
    }
    let discovery = request.managed_secret.as_ref().and_then(|secret| {
        state.sdk.setup_discovery(
            request.provider.protocol,
            &request.provider.base_url,
            &secret.value,
        )
    });
    let created_secret_name = if let Some(secret) = request.managed_secret {
        let sdk = state.sdk.clone();
        match tokio::task::spawn_blocking(move || {
            let name = secret.name.trim().to_string();
            if sdk
                .managed_secret_metadata(&name)?
                .is_some()
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("managed credential '{name}' already exists; first-time setup refuses to overwrite it"),
                ));
            }
            let value = zeroize::Zeroizing::new(secret.value);
            let scope_id = secret.scope_id.map(|id| id.trim().to_string());
            match secret.value_backend.as_deref() {
                Some(value_backend) => sdk.put_managed_secret_with_backend(
                    &name,
                    value.as_str(),
                    secret.scope_kind,
                    scope_id,
                    value_backend,
                ),
                None => sdk.put_managed_secret(&name, value.as_str(), secret.scope_kind, scope_id),
            }?;
            Ok(name)
        })
        .await
        {
            Ok(Ok(name)) => Some(name),
            Ok(Err(error)) => return sdk_error_response(error),
            Err(error) => {
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Secret Store worker failed: {error}"),
                )
            }
        }
    } else {
        None
    };
    let result = state
        .sdk
        .put_provider_catalog_config(
            path,
            request.provider_id.trim(),
            request.provider.clone(),
            &account_id_for_binding,
            request.account,
            credential,
            request.route_id.trim(),
            request.route,
        )
        .await;
    if result.is_ok() {
        if let Some(discovery_key) = discovery {
            state
                .sdk
                .commit_setup_discovery(
                    request.provider_id.trim(),
                    &account_id_for_binding,
                    &request.provider,
                    discovery_key,
                )
                .await;
        }
    }
    match result {
        Ok(receipt) => match bind_dashboard_default_agent_provider_account(
            state.as_ref(),
            &account_id_for_binding,
        )
        .await
        {
            Ok(_) => Json(receipt).into_response(),
            Err(error) => sdk_error_response(error),
        },
        Err(error) => {
            if let Some(name) = created_secret_name {
                let sdk = state.sdk.clone();
                let rollback_name = name.clone();
                match tokio::task::spawn_blocking(move || sdk.delete_managed_secret(&rollback_name))
                    .await
                {
                    Ok(Ok(true)) => {}
                    Ok(Ok(false)) => {
                        return error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!(
                                "Provider setup failed ({}), and newly created credential '{}' could not be rolled back because it does not exist",
                                error.message, name
                            ),
                        )
                    }
                    Ok(Err(rollback_error)) => {
                        return error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!(
                                "Provider setup failed ({}), and rollback of newly created credential '{}' failed: {}",
                                error.message, name, rollback_error
                            ),
                        )
                    }
                    Err(rollback_error) => {
                        return error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!(
                                "Provider setup failed ({}), and the Secret Store rollback worker failed: {}",
                                error.message, rollback_error
                            ),
                        )
                    }
                }
            }
            sdk_error_response(error)
        }
    }
}

pub(super) async fn handle_put_auth_account_config(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(account): Json<AuthAccountConfig>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    match state
        .sdk
        .put_auth_account_config(path, &account_id, account)
        .await
    {
        Ok(receipt) => {
            match bind_dashboard_default_agent_provider_account(state.as_ref(), &account_id).await {
                Ok(_) => Json(receipt).into_response(),
                Err(error) => sdk_error_response(error),
            }
        }
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_put_provider_account_models(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<PutProviderAccountModelsRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    let mut models = BTreeMap::new();
    let mut display_aliases = BTreeMap::new();
    for selection in request.models {
        let id = selection.id.trim().to_string();
        if id.is_empty() || models.contains_key(&id) {
            return error_response(
                StatusCode::BAD_REQUEST,
                "model IDs must not be empty or duplicated",
            );
        }
        let display_alias = selection
            .alias
            .and_then(|alias| (!alias.trim().is_empty()).then_some(alias));
        display_aliases.insert(id.clone(), display_alias);
        let prompt_cache_strategy = selection.prompt_cache_strategy.unwrap_or_default();
        models.insert(
            id,
            ProviderModelConfig {
                input_modalities: selection.input_modalities,
                supported_reasoning_efforts: selection.supported_reasoning_efforts,
                anthropic_thinking: selection.anthropic_thinking,
                prompt_cache_strategy,
                context_window_tokens: selection.context_window_tokens,
                max_input_tokens: selection.max_input_tokens,
                max_output_tokens: selection.max_output_tokens,
                max_input_attachments: selection.max_input_attachments,
                max_input_attachment_bytes: selection.max_input_attachment_bytes,
                max_input_attachment_total_bytes: selection.max_input_attachment_total_bytes,
            },
        );
    }
    match state
        .sdk
        .put_provider_account_models(path, &account_id, models, display_aliases)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_put_model_route_config(
    State(state): State<Arc<AppState>>,
    Path(route_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(route): Json<ModelRouteConfig>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    match state
        .sdk
        .put_model_route_config(path, &route_id, route)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_update_auto_review_model(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateAutoReviewModelRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.core_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz core configuration path",
        );
    };
    match state.sdk.put_auto_review_model(path, request.model) {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_update_evaluation_model_policy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateEvaluationModelPolicyRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed model configuration path",
        );
    };
    let _guard = state.sdk.provider_settings_lock.lock().await;
    if let Some(expected) = request.expected_policy {
        let current = match state.runtime.provider_catalog_config() {
            Ok(current) => current,
            Err(_) => {
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Model policy unavailable",
                )
            }
        };
        let mut allowed = current.extra_evaluation_models(&state.runtime.model());
        allowed.sort();
        allowed.dedup();
        let mut previous = expected.allowed_evaluation_models;
        previous.sort();
        previous.dedup();
        if state.runtime.model() != expected.primary_model || allowed != previous {
            return error_response(StatusCode::CONFLICT, "Evaluation model policy changed");
        }
    }
    match state
        .sdk
        .put_evaluation_model_policy(
            path,
            &request.primary_model,
            request.allowed_evaluation_models,
        )
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_control_provider_account(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ControlProviderAccountRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .control_provider_account(&account_id, request.expected_revision, request.action)
        .await
    {
        Ok(record) => Json(record).into_response(),
        Err(error) => error_response(StatusCode::CONFLICT, error.to_string()),
    }
}

pub(super) async fn handle_delete_provider_account(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    let bindings = match state
        .runtime
        .provider_account_agent_bindings(&account_id)
        .await
    {
        Ok(bindings) => bindings,
        Err(error) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
    };
    let non_default_agent_ids = bindings
        .iter()
        .filter(|binding| binding.agent_id != state.default_agent_id)
        .map(|binding| binding.agent_id.as_str())
        .collect::<Vec<_>>();
    if !non_default_agent_ids.is_empty() {
        return error_response(
            StatusCode::CONFLICT,
            format!(
                "Auth Account '{account_id}' is shared by Agent(s): {}; remove those Agent bindings before deleting the account",
                non_default_agent_ids.join(", ")
            ),
        );
    }
    let default_agent_was_bound = bindings
        .iter()
        .any(|binding| binding.agent_id == state.default_agent_id);
    if default_agent_was_bound {
        if let Err(error) = state
            .sdk
            .unbind_agent_provider_account(&state.default_agent_id, &account_id)
            .await
        {
            return sdk_error_response(error);
        }
    }

    match state
        .sdk
        .delete_auth_account_config(path, &account_id)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => {
            if default_agent_was_bound {
                if let Err(restore_error) = state
                    .sdk
                    .bind_agent_provider_account(&state.default_agent_id, &account_id)
                    .await
                {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!(
                            "{error}; additionally failed to restore the default Agent binding: {restore_error}"
                        ),
                    );
                }
            }
            sdk_error_response(error)
        }
    }
}

pub(super) fn oauth_provider_setup(
    service: &str,
    secret_backend: &str,
) -> Result<OAuthProviderSetup, &'static str> {
    let account_id = api_id("account");
    let credential_ref = format!(
        "MORPHZ_OAUTH_{}",
        account_id
            .chars()
            .map(|ch| if ch.is_ascii_alphanumeric() {
                ch.to_ascii_uppercase()
            } else {
                '_'
            })
            .collect::<String>()
    );
    let setup = match service.trim() {
        "codex" | "codex-device" => OAuthProviderSetup {
            provider_id: "codex-subscription".to_string(),
            provider_adapter: "openai-codex".to_string(),
            protocol: ModelProtocol::OpenaiResponses,
            base_url: crate::provider::auth::CODEX_SUBSCRIPTION_ENDPOINT.to_string(),
            account_id,
            auth_adapter: "codex-oauth".to_string(),
            login_adapter: Some(if service.trim() == "codex-device" {
                "codex-device-oauth".to_string()
            } else {
                "codex-oauth".to_string()
            }),
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "Codex".to_string(),
        },
        "kimi" => OAuthProviderSetup {
            provider_id: "kimi-code".to_string(),
            provider_adapter: "kimi-code".to_string(),
            protocol: ModelProtocol::OpenaiChat,
            base_url: "https://api.kimi.com/coding/v1".to_string(),
            account_id,
            auth_adapter: "kimi-oauth".to_string(),
            login_adapter: None,
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "Kimi".to_string(),
        },
        "kimi-ai" => OAuthProviderSetup {
            provider_id: "kimi-code-ai".to_string(),
            provider_adapter: "kimi-code".to_string(),
            protocol: ModelProtocol::OpenaiChat,
            base_url: "https://api.kimi.ai/coding/v1".to_string(),
            account_id,
            auth_adapter: "kimi-ai-oauth".to_string(),
            login_adapter: None,
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "Kimi (kimi.ai)".to_string(),
        },
        "claude" | "anthropic" => OAuthProviderSetup {
            provider_id: "claude-subscription".to_string(),
            provider_adapter: "claude-code".to_string(),
            protocol: ModelProtocol::AnthropicMessages,
            base_url: "https://api.anthropic.com/v1".to_string(),
            account_id,
            auth_adapter: "claude-oauth".to_string(),
            login_adapter: None,
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "Claude".to_string(),
        },
        "antigravity" => OAuthProviderSetup {
            provider_id: "antigravity-subscription".to_string(),
            provider_adapter: "google-antigravity".to_string(),
            protocol: ModelProtocol::GeminiContent,
            base_url: crate::provider::ANTIGRAVITY_DAILY_BASE_URL.to_string(),
            account_id,
            auth_adapter: "antigravity-oauth".to_string(),
            login_adapter: None,
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "Antigravity".to_string(),
        },
        "xai" => OAuthProviderSetup {
            provider_id: "xai-subscription".to_string(),
            provider_adapter: "xai-subscription".to_string(),
            protocol: ModelProtocol::OpenaiResponses,
            base_url: "https://cli-chat-proxy.grok.com/v1".to_string(),
            account_id,
            auth_adapter: "xai-oauth".to_string(),
            login_adapter: None,
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "xAI".to_string(),
        },
        _ => return Err("this OAuth service is not integrated with Runtime"),
    };
    Ok(setup)
}

pub(super) fn oauth_provider_setup_service_descriptors() -> Vec<OAuthProviderSetupServiceDescriptor>
{
    vec![
        OAuthProviderSetupServiceDescriptor {
            id: "codex",
            auth_adapter: "codex-oauth",
        },
        OAuthProviderSetupServiceDescriptor {
            id: "kimi",
            auth_adapter: "kimi-oauth",
        },
        OAuthProviderSetupServiceDescriptor {
            id: "kimi-ai",
            auth_adapter: "kimi-ai-oauth",
        },
        OAuthProviderSetupServiceDescriptor {
            id: "anthropic",
            auth_adapter: "claude-oauth",
        },
        OAuthProviderSetupServiceDescriptor {
            id: "antigravity",
            auth_adapter: "antigravity-oauth",
        },
        OAuthProviderSetupServiceDescriptor {
            id: "xai",
            auth_adapter: "xai-oauth",
        },
    ]
}

pub(super) async fn handle_oauth_provider_setup_services(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let registered = state
        .sdk
        .provider_oauth_adapter_descriptors()
        .into_iter()
        .map(|adapter| adapter.id)
        .collect::<HashSet<_>>();
    Json(OAuthProviderSetupServicesResponse {
        services: oauth_provider_setup_service_descriptors()
            .into_iter()
            .filter(|service| registered.contains(service.auth_adapter))
            .collect(),
    })
    .into_response()
}

pub(super) async fn handle_start_oauth_provider_setup(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<StartOAuthProviderSetupRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    // New OAuth accounts follow this Runtime's configured credential authority.
    // A hosted Runtime has no local env-file backend; choosing one here would
    // consume a provider's one-time code before credential storage can fail.
    // Existing accounts retain their explicit backend and are not migrated.
    let setup = match oauth_provider_setup(&request.service, state.sdk.secret_backend_id()) {
        Ok(setup) => setup,
        Err(message) => return error_response(StatusCode::BAD_REQUEST, message),
    };
    match state.sdk.setup_oauth_provider_account(path, setup).await {
        Ok(challenge) => (StatusCode::CREATED, Json(challenge)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

/// Public OAuth redirect endpoint for web-client credentials registered to the
/// Runtime's public URL. It intentionally does not require the Dashboard bearer
/// token: the short-lived, unguessable state is the callback capability, and
/// unknown/expired states are rejected before any payload is retained.
pub(super) async fn handle_provider_oauth_callback(
    Query(query): Query<OAuthCallbackQuery>,
) -> Response {
    let error = query
        .error_description
        .filter(|value| !value.trim().is_empty())
        .or_else(|| query.error.filter(|value| !value.trim().is_empty()));
    let success = error.is_none()
        && query
            .code
            .as_deref()
            .is_some_and(|code| !code.trim().is_empty());
    let submitted = submit_oauth_callback(&query.state, query.code, error);
    let (status, title, detail) = match submitted {
        Ok(()) if success => (
            StatusCode::OK,
            "Morphz login complete",
            "The credential was delivered securely to Runtime. You may close this page.",
        ),
        Ok(()) => (
            StatusCode::BAD_REQUEST,
            "Morphz login failed",
            "The authorization service returned an error. Return to the Dashboard for details.",
        ),
        Err(_) => (
            StatusCode::BAD_REQUEST,
            "Morphz login expired",
            "This authorization request does not exist or has expired. Return to the Dashboard and log in again.",
        ),
    };
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>{title}</title><style>body{{font:16px system-ui;margin:10vh auto;max-width:34rem;padding:2rem;color:#20222a}}h1{{font-size:1.5rem}}</style><h1>{title}</h1><p>{detail}</p>"
    );
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .expect("OAuth callback response must be valid")
}

/// Authenticated remote-browser handoff. Unlike the account-specific
/// continuation endpoint, this resolves the original in-memory login context
/// from the callback's own state. A page refresh or a newer dialog therefore
/// cannot route a valid authorization code to the wrong PKCE verifier.
pub(super) async fn handle_submit_provider_oauth_callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<SubmitOAuthCallbackRequest>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let (_, callback_state) = match parse_authorization_response(&request.redirect_url) {
        Ok(callback) => callback,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error),
    };
    let login_id = match oauth_callback_login_id(&callback_state) {
        Ok(login_id) => login_id,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error),
    };
    match state
        .sdk
        .continue_provider_oauth_login(
            &login_id,
            OAuthLoginCompletion::AuthorizationResponse {
                response: request.redirect_url,
            },
        )
        .await
    {
        Ok(progress) => {
            if let OAuthLoginProgress::Complete { account } = &progress {
                if let Err(error) = bind_dashboard_default_agent_provider_account(
                    state.as_ref(),
                    &account.account_id,
                )
                .await
                {
                    return sdk_error_response(error);
                }
            }
            Json(SubmitOAuthCallbackResponse { login_id, progress }).into_response()
        }
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

pub(super) async fn handle_start_provider_oauth_login(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.start_provider_oauth_login(&account_id).await {
        Ok(challenge) => (StatusCode::CREATED, Json(challenge)).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

pub(super) async fn handle_start_provider_oauth_login_using(
    State(state): State<Arc<AppState>>,
    Path((account_id, adapter_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .start_provider_oauth_login_using(&account_id, &adapter_id)
        .await
    {
        Ok(challenge) => (StatusCode::CREATED, Json(challenge)).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

pub(super) async fn handle_continue_provider_oauth_login(
    State(state): State<Arc<AppState>>,
    Path(login_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(completion): Json<OAuthLoginCompletion>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .continue_provider_oauth_login(&login_id, completion)
        .await
    {
        Ok(progress) => {
            if let OAuthLoginProgress::Complete { account } = &progress {
                if let Err(error) = bind_dashboard_default_agent_provider_account(
                    state.as_ref(),
                    &account.account_id,
                )
                .await
                {
                    return sdk_error_response(error);
                }
            }
            Json(progress).into_response()
        }
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

pub(super) async fn handle_cancel_provider_oauth_login(
    State(state): State<Arc<AppState>>,
    Path(login_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.cancel_provider_oauth_login(&login_id) {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

pub(super) async fn handle_logout_provider_oauth_account(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.logout_provider_oauth_account(&account_id).await {
        Ok(deleted) => Json(json!({ "deleted": deleted })).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

pub(super) async fn handle_get_response_annotations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    Json(json!({"mode": state.runtime.default_response_annotations()})).into_response()
}

pub(super) async fn handle_update_response_annotations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateResponseAnnotationsRequest>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.core_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Cannot persist response annotations: Runtime core configuration path unavailable",
        );
    };
    match state.runtime.set_default_response_annotations(request.mode,request.expected_mode,path) {
        Ok(true) => Json(json!({"mode": state.runtime.default_response_annotations(),"scope":"new_executions","persistent":true})).into_response(),
        Ok(false) => error_response(StatusCode::CONFLICT,"Response annotation setting changed; reload before saving"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR,error.to_string()),
    }
}

pub(super) async fn handle_get_inference(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let options = match state.runtime.inference_model_options().await {
        Ok(options) => options,
        Err(error) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("failed to read the discovered and enabled model catalog: {error}"),
            )
        }
    };
    Json(json!({
        "model": state.runtime.model(),
        "models": options.iter().map(|option| option.id.clone()).collect::<Vec<_>>(),
        "model_options": options,
        "reasoning_effort": state.runtime.effective_reasoning_effort().map(ReasoningEffort::as_str),
        "prompt_token_limit": state.runtime.model_context_capacity().prompt_token_limit,
        "initial_session_evaluation": true,
    }))
    .into_response()
}

pub(super) async fn handle_update_inference(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateInferenceRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let _guard = state.sdk.provider_settings_lock.lock().await;
    let current_model = state.runtime.model();
    let model = request.model.as_deref().unwrap_or(&current_model).trim();
    let model_options = match state.runtime.inference_model_options().await {
        Ok(options) => options,
        Err(error) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("failed to read the discovered and enabled model catalog: {error}"),
            )
        }
    };
    if request.model.is_some() && !model_options.iter().any(|option| option.id == model) {
        return error_response(
            StatusCode::BAD_REQUEST,
            format!("model '{model}' is not in the discovered and enabled model catalog; runtime switch rejected"),
        );
    }
    let target_option = model_options.iter().find(|option| option.id == model);
    let target_supported_efforts: Option<Vec<ReasoningEffort>> = target_option
        .and_then(|option| option.supported_reasoning_efforts.as_ref())
        .map(|levels| {
            levels
                .iter()
                .filter_map(|level| ReasoningEffort::parse(level))
                .collect()
        });
    let effort = match request.reasoning_effort.as_deref().map(str::trim) {
        None => {
            let previous = state.runtime.reasoning_effort();
            if model != current_model {
                match target_supported_efforts.as_deref() {
                    Some(levels) => {
                        crate::provider::resolve_reasoning_effort(levels, previous)
                    }
                    None => previous,
                }
            } else {
                previous
            }
        }
        Some(value) if value.is_empty() => {
            if matches!(target_supported_efforts.as_deref(), Some([])) {
                None
            } else {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "reasoning_effort supports only none, low, medium, high, xhigh, or max",
                );
            }
        }
        Some(value)
            if value.eq_ignore_ascii_case("default")
                || value.eq_ignore_ascii_case("auto")
                || value.eq_ignore_ascii_case("provider_default") =>
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "reasoning_effort supports only none, low, medium, high, xhigh, or max",
            );
        }
        Some(value) => match ReasoningEffort::parse(value) {
            Some(effort) => Some(effort),
            None => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "reasoning_effort supports only none, low, medium, high, xhigh, or max",
                )
            }
        },
    };
    if let Some(effort) = effort {
        if let Some(option) = model_options.iter().find(|option| option.id == model) {
            if option
                .supported_reasoning_efforts
                .as_ref()
                .map_or(effort == ReasoningEffort::XHigh, |supported| {
                    !supported.iter().any(|level| level == effort.as_str())
                })
            {
                let supported = option
                    .supported_reasoning_efforts
                    .as_ref()
                    .map(|levels| levels.join(", "))
                    .unwrap_or_default();
                let detail = if supported.is_empty() {
                    "this model does not provide reasoning effort selection".to_string()
                } else {
                    format!("this model supports only: {supported}")
                };
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "model '{model}' does not support reasoning effort '{}'; {detail}",
                        effort.as_str()
                    ),
                );
            }
        }
    }
    let prompt_token_limit = match request.prompt_token_limit {
        Some(0) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "prompt_token_limit must be greater than 0",
            )
        }
        Some(value) => match usize::try_from(value) {
            Ok(value) => Some(value),
            Err(_) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "prompt_token_limit exceeds the current platform integer range",
                )
            }
        },
        None => None,
    };
    let Some(managed_config_path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path; reasoning settings were not changed",
        );
    };
    let previous_effort = state.runtime.reasoning_effort();
    let previous_limit = state.runtime.model_context_capacity().prompt_token_limit;
    if model != current_model {
        if let Err(error) = state.runtime.set_model(model).await {
            return error_response(StatusCode::BAD_REQUEST, error.to_string());
        }
    }
    if let Some(limit) = prompt_token_limit {
        if let Err(error) = state
            .runtime
            .set_model_prompt_token_limit(model, limit)
            .await
        {
            if model != current_model {
                let _ = state.runtime.set_model(&current_model).await;
            }
            return error_response(StatusCode::BAD_REQUEST, error.to_string());
        }
    }
    if let Err(error) = state.runtime.set_reasoning_effort(effort).await {
        if prompt_token_limit.is_some() {
            let _ = state
                .runtime
                .set_model_prompt_token_limit(model, previous_limit)
                .await;
        }
        if model != current_model {
            let _ = state.runtime.set_model(&current_model).await;
        }
        return error_response(StatusCode::NOT_IMPLEMENTED, error.to_string());
    }
    if let Err(error) = save_managed_inference_at(
        managed_config_path,
        state.runtime.config().llm.provider.as_deref(),
        model,
        effort,
        prompt_token_limit,
    ) {
        let _ = state.runtime.set_reasoning_effort(previous_effort).await;
        if prompt_token_limit.is_some() {
            let _ = state
                .runtime
                .set_model_prompt_token_limit(model, previous_limit)
                .await;
        }
        if model != current_model {
            let _ = state.runtime.set_model(&current_model).await;
        }
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error);
    }
    Json(json!({
        "model": state.runtime.model(),
        "models": model_options.iter().map(|option| option.id.clone()).collect::<Vec<_>>(),
        "model_options": model_options,
        "reasoning_effort": state.runtime.effective_reasoning_effort().map(ReasoningEffort::as_str),
        "prompt_token_limit": state.runtime.model_context_capacity().prompt_token_limit,
        "scope": "subsequent_requests",
        "persistent": true,
    }))
    .into_response()
}
