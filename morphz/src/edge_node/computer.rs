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
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> Result<(), EdgeNodeError> {
    let mut delay = 1;
    loop {
        if *shutdown.borrow() {
            return Ok(());
        }
        let stream = gateway.serve_computer(&runtime, &credentials, &target);
        let result = tokio::select! {
            result=stream=>result,
            _=shutdown.changed()=>return Ok(()),
        };
        runtime.computer().disconnect().await;
        match result {
            Ok(()) => delay = 1,
            Err(_) => delay = (delay * 2).min(60),
        }
        tokio::select! {
            _=tokio::time::sleep(Duration::from_secs(delay))=>{},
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
        while let Some(chunk) = stream.next().await {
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
                let result = runtime
                    .computer()
                    .control(&packet.work, &packet.window, packet.command)
                    .await
                    .map_err(|e| e.to_string());
                let reply = Reply {
                    id: packet.id,
                    result,
                };
                // The control may already have been delivered. Never re-send
                // the request or substitute a fresh claim for this receipt.
                self.authorized(self.http.post(&url), credentials)
                    .await?
                    .json(&reply)
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await?
                    .error_for_status()?;
            }
        }
        Ok(())
    }
}
