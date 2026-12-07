use super::*;

pub(super) async fn handle_cognitive_coordination_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Cognitive Coordination has no configured local participant",
            );
        };
        let local = match build_cognitive_coordination_advertisement(&state, &service).await {
            Ok(advertisement) => Some(advertisement),
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        let peers = service.refresh_peer_statuses().await;
        let active = match service.list_assignments(false, 10_000).await {
            Ok(assignments) => assignments,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        let mut assignments = active.clone();
        let mut assignment_ids = assignments
            .iter()
            .map(|assignment| assignment.id.clone())
            .collect::<std::collections::HashSet<_>>();
        let recent = match service.list_assignments(true, 50).await {
            Ok(assignments) => assignments,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        assignments.extend(
            recent
                .into_iter()
                .filter(|assignment| assignment_ids.insert(assignment.id.clone())),
        );
        // The global control surface needs lifecycle and routing metadata, not
        // the potentially large or sensitive protocol input/output payloads.
        let assignment_summaries = assignments
            .iter()
            .map(|assignment| {
                json!({
                    "id": assignment.id,
                    "kind": assignment.kind,
                    "external_id": assignment.external_id,
                    "context_id": assignment.context_id,
                    "session_id": assignment.session_id,
                    "role": assignment.role,
                    "request_id": assignment.request_id,
                    "objective_id": assignment.objective_id,
                    "counterparty_id": assignment.counterparty_id,
                    "summary": assignment.summary,
                    "status": assignment.status,
                    "status_reason": assignment.status_reason,
                    "lease_expires_at": assignment.lease_expires_at,
                    "updated_at": assignment.updated_at,
                })
            })
            .collect::<Vec<_>>();
        Json(json!({
            "available": true,
            "local": local,
            "active_assignments": active.len(),
            "assignments": assignment_summaries,
            "peers": peers,
        }))
        .into_response()
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

pub(super) async fn handle_cognitive_coordination_handshake(
    State(state): State<Arc<AppState>>,
    Json(value): Json<Value>,
) -> Response {
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    let _ = (&state, &value);
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        use crate::experimental::cognitive_coordination_network::{
            AuthenticatedEnvelope, HandshakeRequest,
        };
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Cognitive Coordination participant is not configured",
            );
        };
        let envelope: AuthenticatedEnvelope<HandshakeRequest> = match serde_json::from_value(value)
        {
            Ok(envelope) => envelope,
            Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
        };
        if let Err(error) = service
            .verify_incoming_handshake(&envelope, envelope.payload.sender_endpoint.as_deref())
            .await
        {
            return error_response(StatusCode::UNAUTHORIZED, error.to_string());
        }
        let local_authority = match service.local_authority_id() {
            Ok(authority) => authority,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        if (envelope.payload.expected_authority_id != local_authority
            && !(service.mesh_enabled() && envelope.payload.expected_authority_id.is_empty()))
            || envelope.payload.protocol_version
                != crate::experimental::cognitive_coordination::EXPERIMENT_SPEC_VERSION
        {
            return error_response(
                StatusCode::CONFLICT,
                "Cognitive Coordination target Authority or protocol version mismatch",
            );
        }
        let advertisement = match build_cognitive_coordination_advertisement(&state, &service).await
        {
            Ok(advertisement) => advertisement,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        return match service.sign_response_to(&envelope.authority_id, advertisement) {
            Ok(response) => Json(response).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

pub(super) async fn handle_cognitive_coordination_identity(
    State(state): State<Arc<AppState>>,
) -> Response {
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Coordination Mesh is not configured",
            );
        };
        return match service.identity_advertisement() {
            Ok(advertisement) => Json(advertisement).into_response(),
            Err(error) => error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    {
        let _ = state;
        error_response(
            StatusCode::NOT_IMPLEMENTED,
            "Cognitive Coordination was not compiled into this Runtime",
        )
    }
}

pub(super) async fn handle_cognitive_coordination_projection(
    State(state): State<Arc<AppState>>,
    Json(value): Json<Value>,
) -> Response {
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    let _ = (&state, &value);
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        use crate::experimental::cognitive_coordination::stable_digest;
        use crate::experimental::cognitive_coordination_network::{
            AuthenticatedEnvelope, ProjectionRequest,
        };
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "participant is not configured",
            );
        };
        let envelope: AuthenticatedEnvelope<ProjectionRequest> = match serde_json::from_value(value)
        {
            Ok(envelope) => envelope,
            Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
        };
        if let Err(error) = service.verify_incoming(&envelope) {
            return error_response(StatusCode::UNAUTHORIZED, error.to_string());
        }
        let participant = match service.participant_config() {
            Ok(participant) => participant,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        if envelope.payload.target_authority_id != participant.authority_id {
            return error_response(StatusCode::CONFLICT, "projection target Authority mismatch");
        }
        let execution_session_id = coordination_evaluation_session_id(
            &envelope.payload.request_id,
            &participant.authority_id,
        );
        if let Err(error) = ensure_coordination_evaluation_session(
            &state,
            participant,
            &execution_session_id,
            &envelope.payload.request_id,
        )
        .await
        {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
        let projection = match state
            .sdk
            .context_projection_as_operator(&participant.context_id, &execution_session_id)
            .await
        {
            Ok(projection) => projection,
            Err(error) => return sdk_error_response(error),
        };
        let digest = match stable_digest(&projection) {
            Ok(digest) => digest,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        let snapshot = crate::experimental::cognitive_coordination::ProjectionSnapshot {
            context_id: participant.context_id.clone(),
            session_id: execution_session_id,
            context_version: projection.state.version,
            digest,
        };
        return match service.sign_response_to(&envelope.authority_id, snapshot) {
            Ok(response) => Json(response).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

pub(super) async fn handle_cognitive_coordination_evaluate(
    State(state): State<Arc<AppState>>,
    Json(value): Json<Value>,
) -> Response {
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    let _ = (&state, &value);
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        use crate::experimental::cognitive_coordination::CognitiveEvaluationTransport as _;
        use crate::experimental::cognitive_coordination_network::{
            AuthenticatedEnvelope, RemoteEvaluationRequest, RemoteEvaluationResponse,
            COORDINATION_ASSIGNMENT_PARTICIPANT_ROLE,
        };
        use crate::memory::WorkAssignmentStatus;
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "participant is not configured",
            );
        };
        let envelope: AuthenticatedEnvelope<RemoteEvaluationRequest> =
            match serde_json::from_value(value) {
                Ok(envelope) => envelope,
                Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
            };
        if let Err(error) = service.verify_incoming(&envelope) {
            return error_response(StatusCode::UNAUTHORIZED, error.to_string());
        }
        let sender_authority_id = envelope.authority_id.clone();
        let participant = match service.participant_config() {
            Ok(participant) => participant.clone(),
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        let assignment = envelope.payload.assignment;
        if assignment.participant.authority_id != participant.authority_id
            || assignment.participant.agent_id != participant.agent_id
            || assignment.participant.context_id != participant.context_id
        {
            return error_response(
                StatusCode::CONFLICT,
                "Evaluation Assignment does not match this participant's advertised identity",
            );
        }
        let advertisement = match build_cognitive_coordination_advertisement(&state, &service).await
        {
            Ok(advertisement) => advertisement,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        if let Err(error) = validate_remote_model_request(
            &assignment.model,
            &advertisement.participant.model_profiles,
        ) {
            return error_response(StatusCode::BAD_REQUEST, error);
        }
        let ephemeral_session_id =
            coordination_evaluation_session_id(&assignment.request_id, &participant.authority_id);
        if assignment.participant.session_id != ephemeral_session_id
            || assignment.projection.session_id != ephemeral_session_id
            || assignment.projection.context_id != participant.context_id
        {
            return error_response(
                StatusCode::CONFLICT,
                "Evaluation Assignment does not match its request-scoped execution Session",
            );
        }
        if let Err(error) = ensure_coordination_evaluation_session(
            &state,
            &participant,
            &ephemeral_session_id,
            &assignment.request_id,
        )
        .await
        {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
        let assignment_start = match service
            .begin_assignment(
                &assignment,
                &participant.agent_id,
                &participant.context_id,
                &ephemeral_session_id,
                COORDINATION_ASSIGNMENT_PARTICIPANT_ROLE,
                &sender_authority_id,
            )
            .await
        {
            Ok(record) => record,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        if let Some(existing) = assignment_start.as_ref().filter(|result| !result.created) {
            if existing.record.status == WorkAssignmentStatus::Succeeded {
                if let Some(output) = existing.record.output.clone() {
                    let draft = match serde_json::from_value(output) {
                        Ok(draft) => draft,
                        Err(error) => {
                            return error_response(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                error.to_string(),
                            )
                        }
                    };
                    let response = RemoteEvaluationResponse {
                        draft,
                        effective_model: assignment.model,
                    };
                    return match service.sign_response_to(&sender_authority_id, response) {
                        Ok(response) => Json(response).into_response(),
                        Err(error) => {
                            error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                        }
                    };
                }
            }
            return error_response(
                StatusCode::CONFLICT,
                format!(
                    "Evaluation Assignment '{}' already has status '{}' and cannot execute twice",
                    existing.record.external_id,
                    existing.record.status.as_str(),
                ),
            );
        }
        let assignment_record = assignment_start.map(|result| result.record);
        service.register_active_assignment(&assignment.assignment_id, &ephemeral_session_id);
        let permit = match crate::experimental::require_enabled(
            &state.runtime.config().experimental.enabled,
            crate::experimental::COGNITIVE_COORDINATION,
        ) {
            Ok(permit) => permit,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        let transport =
            crate::experimental::cognitive_coordination_sdk::SdkEvaluationTransport::new(
                permit,
                state.sdk.clone(),
                state.sdk.default_principal().clone(),
                service.request_timeout(),
            );
        let evaluated = transport.evaluate(&assignment).await;
        service.finish_active_assignment(&assignment.assignment_id);
        let draft = match evaluated {
            Ok(draft) => {
                let persisted = match service
                    .transition_assignment(
                        assignment_record,
                        WorkAssignmentStatus::Succeeded,
                        serde_json::to_value(&draft).ok(),
                        None,
                    )
                    .await
                {
                    Ok(record) => record,
                    Err(error) => {
                        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                    }
                };
                if let Some(record) = persisted {
                    if record.status != WorkAssignmentStatus::Succeeded {
                        return error_response(
                            StatusCode::CONFLICT,
                            format!(
                                "Evaluation Assignment '{}' completed locally after its durable status became '{}'",
                                record.external_id,
                                record.status.as_str(),
                            ),
                        );
                    }
                }
                draft
            }
            Err(error) => {
                if let Err(store_error) = service
                    .transition_assignment(
                        assignment_record,
                        WorkAssignmentStatus::Failed,
                        None,
                        Some(error.to_string()),
                    )
                    .await
                {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!(
                            "{error}; additionally failed to persist Assignment outcome: {store_error}"
                        ),
                    );
                }
                let _ = state
                    .runtime
                    .cancel_session_durable(
                        &ephemeral_session_id,
                        "remote Cognitive Coordination Evaluation failed or timed out",
                    )
                    .await;
                return error_response(StatusCode::BAD_GATEWAY, error.to_string());
            }
        };
        let response = RemoteEvaluationResponse {
            draft,
            effective_model: assignment.model,
        };
        return match service.sign_response_to(&sender_authority_id, response) {
            Ok(response) => Json(response).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

pub(super) async fn handle_cognitive_coordination_cancel(
    State(state): State<Arc<AppState>>,
    Json(value): Json<Value>,
) -> Response {
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    let _ = (&state, &value);
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        use crate::experimental::cognitive_coordination_network::{
            AuthenticatedEnvelope, CancelEvaluationRequest, CancelEvaluationResponse,
        };
        use crate::memory::WorkAssignmentStatus;
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "participant is not configured",
            );
        };
        let envelope: AuthenticatedEnvelope<CancelEvaluationRequest> =
            match serde_json::from_value(value) {
                Ok(envelope) => envelope,
                Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
            };
        if let Err(error) = service.verify_incoming(&envelope) {
            return error_response(StatusCode::UNAUTHORIZED, error.to_string());
        }
        let sender_authority_id = envelope.authority_id.clone();
        if service.local_authority_id().ok() != Some(envelope.payload.target_authority_id.as_str())
        {
            return error_response(
                StatusCode::CONFLICT,
                "cancellation target Authority mismatch",
            );
        }
        let assignment_record = match service
            .participant_assignment(&envelope.payload.assignment_id)
            .await
        {
            Ok(record) => record,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        let transitioned = match service
            .transition_assignment(
                assignment_record.clone(),
                WorkAssignmentStatus::Cancelled,
                None,
                Some("Remote coordinator cancelled this Cognitive Evaluation".to_string()),
            )
            .await
        {
            Ok(record) => record,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        let cancellation_won = transitioned
            .as_ref()
            .is_some_and(|record| record.status == WorkAssignmentStatus::Cancelled);
        let session_id = service
            .active_assignment_session(&envelope.payload.assignment_id)
            .or_else(|| {
                assignment_record
                    .as_ref()
                    .filter(|record| !record.status.is_terminal())
                    .map(|record| record.session_id.clone())
            });
        let cancelled = if cancellation_won {
            if let Some(session_id) = session_id {
                match state
                    .runtime
                    .cancel_session_durable(
                        &session_id,
                        "remote coordinator cancelled this Cognitive Evaluation",
                    )
                    .await
                {
                    Ok(_) => true,
                    Err(error) => {
                        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                    }
                }
            } else {
                true
            }
        } else {
            false
        };
        service.finish_active_assignment(&envelope.payload.assignment_id);
        return match service.sign_response_to(
            &sender_authority_id,
            CancelEvaluationResponse {
                assignment_id: envelope.payload.assignment_id,
                cancelled,
            },
        ) {
            Ok(response) => Json(response).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

#[cfg(feature = "experimental-cognitive-coordination")]
pub(super) async fn build_cognitive_coordination_advertisement(
    state: &AppState,
    service: &crate::experimental::cognitive_coordination_network::CognitiveCoordinationNetworkService,
) -> Result<
    crate::experimental::cognitive_coordination_network::HandshakeAdvertisement,
    Box<dyn std::error::Error + Send + Sync>,
> {
    use crate::experimental::cognitive_coordination::{
        ModelExecutionProfile, ParticipantDescriptor, EXPERIMENT_SPEC_VERSION,
    };
    let participant = service.participant_config()?;
    if state.runtime.identity().agent_id != participant.agent_id
        || state.runtime.identity().context_id != participant.context_id
    {
        return Err("configured participant Agent/Context identity is inconsistent".into());
    }
    let effective_default = state.runtime.model();
    let mut allowed = participant.allowed_model_routes.clone();
    allowed.insert(effective_default);
    let max_output_tokens = state.runtime.config().llm.max_output_tokens.map(u64::from);
    let model_profiles = state
        .runtime
        .inference_model_options()
        .await?
        .into_iter()
        .filter(|option| allowed.contains(&option.id))
        .map(|option| ModelExecutionProfile {
            route: option.id,
            label: option.label,
            physical_models: option.physical_models,
            supported_reasoning_efforts: option.supported_reasoning_efforts,
            context_window: None,
            max_output_tokens,
        })
        .collect();
    let issued_at = chrono::Utc::now();
    let expires_at =
        issued_at + chrono::Duration::seconds(i64::try_from(service.config().handshake_ttl_secs)?);
    Ok(
        crate::experimental::cognitive_coordination_network::HandshakeAdvertisement {
            protocol_version: EXPERIMENT_SPEC_VERSION.to_string(),
            supported_operations: vec!["evaluate".to_string(), "cancel".to_string()],
            participant: ParticipantDescriptor {
                authority_id: participant.authority_id.clone(),
                agent_id: participant.agent_id.clone(),
                context_id: participant.context_id.clone(),
                session_id: String::new(),
                capabilities: participant.capabilities.clone(),
                model_profiles,
                default_model:
                    crate::experimental::cognitive_coordination::EvaluationModelRequest {
                        route: Some(state.runtime.model()),
                        reasoning_effort: state
                            .runtime
                            .effective_reasoning_effort()
                            .map(|effort| effort.as_str().to_string()),
                    },
                max_token_budget: participant.max_token_budget,
                priority: participant.priority,
                enabled: true,
            },
            issued_at,
            expires_at,
        },
    )
}

#[cfg(feature = "experimental-cognitive-coordination")]
pub(super) fn validate_remote_model_request(
    request: &crate::experimental::cognitive_coordination::EvaluationModelRequest,
    profiles: &[crate::experimental::cognitive_coordination::ModelExecutionProfile],
) -> Result<(), String> {
    if request.is_default() {
        return Ok(());
    }
    let eligible = profiles
        .iter()
        .filter(|profile| {
            request
                .route
                .as_deref()
                .is_none_or(|route| profile.route == route)
        })
        .collect::<Vec<_>>();
    if eligible.is_empty() {
        return Err("requested model route is not advertised by this participant".to_string());
    }
    if let Some(effort) = request.reasoning_effort.as_deref() {
        if !eligible.iter().any(|profile| {
            profile
                .supported_reasoning_efforts
                .as_ref()
                .is_some_and(|levels| levels.iter().any(|level| level == effort))
        }) {
            return Err(format!(
                "reasoning effort '{effort}' is not advertised by the requested model route"
            ));
        }
    }
    Ok(())
}

#[cfg(feature = "experimental-cognitive-coordination")]
pub(super) fn coordination_evaluation_session_id(request_id: &str, authority_id: &str) -> String {
    let digest = Sha256::digest(format!("{request_id}\0{authority_id}").as_bytes());
    format!(
        "coord-eval-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&digest[..18])
    )
}

#[cfg(feature = "experimental-cognitive-coordination")]
pub(super) async fn ensure_coordination_evaluation_session(
    state: &AppState,
    participant: &crate::config::CognitiveCoordinationParticipantConfig,
    session_id: &str,
    request_id: &str,
) -> Result<(), crate::runtime::RuntimeError> {
    state
        .runtime
        .ensure_session(NewSession {
            id: session_id.to_string(),
            agent_id: participant.agent_id.clone(),
            context_id: participant.context_id.clone(),
            parent_session_id: None,
            title: format!("Coordination {request_id}"),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;
    Ok(())
}
