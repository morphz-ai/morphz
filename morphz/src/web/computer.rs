use super::*;
use crate::computer_use::{relay::Reply, Control};
use axum::response::sse::{Event as StreamEvent, KeepAlive, Sse};

pub(super) async fn control(
    State(state): State<Arc<AppState>>,
    Path(job): Path<String>,
    headers: HeaderMap,
    Json(command): Json<Control>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(p) => p,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .computer_control(&principal.principal_id, &job, command)
        .await
    {
        Ok(value) => ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn node_token(state: &AppState, node: &str, headers: &HeaderMap) -> Result<String, Response> {
    let token = node_device_token(headers)?;
    let provider = state
        .sdk
        .authenticate_node(node, token)
        .await
        .map_err(sdk_error_response)?;
    if crate::browser_edge::is_browser_edge(node)
        || !provider.capabilities.iter().any(|c| {
            matches!(
                c.as_str(),
                crate::computer_use::TOOL | crate::host_tools::BROWSER_USE
            )
        })
    {
        return Err(StatusCode::FORBIDDEN.into_response());
    }
    Ok(token.to_string())
}

pub(super) async fn connect(
    State(state): State<Arc<AppState>>,
    Path(node): Path<String>,
    headers: HeaderMap,
    #[cfg(feature = "remote-store")] permit: Option<
        axum::Extension<Arc<crate::memory::remote::host_lifecycle::RequestPermit>>,
    >,
) -> Response {
    let token = match node_token(&state, &node, &headers).await {
        Ok(token) => token,
        Err(response) => return response,
    };
    let rx = match state.runtime.computer().relay.connect(&node) {
        Ok(rx) => rx,
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };
    #[cfg(feature = "remote-store")]
    if let Some(axum::Extension(permit)) = &permit {
        let _ = permit.pause_empty_edge_poll();
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12 * 60);
    let stream = futures_util::stream::unfold(rx, move |mut rx| {
        let state = state.clone();
        let node = node.clone();
        let token = token.clone();
        #[cfg(feature = "remote-store")]
        let permit = permit.clone();
        async move {
            loop {
                let receive = tokio::time::timeout_at(deadline, rx.recv());
                #[cfg(feature = "remote-store")]
                let packet = if let Some(axum::Extension(permit)) = &permit {
                    tokio::select! {r=receive=>r,()=permit.wait_for_parking()=>return None}
                } else {
                    receive.await
                };
                #[cfg(not(feature = "remote-store"))]
                let packet = receive.await;
                let packet = packet.ok()??;
                if !state.runtime.computer().relay.waiting(&node, &packet.id) {
                    continue;
                }
                let auth = state.sdk.authenticate_node(&node, &token).await.ok()?;
                if !auth
                    .capabilities
                    .iter()
                    .any(|c| c == crate::computer_use::viewer_capability(&packet.window))
                {
                    return None;
                }
                if !state.runtime.computer().relay.waiting(&node, &packet.id) {
                    continue;
                }
                let event = StreamEvent::default().json_data(&packet).ok()?;
                return Some((Ok::<_, std::convert::Infallible>(event), rx));
            }
        }
    });
    (
        [
            (header::CACHE_CONTROL, "no-store"),
            (
                axum::http::HeaderName::from_static("x-accel-buffering"),
                "no",
            ),
        ],
        Sse::new(stream).keep_alive(KeepAlive::default()),
    )
        .into_response()
}

pub(super) async fn answer(
    State(state): State<Arc<AppState>>,
    Path(node): Path<String>,
    headers: HeaderMap,
    Json(reply): Json<Reply>,
) -> Response {
    if let Err(response) = node_token(&state, &node, &headers).await {
        return response;
    }
    match state.runtime.computer().relay.answer(&node, reply) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(_) => StatusCode::CONFLICT.into_response(),
    }
}
