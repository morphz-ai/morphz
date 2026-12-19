use super::{EdgeGatewayClient, EdgeNodeCredentials, EdgeNodeError, MorphzRuntime};
use crate::computer_use::relay::{Packet, Reply};
use futures_util::StreamExt;
use std::time::Duration;

// The outbound event channel only carries live operator requests. It never
// occupies an execution worker or replays a previous operation on reconnect.
pub(crate) async fn run(
    gateway: EdgeGatewayClient,
    credentials: EdgeNodeCredentials,
    target: String,
    runtime: MorphzRuntime,
    mut available: tokio::sync::watch::Receiver<bool>,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> Result<(), EdgeNodeError> {
    let mut delay = 1;
    loop {
        if *shutdown.borrow() {
            return Ok(());
        }
        if !*available.borrow_and_update() {
            tokio::select! {
                change=available.changed()=>if change.is_err(){return Ok(())},
                _=shutdown.changed()=>return Ok(()),
            }
            delay = 1;
            continue;
        }
        let stream = gateway.serve_computer(&runtime, &credentials, &target);
        let result = tokio::select! {
            result=stream=>result,
            change=available.changed()=>{
                runtime.computer().disconnect().await;
                if change.is_err() { return Ok(()); }
                continue;
            },
            _=shutdown.changed()=>{
                runtime.computer().disconnect().await;
                return Ok(());
            },
        };
        runtime.computer().disconnect().await;
        match result {
            Ok(()) => delay = 1,
            Err(_) => delay = (delay * 2).min(60),
        }
        tokio::select! {
            _=tokio::time::sleep(Duration::from_secs(delay))=>{},
            change=available.changed()=>if change.is_err(){return Ok(())},
            _=shutdown.changed()=>return Ok(()),
        }
    }
}

impl EdgeGatewayClient {
    async fn serve_computer(
        &self,
        runtime: &MorphzRuntime,
        credentials: &EdgeNodeCredentials,
        target: &str,
    ) -> Result<(), EdgeNodeError> {
        let url = self.url(&format!("/api/edge/nodes/{}/computer", credentials.node_id));
        let response = self
            .authorized(self.http.get(&url), credentials)
            .await?
            .timeout(Duration::from_secs(13 * 60))
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            self.clear_connection().await;
        }
        let mut stream = response.error_for_status()?.bytes_stream();
        let mut line = Vec::new();
        // Gathering TURN candidates may take seconds. It must not hold the
        // input queue for unrelated windows. Keep ordinary inputs ordered.
        let mut offers = futures_util::stream::FuturesUnordered::new();
        loop {
            let chunk = tokio::select! {
                Some(done) = offers.next(), if !offers.is_empty() => {
                    done?;
                    continue;
                }
                chunk = stream.next() => match chunk { Some(chunk) => chunk, None => break },
            };
            let chunk = chunk?;
            for part in chunk.split_inclusive(|b| *b == b'\n') {
                if line.len() + part.len() > 131_072 {
                    return Err("oversize viewer control".into());
                }
                line.extend_from_slice(part);
                if line.last() != Some(&b'\n') {
                    continue;
                }
                let bytes = std::mem::take(&mut line);
                let Some(command) = bytes.strip_prefix(b"data:") else {
                    continue;
                };
                let packet: Packet = serde_json::from_slice(command)?;
                if packet.work.owner.target != target {
                    return Err("incorrect computer target".into());
                }
                let concurrent = matches!(
                    &packet.command,
                    crate::computer_use::Control::Offer { .. }
                        | crate::computer_use::Control::View { .. }
                );
                if concurrent && offers.len() >= 12 {
                    self.reply_computer(
                        &url,
                        credentials,
                        Reply {
                            id: packet.id,
                            result: Err("window signalling busy".into()),
                        },
                    )
                    .await?;
                    continue;
                }
                let url = &url;
                let respond = async move {
                    let result = runtime
                        .computer()
                        .dispatch(&packet.work, &packet.window, packet.command)
                        .await
                        .map_err(|e| e.to_string());
                    let reply = Reply {
                        id: packet.id,
                        result,
                    };
                    self.reply_computer(url, credentials, reply).await
                };
                if concurrent {
                    offers.push(respond);
                } else {
                    respond.await?;
                }
            }
        }
        Ok(())
    }

    async fn reply_computer(
        &self,
        url: &str,
        credentials: &EdgeNodeCredentials,
        reply: Reply,
    ) -> Result<(), EdgeNodeError> {
        // The control may already have been delivered. Never re-send
        // the request or substitute a fresh claim for this receipt.
        let response = self
            .authorized(self.http.post(url), credentials)
            .await?
            .json(&reply)
            .timeout(Duration::from_secs(5))
            .send()
            .await?;
        // A cancelled/timed-out single-window viewer request returns 409/404.
        // Drop that stale reply without tearing down the entire node SSE channel.
        if matches!(
            response.status(),
            reqwest::StatusCode::CONFLICT | reqwest::StatusCode::NOT_FOUND
        ) {
            return Ok(());
        }
        response.error_for_status()?;
        Ok(())
    }
}
