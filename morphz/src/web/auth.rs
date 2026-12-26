use super::*;

pub(super) const AUTH_TICKET_TTL_SECS: u64 = 30;

pub(super) const MAX_ACTIVE_AUTH_TICKETS: usize = 1024;

#[derive(Debug, Clone)]
pub(super) struct IssuedAuthTicket {
    pub(super) purpose: AuthTicketPurpose,
    pub(super) is_operator: bool,
    pub(super) principal: Option<PrincipalAssertion>,
    pub(super) expires_at: Instant,
}

#[derive(Default)]
pub(super) struct AuthTicketStore {
    pub(super) tickets: std::sync::Mutex<HashMap<String, IssuedAuthTicket>>,
}

impl AuthTicketStore {
    pub(super) fn issue(
        &self,
        purpose: AuthTicketPurpose,
        is_operator: bool,
        principal: Option<PrincipalAssertion>,
    ) -> Result<String, &'static str> {
        let mut raw = [0u8; 32];
        getrandom::fill(&mut raw).map_err(|_| "authentication ticket entropy unavailable")?;
        let ticket = raw
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let now = Instant::now();
        let expires_at = now + Duration::from_secs(AUTH_TICKET_TTL_SECS);
        let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, entry| entry.expires_at > now);
        while guard.len() >= MAX_ACTIVE_AUTH_TICKETS {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            } else {
                break;
            }
        }
        guard.insert(
            ticket.clone(),
            IssuedAuthTicket {
                purpose,
                is_operator,
                principal,
                expires_at,
            },
        );
        Ok(ticket)
    }

    pub(super) fn consume(
        &self,
        ticket: &str,
        expected_purpose: AuthTicketPurpose,
    ) -> Option<IssuedAuthTicket> {
        let now = Instant::now();
        let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.remove(ticket)?;
        if entry.expires_at <= now || entry.purpose != expected_purpose {
            return None;
        }
        Some(entry)
    }
}

pub(super) static API_ID_COUNTER: AtomicU64 = AtomicU64::new(0);

pub(super) async fn handle_issue_auth_ticket(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let request: IssueAuthTicketRequest = if body.is_empty() {
        IssueAuthTicketRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(req) => req,
            Err(error) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!("invalid auth ticket request: {error}"),
                )
            }
        }
    };
    let is_operator = is_operator_authorized(&state, &headers);
    let principal = if is_direct_operator_authorized(&state, &headers) {
        None
    } else {
        match request_principal(&state, &headers, None) {
            Ok(principal) => Some(principal),
            Err(error) => return sdk_error_response(error),
        }
    };
    match state
        .auth_tickets
        .issue(request.purpose, is_operator, principal)
    {
        Ok(ticket) => {
            let mut response = (
                StatusCode::OK,
                Json(IssueAuthTicketResponse {
                    ticket,
                    purpose: request.purpose,
                    expires_in_secs: AUTH_TICKET_TTL_SECS,
                }),
            )
                .into_response();
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                header::HeaderValue::from_static("no-store"),
            );
            response
        }
        Err(error) => error_response(StatusCode::SERVICE_UNAVAILABLE, error),
    }
}

pub(super) fn api_id(prefix: &str) -> String {
    let counter = API_ID_COUNTER.fetch_add(1, Ordering::SeqCst) + 1;
    format!(
        "{}_{}_{}",
        prefix,
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
        counter
    )
}

pub(super) fn validate_identifier(kind: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 128 {
        return Err(format!("{kind} length must be 1..=128"));
    }
    if !value
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ':'))
    {
        return Err(format!(
            "{kind} may contain only ASCII letters, digits, dots, hyphens, underscores, or colons"
        ));
    }
    Ok(())
}

/// Validates an externally asserted Principal identifier.
///
/// A Principal ID is an opaque identifier owned by an Identity Provider, not
/// a Morphz resource name. Provider-native values such as an email address,
/// an IM address (`user@im.wechat`) or a namespaced subject must therefore not
/// be forced through the narrow Session/Context identifier grammar.
pub(super) fn validate_principal_id(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 512 {
        return Err("principal_id length must be 1..=512 bytes".to_string());
    }
    if value.trim() != value {
        return Err("principal_id must not contain leading or trailing whitespace".to_string());
    }
    if value.chars().any(|ch| ch.is_control()) {
        return Err("principal_id must not contain control characters".to_string());
    }
    Ok(())
}

pub(super) fn error_response(
    status: StatusCode,
    message: impl Into<String>,
) -> axum::response::Response {
    let message = message.into();
    let (code, public_message) = if status == StatusCode::INTERNAL_SERVER_ERROR {
        tracing::error!(
            event_code = "web.api.internal_error",
            error = %message,
            "HTTP API request failed with an internal error"
        );
        (
            "internal",
            "The server could not complete the request".to_string(),
        )
    } else {
        (http_error_code(status), message)
    };
    (
        status,
        Json(ApiErrorEnvelope {
            error: ApiErrorDetail {
                code: code.to_string(),
                message: public_message,
            },
        }),
    )
        .into_response()
}

pub(super) fn http_error_code(status: StatusCode) -> &'static str {
    match status {
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => "invalid_argument",
        StatusCode::UNAUTHORIZED => "unauthorized",
        StatusCode::FORBIDDEN => "forbidden",
        StatusCode::NOT_FOUND => "not_found",
        StatusCode::CONFLICT => "conflict",
        StatusCode::PAYLOAD_TOO_LARGE | StatusCode::TOO_MANY_REQUESTS => "resource_exhausted",
        StatusCode::RANGE_NOT_SATISFIABLE => "invalid_argument",
        StatusCode::SERVICE_UNAVAILABLE => "unavailable",
        StatusCode::GATEWAY_TIMEOUT => "deadline_exceeded",
        _ if status.is_server_error() => "internal",
        _ => "request_failed",
    }
}

pub(super) fn unauthorized_response() -> axum::response::Response {
    error_response(StatusCode::UNAUTHORIZED, "Authentication is required")
}

pub(super) fn sdk_error_response(error: SdkError) -> axum::response::Response {
    let status = match error.code {
        SdkErrorCode::InvalidArgument => StatusCode::BAD_REQUEST,
        SdkErrorCode::ResourceExhausted => StatusCode::PAYLOAD_TOO_LARGE,
        SdkErrorCode::Unauthorized => StatusCode::UNAUTHORIZED,
        SdkErrorCode::Forbidden => StatusCode::FORBIDDEN,
        SdkErrorCode::NotFound => StatusCode::NOT_FOUND,
        SdkErrorCode::Conflict => StatusCode::CONFLICT,
        SdkErrorCode::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        SdkErrorCode::CredentialMissing => StatusCode::FAILED_DEPENDENCY,
        SdkErrorCode::Internal => StatusCode::INTERNAL_SERVER_ERROR,
    };
    let message = if error.code == SdkErrorCode::Internal {
        tracing::error!(
            event_code = "web.api.sdk_internal_error",
            error = %error.message,
            "SDK request failed with an internal error"
        );
        "The server could not complete the request".to_string()
    } else {
        error.message
    };
    (
        status,
        Json(json!({
            "error": {
                "code": error.code.as_str(),
                "message": message,
            }
        })),
    )
        .into_response()
}

pub(super) fn request_principal(
    state: &AppState,
    headers: &HeaderMap,
    query_principal_id: Option<&str>,
) -> Result<PrincipalAssertion, SdkError> {
    // Direct Dashboard/operator authentication is independent from the trusted
    // gateway. Delegated operator calls carry both the gateway token and
    // X-Morphz-Operator-Token so they retain their asserted Principal.
    if is_direct_operator_authorized(state, headers) {
        return Ok(state.sdk.default_principal());
    }
    if state.identity.mode == ServerIdentityMode::Default {
        return Ok(state.sdk.default_principal());
    }
    let header_principal_id = headers
        .get("x-morphz-principal")
        .map(|value| value.to_str())
        .transpose()
        .map_err(|_| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Principal Header is not valid UTF-8",
            )
        })?;
    if let (Some(header), Some(query)) = (header_principal_id, query_principal_id) {
        if header != query {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Principal in Header and Query does not match",
            ));
        }
    }
    let principal_id = header_principal_id.or(query_principal_id).ok_or_else(|| {
        SdkError::new(
            SdkErrorCode::Unauthorized,
            "trusted-gateway request is missing the current Principal",
        )
    })?;
    validate_principal_id(principal_id)
        .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
    let display_name = headers
        .get("x-morphz-principal-name")
        .map(|value| value.to_str())
        .transpose()
        .map_err(|_| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Principal Name Header is not valid UTF-8",
            )
        })?
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(200).collect::<String>());
    Ok(PrincipalAssertion {
        principal_id: principal_id.to_string(),
        provider_id: state.identity.provider_id.clone(),
        assurance: "trusted-gateway".to_string(),
        display_name,
    })
}

/// Resolve the authority used by a read-only Session API.
///
/// Operator authentication may select another Principal as an observation
/// scope, but that scope is never reused by message delivery or other writes.
/// Trusted-gateway callers continue to be bound to their asserted identity.
pub(super) fn request_read_principal(
    state: &AppState,
    headers: &HeaderMap,
    query_principal_id: Option<&str>,
) -> Result<PrincipalAssertion, SdkError> {
    if is_operator_authorized(state, headers) {
        if let Some(principal_id) = query_principal_id {
            validate_principal_id(principal_id)
                .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
            return Ok(PrincipalAssertion {
                principal_id: principal_id.to_string(),
                provider_id: "operator-directory".to_string(),
                assurance: "operator-read".to_string(),
                display_name: None,
            });
        }
    }
    request_principal(state, headers, query_principal_id)
}

/// Administrative reads use Operator authority, not a fabricated participant.
/// An explicit Principal observation scope still narrows access to that identity.
/// This helper must only be used by read-only Session endpoints.
pub(super) async fn authorize_session_read(
    state: &AppState,
    headers: &HeaderMap,
    principal_id: Option<&str>,
    session_id: &str,
) -> Result<crate::memory::SessionRecord, SdkError> {
    if is_operator_authorized(state, headers) && principal_id.is_none() {
        return state
            .runtime
            .get_session(session_id)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Internal, error.to_string()))?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            });
    }
    let principal = request_read_principal(state, headers, principal_id)?;
    state
        .sdk
        .get_session(&principal.principal_id, session_id)
        .await
}

pub(super) async fn authorize_objective_request(
    state: &AppState,
    headers: &HeaderMap,
    objective_id: &str,
) -> Result<ObjectiveRecord, Response> {
    // A Principal assertion is supplied by an authenticated ingress. Checking
    // participation alone must not let a bare identity header read a Goal.
    if !is_authorized(state, headers) {
        return Err(unauthorized_response());
    }
    let operator = is_operator_authorized(state, headers);
    let principal = if operator {
        None
    } else {
        Some(request_principal(state, headers, None).map_err(sdk_error_response)?)
    };
    let route = state
        .runtime
        .get_objective_preview(objective_id)
        .await
        .map_err(|error| error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
        .ok_or_else(|| error_response(StatusCode::NOT_FOUND, "Objective does not exist"))?;
    if let Some(principal) = &principal {
        state
            .sdk
            .get_session(&principal.principal_id, &route.coordinator_session_id)
            .await
            .map_err(sdk_error_response)?;
    }
    let objective = state
        .runtime
        .get_objective(objective_id)
        .await
        .map_err(|error| error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
        .ok_or_else(|| error_response(StatusCode::NOT_FOUND, "Objective does not exist"))?;
    if objective.context_id != route.context_id
        || objective.coordinator_session_id != route.coordinator_session_id
    {
        return Err(error_response(
            StatusCode::CONFLICT,
            "Objective scope changed",
        ));
    }
    if let Some(principal) = &principal {
        state
            .sdk
            .get_session(&principal.principal_id, &objective.coordinator_session_id)
            .await
            .map_err(sdk_error_response)?;
    }
    Ok(objective)
}

pub(super) fn bounded_title(value: Option<String>, fallback: &str) -> String {
    value
        .unwrap_or_else(|| fallback.to_string())
        .trim()
        .chars()
        .take(200)
        .collect()
}

pub(super) struct ResolvedMount {
    pub(super) agent_id: String,
    pub(super) context_id: String,
    pub(super) mount_kind: SessionMountKind,
}

pub(super) async fn resolve_context_mount(
    state: &AppState,
    requested_agent_id: Option<String>,
    mount: Option<ContextMountRequest>,
) -> Result<ResolvedMount, (StatusCode, String)> {
    let agent_was_explicit = requested_agent_id.is_some();
    let requested_agent_id = requested_agent_id.unwrap_or_else(|| state.default_agent_id.clone());
    if let Err(error) = validate_identifier("agent_id", &requested_agent_id) {
        return Err((StatusCode::BAD_REQUEST, error));
    }
    match mount {
        None | Some(ContextMountRequest::ExistingContext { .. }) => {
            let context_id = match mount {
                Some(ContextMountRequest::ExistingContext { context_id }) => context_id,
                _ => state.default_context_id.clone(),
            };
            if let Err(error) = validate_identifier("context_id", &context_id) {
                return Err((StatusCode::BAD_REQUEST, error));
            }
            let context = state
                .runtime
                .get_context(&context_id)
                .await
                .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
                .ok_or_else(|| {
                    (
                        StatusCode::NOT_FOUND,
                        format!("mounted Context '{}' does not exist", context_id),
                    )
                })?;
            if agent_was_explicit && requested_agent_id != context.agent_id {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "requested Agent '{}' does not match Context owner Agent '{}'",
                        requested_agent_id, context.agent_id
                    ),
                ));
            }
            Ok(ResolvedMount {
                agent_id: context.agent_id,
                context_id,
                mount_kind: SessionMountKind::ExistingContext,
            })
        }
        Some(ContextMountRequest::NewBlankContext {
            context_id,
            context_title,
        }) => {
            let agent = state
                .runtime
                .get_agent(&requested_agent_id)
                .await
                .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
                .ok_or_else(|| {
                    (
                        StatusCode::NOT_FOUND,
                        format!(
                            "Agent '{}' does not exist; call create_agent first",
                            requested_agent_id
                        ),
                    )
                })?;
            let context_id = context_id.unwrap_or_else(|| api_id("context"));
            if let Err(error) = validate_identifier("context_id", &context_id) {
                return Err((StatusCode::BAD_REQUEST, error));
            }
            state
                .runtime
                .create_context(NewCognitiveContext {
                    id: context_id.clone(),
                    agent_id: agent.id.clone(),
                    title: bounded_title(context_title, "New Blank Context"),
                })
                .await
                .map_err(|error| (StatusCode::CONFLICT, error.to_string()))?;
            Ok(ResolvedMount {
                agent_id: agent.id,
                context_id,
                mount_kind: SessionMountKind::NewBlankContext,
            })
        }
        Some(ContextMountRequest::NewContextFromMind {
            source_context_id,
            source_version,
            context_id,
            context_title,
        }) => {
            let source = state
                .runtime
                .get_context(&source_context_id)
                .await
                .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
                .ok_or_else(|| {
                    (
                        StatusCode::NOT_FOUND,
                        format!("source Context '{}' does not exist", source_context_id),
                    )
                })?;
            if agent_was_explicit && requested_agent_id != source.agent_id {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "requested Agent '{}' does not match source Context owner Agent '{}'",
                        requested_agent_id, source.agent_id
                    ),
                ));
            }
            if let Some(expected_version) = source_version {
                let actual_version = state
                    .runtime
                    .mind_version(&source_context_id)
                    .await
                    .map_err(|error| (StatusCode::CONFLICT, error.to_string()))?;
                if expected_version != actual_version {
                    return Err((
                        StatusCode::CONFLICT,
                        format!(
                            "source Context version conflict: requested {}, current {}",
                            expected_version, actual_version
                        ),
                    ));
                }
            }
            let context_id = context_id.unwrap_or_else(|| api_id("context"));
            if let Err(error) = validate_identifier("context_id", &context_id) {
                return Err((StatusCode::BAD_REQUEST, error));
            }
            state
                .runtime
                .create_context(NewCognitiveContext {
                    id: context_id.clone(),
                    agent_id: source.agent_id.clone(),
                    title: bounded_title(context_title, "Independent Cognitive Context"),
                })
                .await
                .map_err(|error| (StatusCode::CONFLICT, error.to_string()))?;
            let _seed = state
                .runtime
                .seed_context_from_mind(&source_context_id, source_version, &context_id)
                .await
                .map_err(|error| (StatusCode::CONFLICT, error.to_string()))?;
            Ok(ResolvedMount {
                agent_id: source.agent_id,
                context_id,
                mount_kind: SessionMountKind::NewContextFromMind,
            })
        }
    }
}

pub(super) async fn runtime_directory_response(
    state: &AppState,
    query: SessionListQuery,
    kind: crate::memory::RuntimeDirectoryKind,
    principal_id: Option<String>,
) -> Response {
    let ids = match query.ids.as_deref() {
        Some(value) if value.len() <= 27000 => match serde_json::from_str::<Vec<String>>(value) {
            Ok(ids) => Some(ids),
            Err(_) => {
                return error_response(StatusCode::BAD_REQUEST, "invalid metadata point selection")
            }
        },
        Some(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "metadata point selection too large",
            )
        }
        None => None,
    };
    let request = crate::memory::RuntimeDirectoryQuery {
        kind,
        principal_id: principal_id.clone(),
        include_archived: query.include_archived,
        identity_order: false,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50).clamp(1, 200),
        context_id: query.context_id,
        agent_id: query.agent_id,
        ids,
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_runtime_directory_page(request).await {
        Ok(page) => {
            let mut value = serde_json::to_value(page).expect("directory page is serializable");
            if let Some(principal_id) = principal_id {
                value["principal_id"] = json!(principal_id);
            }
            Json(value).into_response()
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_ensure_self_principal(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    body: axum::body::Bytes,
) -> axum::response::Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if !body.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Self identity is authenticated by the ingress, not a request body",
        );
    }
    let principal = if is_direct_operator_authorized(&state, &headers) {
        state.sdk.default_principal()
    } else {
        match request_principal(&state, &headers, None) {
            Ok(principal) => principal,
            Err(error) => return sdk_error_response(error),
        }
    };
    match state.sdk.ensure_authenticated_principal(principal).await {
        Ok(principal) => Json(EnsureSelfPrincipalResponse {
            principal_id: principal.id,
        })
        .into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_get_principal_policy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<PrincipalPolicyQuery>,
) -> axum::response::Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let agent_id = query
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.runtime.default_agent_id().to_string());
    let record = match state
        .runtime
        .get_principal_policy(&agent_id, &principal.principal_id)
        .await
    {
        Ok(record) => record,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let effective = state
        .runtime
        .profile_for_principal(&agent_id, &principal.principal_id);
    Json(serde_json::json!({
        "agent_id": agent_id,
        "principal_id": principal.principal_id,
        "permission_mode": record.as_ref().and_then(|r| r.permission_mode).map(|m| m.as_str()),
        "sandbox_mode": record.as_ref().and_then(|r| r.sandbox_mode).map(|m| m.as_str()),
        "effective_permission_mode": effective.effective_mode().as_str(),
        "effective_sandbox_mode": effective.sandbox_mode.as_str(),
        "effective_reviewer": effective.reviewer,
        "revision": record.as_ref().map(|r| r.revision).unwrap_or(0),
        "updated_at": record.as_ref().map(|r| r.updated_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)),
    }))
    .into_response()
}

pub(super) async fn handle_update_principal_policy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<UpdatePrincipalPolicyRequest>,
) -> axum::response::Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    if !is_delegated_operator_authorized(&state, &headers) {
        return error_response(
            StatusCode::FORBIDDEN,
            "Principal permission policy updates require Runtime operator authority",
        );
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
        Some(SessionPermissionModePatch::Custom) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Principal permission policies do not accept custom mode without a complete custom policy",
            );
        }
    };
    let agent_id = request
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.runtime.default_agent_id().to_string());
    if let Err(error) = state
        .sdk
        .ensure_authenticated_principal(principal.clone())
        .await
    {
        return sdk_error_response(error);
    }
    let update = crate::memory::PrincipalPolicyUpdate {
        permission_mode,
        sandbox_mode: request.sandbox_mode.map(Some),
        expected_revision: request.expected_revision,
    };
    match state
        .runtime
        .set_principal_policy(
            &agent_id,
            &principal.principal_id,
            update,
            request.revoke_principal_leases,
        )
        .await
    {
        Ok(crate::memory::PrincipalPolicyMutation::Updated(record)) => {
            let effective = state
                .runtime
                .profile_for_principal(&record.agent_id, &record.principal_id);
            Json(serde_json::json!({
                "agent_id": record.agent_id,
                "principal_id": record.principal_id,
                "permission_mode": record.permission_mode.map(|m| m.as_str()),
                "sandbox_mode": record.sandbox_mode.map(|m| m.as_str()),
                "effective_permission_mode": effective.effective_mode().as_str(),
                "effective_sandbox_mode": effective.sandbox_mode.as_str(),
                "effective_reviewer": effective.reviewer,
                "revision": record.revision,
                "updated_at": record.updated_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
            }))
            .into_response()
        }
        Ok(crate::memory::PrincipalPolicyMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": "Principal policy revision conflict",
                "current_revision": current.as_ref().map(|r| r.revision).unwrap_or(0),
            })),
        )
            .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_list_principal_capability_leases(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<PrincipalCapabilityLeasesQuery>,
) -> axum::response::Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let agent_id = query
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.runtime.default_agent_id().to_string());
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let request = crate::memory::RuntimeInventoryQuery {
        kind: crate::memory::RuntimeInventoryKind::Leases,
        principal_id: principal.principal_id.clone(),
        context_id: None,
        thread_id: None,
        target_id: None,
        scope: Some(crate::memory::CapabilityLeaseScope::Principal),
        scope_id: Some(agent_id),
        active_only: query.active_only,
        cursor: query.cursor,
        limit,
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_operator_inventory_page(request).await {
        Ok(page) => Json(serde_json::json!({
            "leases": page.leases,
            "has_more": page.has_more,
            "next_cursor": page.next_cursor,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn handle_revoke_principal_capability_lease(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(lease_id): Path<String>,
    Query(query): Query<RevokePrincipalCapabilityLeaseQuery>,
) -> axum::response::Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let existing = match state
        .runtime
        .get_owned_capability_lease(&lease_id, &principal.principal_id)
        .await
    {
        Ok(Some(lease)) if lease.scope == crate::memory::CapabilityLeaseScope::Principal => lease,
        Ok(_) => return error_response(StatusCode::NOT_FOUND, "Capability Lease not found"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let reason = query
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("revoked_by_principal");
    match state
        .sdk
        .revoke_capability_lease(
            &existing.principal_id,
            &existing.id,
            query.expected_revision,
            reason,
        )
        .await
    {
        Ok(lease) => Json(lease).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn handle_revoke_principal_capability_leases(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<RevokePrincipalCapabilityLeasesRequest>,
) -> axum::response::Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let agent_id = request
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.runtime.default_agent_id().to_string());
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("revoked_by_principal");
    match state
        .runtime
        .revoke_principal_capability_leases(&agent_id, &principal.principal_id, reason, 500)
        .await
    {
        Ok((revoked_count, has_more)) => Json(serde_json::json!({
            "agent_id": agent_id,
            "principal_id": principal.principal_id,
            "revoked_count": revoked_count,
            "has_more": has_more,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

// Axum handlers use `Response` directly as their rejection type throughout this boundary.
#[allow(clippy::result_large_err)]
pub(super) fn edge_claim_token(headers: &HeaderMap) -> Result<&str, Response> {
    headers
        .get("x-morphz-claim-token")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            error_response(
                StatusCode::UNAUTHORIZED,
                "Edge Artifact channel requires x-morphz-claim-token",
            )
        })
}

fn is_gateway_token_authorized(state: &AppState, headers: &HeaderMap) -> bool {
    state
        .gateway_token
        .as_deref()
        .is_some_and(|expected| token_is_authorized(Some(expected), headers))
}

pub(super) fn is_authorized(state: &AppState, headers: &HeaderMap) -> bool {
    is_direct_operator_authorized(state, headers) || is_gateway_token_authorized(state, headers)
}

pub(super) fn is_direct_operator_authorized(state: &AppState, headers: &HeaderMap) -> bool {
    match state.auth_token.as_deref() {
        Some(expected) => token_is_authorized(Some(expected), headers),
        None => {
            state.identity.mode == ServerIdentityMode::Default
                && state.gateway_token.is_none()
                && token_is_authorized(None, headers)
        }
    }
}

pub(super) fn is_operator_authorized(state: &AppState, headers: &HeaderMap) -> bool {
    if is_direct_operator_authorized(state, headers) {
        return true;
    }
    if !is_delegated_operator_authorized(state, headers) {
        return false;
    }
    if state.identity.mode == ServerIdentityMode::TrustedGateway {
        return headers
            .get("x-morphz-principal")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|principal_id| validate_principal_id(principal_id).is_ok());
    }
    true
}

fn constant_time_token_eq(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    let mut diff = left.len() ^ right.len();
    let len = left.len().max(right.len());
    for index in 0..len {
        let a = left.get(index).copied().unwrap_or(0);
        let b = right.get(index).copied().unwrap_or(0);
        diff |= usize::from(a ^ b);
    }
    diff == 0
}

/// Allows an already-authorized trusted-gateway caller to supply the
/// operator token in `X-Morphz-Operator-Token` for operator-gated per-request
/// options without overriding `request_principal` to `default_principal()`.
pub(super) fn is_delegated_operator_authorized(state: &AppState, headers: &HeaderMap) -> bool {
    if is_direct_operator_authorized(state, headers) {
        return true;
    }
    if !is_gateway_token_authorized(state, headers) {
        return false;
    }
    let Some(expected) = state.auth_token.as_deref() else {
        return false;
    };
    headers
        .get("x-morphz-operator-token")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|candidate| constant_time_token_eq(candidate, expected))
}

pub(super) fn token_is_authorized(expected: Option<&str>, headers: &HeaderMap) -> bool {
    let Some(expected) = expected else {
        return true;
    };

    // URL query tokens are intentionally never accepted here; browsers must
    // exchange a short-lived one-time ticket via `POST /api/auth/ticket`.
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    bearer.is_some_and(|candidate| constant_time_token_eq(candidate, expected))
}
