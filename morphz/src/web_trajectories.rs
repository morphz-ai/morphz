//! HTTP endpoints for Agent Trajectory export, verification, verifier/reward
//! commit, and training-episode derivation (wrapping `MorphzSdk`).
use super::*;
use crate::trajectory::{
    AgentTrajectoryBundle, CommitRewardRecord, CommitVerifierResult, TrainingEpisode,
    TrajectoryExportRequest, TrajectoryRights, DEFAULT_TRAJECTORY_MAX_BYTES,
    DEFAULT_TRAJECTORY_MAX_EVENTS,
};

#[derive(Debug, serde::Deserialize)]
pub(super) struct ExportTrajectoryHttpRequest {
    #[serde(default)]
    objective_id: Option<String>,
    #[serde(default)]
    activation_id: Option<String>,
    #[serde(default)]
    start_time: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default)]
    end_time: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default = "default_trajectory_max_events")]
    max_events: usize,
    #[serde(default = "default_trajectory_max_bytes")]
    max_bytes: usize,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default = "default_trajectory_profiles")]
    profiles: Vec<String>,
    #[serde(default = "default_trajectory_true")]
    include_payloads: bool,
    #[serde(default)]
    include_user_content: bool,
    #[serde(default)]
    rights: TrajectoryRights,
}

fn default_trajectory_max_events() -> usize {
    DEFAULT_TRAJECTORY_MAX_EVENTS
}

fn default_trajectory_max_bytes() -> usize {
    DEFAULT_TRAJECTORY_MAX_BYTES
}

fn default_trajectory_profiles() -> Vec<String> {
    vec!["AT-Core".to_string()]
}

const fn default_trajectory_true() -> bool {
    true
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct CommitVerifierHttpRequest {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    objective_id: Option<String>,
    verifier: String,
    verifier_version: String,
    checked_property: String,
    evidence_refs: Vec<String>,
    status: String,
    output: serde_json::Value,
    producer: String,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct CommitRewardHttpRequest {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    objective_id: Option<String>,
    policy: String,
    policy_version: String,
    sources: Vec<String>,
    scope: String,
    attribution_target: String,
    signal_type: String,
    value: serde_json::Value,
    aggregation: String,
    producer: String,
    timing: String,
}

pub(super) async fn export_context_trajectory(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<ExportTrajectoryHttpRequest>,
) -> Response {
    if !is_operator_authorized(&state, &headers, None) {
        return unauthorized_response();
    }
    if let Err(error) = validate_identifier("context_id", &context_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let export_request = TrajectoryExportRequest {
        context_id,
        objective_id: request.objective_id,
        activation_id: request.activation_id,
        start_time: request.start_time,
        end_time: request.end_time,
        max_events: request.max_events,
        max_bytes: request.max_bytes,
        cursor: request.cursor,
        profiles: request.profiles,
        include_payloads: request.include_payloads,
        include_user_content: request.include_user_content,
        rights: request.rights,
    };
    match state.sdk.export_agent_trajectory(export_request).await {
        Ok(bundle) => Json(bundle).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn verify_trajectory(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(bundle): Json<AgentTrajectoryBundle>,
) -> Response {
    if !is_operator_authorized(&state, &headers, None) {
        return unauthorized_response();
    }
    Json(state.sdk.verify_agent_trajectory(&bundle)).into_response()
}

pub(super) async fn commit_verifier_result(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<CommitVerifierHttpRequest>,
) -> Response {
    if !is_operator_authorized(&state, &headers, None) {
        return unauthorized_response();
    }
    if let Err(error) = validate_identifier("context_id", &context_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let input = CommitVerifierResult {
        context_id,
        session_id: request.session_id,
        objective_id: request.objective_id,
        verifier: request.verifier,
        verifier_version: request.verifier_version,
        checked_property: request.checked_property,
        evidence_refs: request.evidence_refs,
        status: request.status,
        output: request.output,
        producer: request.producer,
    };
    match state.sdk.commit_trajectory_verifier_result(input).await {
        Ok(event) => (StatusCode::CREATED, Json(json!({ "event": event }))).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn commit_reward_record(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<CommitRewardHttpRequest>,
) -> Response {
    if !is_operator_authorized(&state, &headers, None) {
        return unauthorized_response();
    }
    if let Err(error) = validate_identifier("context_id", &context_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let input = CommitRewardRecord {
        context_id,
        session_id: request.session_id,
        objective_id: request.objective_id,
        policy: request.policy,
        policy_version: request.policy_version,
        sources: request.sources,
        scope: request.scope,
        attribution_target: request.attribution_target,
        signal_type: request.signal_type,
        value: request.value,
        aggregation: request.aggregation,
        producer: request.producer,
        timing: request.timing,
    };
    match state.sdk.commit_trajectory_reward_record(input).await {
        Ok(event) => (StatusCode::CREATED, Json(json!({ "event": event }))).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn derive_training_episode(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(bundle): Json<AgentTrajectoryBundle>,
) -> Response {
    if !is_operator_authorized(&state, &headers, None) {
        return unauthorized_response();
    }
    match state.sdk.derive_training_episode(&bundle) {
        Ok(episode) => Json(episode).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

pub(super) async fn verify_training_episode(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(episode): Json<TrainingEpisode>,
) -> Response {
    if !is_operator_authorized(&state, &headers, None) {
        return unauthorized_response();
    }
    Json(state.sdk.verify_training_episode(&episode)).into_response()
}
