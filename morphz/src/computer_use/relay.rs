//! Ephemeral one-shot call/reply bridge. No history, persistent screenshots,
//! queued keystroke replay, new Edge listener, or ambient desktop access.
use super::{control::nonce, Control, Result, Work};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Packet {
    pub(crate) id: String,
    pub(crate) work: Work,
    pub(crate) window: String,
    pub(crate) command: Control,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Reply {
    pub(crate) id: String,
    pub(crate) result: std::result::Result<Value, String>,
}

struct Waiting {
    node: String,
    reply: oneshot::Sender<Reply>,
}

#[derive(Default)]
pub(crate) struct Relay {
    connections: Mutex<HashMap<String, mpsc::Sender<Packet>>>,
    waiting: Mutex<HashMap<String, Waiting>>,
}

struct Pending<'a>(&'a Relay, String);
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.0.waiting.lock() {
            pending.remove(&self.1);
        }
    }
}

impl Relay {
    pub(crate) fn connect(&self, node: &str) -> Result<mpsc::Receiver<Packet>> {
        let mut connections = self
            .connections
            .lock()
            .map_err(|_| "connection registry unavailable")?;
        connections.retain(|_, tx| !tx.is_closed());
        if connections.len() >= 256 && !connections.contains_key(node) {
            return Err("computer relay is busy".into());
        }
        let (tx, rx) = mpsc::channel(8);
        connections.insert(node.to_string(), tx);
        Ok(rx)
    }

    pub(crate) fn waiting(&self, node: &str, id: &str) -> bool {
        self.waiting
            .lock()
            .is_ok_and(|pending| pending.get(id).is_some_and(|w| w.node == node))
    }

    pub(crate) async fn send(
        &self,
        node: &str,
        work: Work,
        window: String,
        command: Control,
    ) -> Result<Value> {
        let connection = self
            .connections
            .lock()
            .map_err(|_| "connection registry unavailable")?
            .get(node)
            .cloned()
            .ok_or("computer node is not connected")?;
        let id = nonce()?;
        let (tx, rx) = oneshot::channel();
        {
            let mut replies = self.waiting.lock().map_err(|_| "relay unavailable")?;
            if replies.len() >= 128 {
                return Err("computer relay is busy".into());
            }
            replies.insert(
                id.clone(),
                Waiting {
                    node: node.into(),
                    reply: tx,
                },
            );
        }
        let _guard = Pending(self, id.clone());
        connection
            .try_send(Packet {
                id,
                work,
                window,
                command,
            })
            .map_err(|_| "computer node busy or offline")?;
        let reply = tokio::time::timeout(Duration::from_secs(6), rx)
            .await
            .map_err(|_| "computer result unknown; do not replay input")??;
        reply.result.map_err(Into::into)
    }

    pub(crate) fn answer(&self, node: &str, reply: Reply) -> Result<()> {
        let mut pending = self.waiting.lock().map_err(|_| "relay unavailable")?;
        if pending.get(&reply.id).is_none_or(|wait| wait.node != node) {
            return Err("unknown or expired computer receipt".into());
        }
        pending
            .remove(&reply.id)
            .ok_or("expired computer receipt")?
            .reply
            .send(reply)
            .map_err(|_| "computer viewer disconnected".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn reply_bound_to_authenticated_node_and_removed_on_cancel() {
        let relay = Relay::default();
        let mut rx = relay.connect("node-a").unwrap();
        let work = crate::computer_use::tests::owner();
        let call = || {
            relay.send(
                "node-a",
                work.clone(),
                "window".into(),
                Control::View {
                    thumbnail: true,
                    key: None,
                },
            )
        };
        let (result, ()) = tokio::join!(call(), async {
            let id = rx.recv().await.unwrap().id;
            let response = || Reply {
                id: id.clone(),
                result: Ok(Value::Bool(true)),
            };
            assert!(relay.answer("node-b", response()).is_err());
            relay.answer("node-a", response()).unwrap();
            assert!(relay.answer("node-a", response()).is_err());
        });
        assert_eq!(result.unwrap(), Value::Bool(true));
        let mut future = Box::pin(call());
        let id = tokio::select! {
            _=&mut future=>panic!("unexpected response"),
            item=rx.recv()=>item.unwrap().id,
        };
        drop(future);
        assert!(!relay.waiting("node-a", &id));
    }
}
