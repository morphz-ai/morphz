//! Ephemeral one-shot call/reply bridge. No history, persistent screenshots,
//! queued keystroke replay, new Edge listener, or ambient desktop access.
use super::{control::nonce, Control, Input, Result, Work};
use crate::memory::{ExecutionNodeRecord, ExecutionNodeStatus};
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

// An extension only handles input inside the observed tab. It has no native
// menu, desktop focus, direct WebRTC stream, or OS clipboard endpoint.
pub(crate) fn tab_control(window: &str, command: &Control) -> bool {
    if !window
        .strip_prefix("tab:")
        .is_some_and(crate::browser_use::page_id)
    {
        return false;
    }
    let token = |s: &str| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit());
    match command {
        Control::View {
            previous,
            key,
            menu_offset: None,
            ..
        } => previous.as_deref().is_none_or(token) && key.as_deref().is_none_or(token),
        Control::Take { epoch } | Control::Stop { epoch } => token(epoch),
        Control::Pause { key } | Control::HandBack { key } => token(key),
        Control::Input {
            input,
            frame,
            key,
            sequence,
        } => {
            token(key)
                && token(frame)
                && (1..=9_007_199_254_740_991).contains(sequence)
                && input.controller_input()
                && !matches!(input, Input::Focus {} | Input::MenuItem { .. })
                && input.validate().is_ok()
        }
        _ => false,
    }
}

pub(crate) fn viewer_node(node: &ExecutionNodeRecord) -> bool {
    let browser = crate::browser_edge::is_browser_edge(&node.id);
    if browser
        && (node.status != ExecutionNodeStatus::Online
            || node.metadata["node_class"] != "browser"
            || node
                .last_seen_at
                .is_none_or(|at| at < crate::browser_edge::freshness_cutoff()))
    {
        return false;
    }
    node.capabilities
        .iter()
        .any(|c| c == crate::host_tools::BROWSER_USE || (!browser && c == super::TOOL))
}

impl Packet {
    // Recheck on delivery, including after a credential or capability change
    // while this SSE connection was waiting. No caller supplies this owner.
    pub(crate) fn allowed_for(&self, node: &ExecutionNodeRecord) -> bool {
        let browser = crate::browser_edge::is_browser_edge(&node.id);
        let owner = &self.work.owner;
        viewer_node(node)
            && node
                .capabilities
                .iter()
                .any(|c| c == super::viewer_capability(&self.window))
            && browser == crate::browser_edge::is_browser_edge(&owner.target)
            && (!browser
                || (owner.target == node.id
                    && owner.principal == node.owner_principal_id
                    && node.metadata["session_id"].as_str() == Some(owner.session.as_str())
                    && tab_control(&self.window, &self.command)))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Reply {
    pub(crate) id: String,
    pub(crate) result: std::result::Result<Value, String>,
}

struct Waiting {
    node: String,
    stream: mpsc::WeakSender<Packet>,
    reply: oneshot::Sender<Reply>,
}

impl Waiting {
    fn current(&self, node: &str) -> bool {
        self.node == node && self.stream.upgrade().is_some_and(|tx| !tx.is_closed())
    }
}

#[derive(Default)]
pub(crate) struct Relay {
    connections: Mutex<HashMap<String, mpsc::Sender<Packet>>>,
    waiting: Mutex<HashMap<String, Waiting>>,
    connected: tokio::sync::Notify,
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
        // A previous reader may already have closed and been pruned above.
        // A new stream can never acknowledge commands sent over the old one.
        connections.insert(node.to_string(), tx);
        self.cancel_pending(node);
        self.connected.notify_waiters();
        Ok(rx)
    }

    // A node has exactly one current connection credential. Retire its
    // stream at rotation, not on the next input (which could be minutes later).
    pub(crate) fn invalidate(&self, node: &str) {
        if let Ok(mut connections) = self.connections.lock() {
            connections.remove(node);
            self.cancel_pending(node);
        }
    }

    fn cancel_pending(&self, node: &str) {
        if let Ok(mut waiting) = self.waiting.lock() {
            waiting.retain(|_, item| item.node != node);
        }
    }

    async fn ready(&self, node: &str) -> Result<()> {
        loop {
            let connected = self.connected.notified();
            if self
                .connections
                .lock()
                .map_err(|_| "connection registry unavailable")?
                .get(node)
                .is_some_and(|tx| !tx.is_closed())
            {
                return Ok(());
            }
            connected.await;
        }
    }

    pub(crate) fn waiting(&self, node: &str, id: &str) -> bool {
        self.waiting
            .lock()
            .is_ok_and(|pending| pending.get(id).is_some_and(|w| w.current(node)))
    }

    pub(crate) async fn send(
        &self,
        node: &str,
        work: Work,
        window: String,
        command: Control,
    ) -> Result<Value> {
        // Only a new, passive view may wait for a channel. Never queue
        // a click, takeover or handback for a future connection.
        if matches!(command, Control::View { key: None, .. }) {
            tokio::time::timeout(Duration::from_secs(2), self.ready(node))
                .await
                .map_err(|_| "computer node is not connected")??;
        }
        let id = nonce()?;
        let (tx, rx) = oneshot::channel();
        let _guard = Pending(self, id.clone());
        {
            let connections = self
                .connections
                .lock()
                .map_err(|_| "connection registry unavailable")?;
            let connection = connections
                .get(node)
                .ok_or("computer node is not connected")?;
            let mut replies = self.waiting.lock().map_err(|_| "relay unavailable")?;
            if replies.len() >= 128 {
                return Err("computer relay is busy".into());
            }
            replies.insert(
                id.clone(),
                Waiting {
                    node: node.into(),
                    stream: connection.downgrade(),
                    reply: tx,
                },
            );
            connection
                .try_send(Packet {
                    id,
                    work,
                    window,
                    command,
                })
                .map_err(|_| "computer node busy or offline")?;
        }
        let reply = tokio::time::timeout(Duration::from_secs(6), rx)
            .await
            .map_err(|_| "computer result unknown; do not replay input")??;
        reply.result.map_err(Into::into)
    }

    pub(crate) fn answer(&self, node: &str, reply: Reply) -> Result<()> {
        let mut pending = self.waiting.lock().map_err(|_| "relay unavailable")?;
        if pending
            .get(&reply.id)
            .is_none_or(|wait| !wait.current(node))
        {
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
    use serde_json::json;

    #[test]
    fn browser_edge_viewer_sse_needs_this_device_owner_and_session() {
        let mut work = crate::computer_use::tests::owner();
        work.owner.target = "browser-edge-test".into();
        let now = chrono::Utc::now();
        let mut node = ExecutionNodeRecord {
            id: work.owner.target.clone(),
            revision: 1,
            owner_principal_id: work.owner.principal.clone(),
            name: "test".into(),
            status: ExecutionNodeStatus::Online,
            device_key_fingerprint: String::new(),
            device_public_key: String::new(),
            protocol_version: 1,
            platform: Some("browser".into()),
            capabilities: vec![crate::host_tools::BROWSER_USE.into()],
            metadata: json!({"node_class":"browser","session_id":work.owner.session}),
            created_at: now,
            updated_at: now,
            last_seen_at: Some(now),
        };
        let mut packet = Packet {
            id: nonce().unwrap(),
            window: "tab:fcd217d2-0dcf-4109-b914-4065dbcef2bc".into(),
            work,
            command: Control::View {
                previous: None,
                thumbnail: false,
                key: None,
                menu_offset: None,
            },
        };
        assert!(packet.allowed_for(&node));
        node.capabilities.push(super::super::TOOL.into());
        packet.window = "811-41-678-8".into();
        assert!(!packet.allowed_for(&node));
        packet.window = "tab:fcd217d2-0dcf-4109-b914-4065dbcef2bc".into();
        packet.work.owner.session = "another".into();
        assert!(!packet.allowed_for(&node));
        packet.work.owner.session = "session".into();
        packet.work.owner.principal = "other".into();
        assert!(!packet.allowed_for(&node));
        packet.work.owner.principal = "principal".into();
        packet.work.owner.target = "browser-edge-other".into();
        assert!(!packet.allowed_for(&node));
        node.capabilities.remove(0);
        assert!(!viewer_node(&node));
    }

    #[test]
    fn browser_edge_viewer_accepts_tab_gestures_but_never_rtc_or_mac_controls() {
        let tab = "tab:fcd217d2-0dcf-4109-b914-4065dbcef2bc";
        let token = nonce().unwrap();
        let input = |input| Control::Input {
            key: token.clone(),
            frame: token.clone(),
            sequence: 1,
            input,
        };
        assert!(tab_control(
            tab,
            &input(Input::Type {
                text: "你好".into()
            })
        ));
        assert!(!tab_control(tab, &input(Input::Click { x: 1.5, y: 0.1 })));
        assert!(!tab_control(tab, &input(Input::MenuItem { index: 0 })));
        assert!(!tab_control(tab, &input(Input::Focus {})));
        assert!(!tab_control(
            tab,
            &input(Input::ClipboardWrite {
                text: "private".into()
            })
        ));
        assert!(!tab_control(
            tab,
            &Control::Renew {
                peer: token.clone(),
                input: true
            }
        ));
        assert!(!tab_control(
            tab,
            &Control::Offer {
                epoch: token.clone(),
                key: None,
                offer: "offer".into()
            }
        ));
        assert!(!tab_control(
            tab,
            &Control::Hangup {
                peer: token.clone()
            }
        ));
        assert!(!tab_control("tab:invalid", &Control::Take { epoch: token }));
    }

    #[tokio::test]
    async fn rotation_drops_old_stream_and_never_resubmits_pending_control() {
        let relay = Relay::default();
        let who = crate::computer_use::tests::owner();
        let mut old = relay.connect("mac").unwrap();
        let take = || {
            relay.send(
                "mac",
                who.clone(),
                "win".into(),
                Control::Take {
                    epoch: "epoch".into(),
                },
            )
        };
        let (res, ()) = tokio::join!(take(), async {
            let id = old.recv().await.unwrap().id;
            relay.invalidate("mac");
            assert!(old.recv().await.is_none());
            assert!(!relay.waiting("mac", &id));
        });
        assert!(res.is_err());
        assert!(take().await.is_err());

        let initial = relay.send(
            "mac",
            who,
            "win".into(),
            Control::View {
                previous: None,
                menu_offset: None,
                key: None,
                thumbnail: true,
            },
        );
        let (res, ()) = tokio::join!(initial, async {
            tokio::task::yield_now().await;
            let mut current = relay.connect("mac").unwrap();
            let packet = current.recv().await.unwrap();
            assert!(matches!(packet.command, Control::View { .. }));
            assert!(current.try_recv().is_err());
            relay
                .answer(
                    "mac",
                    Reply {
                        id: packet.id,
                        result: Ok(Value::Bool(true)),
                    },
                )
                .unwrap();
        });
        assert_eq!(res.unwrap(), Value::Bool(true));
    }

    #[tokio::test]
    async fn receipt_expires_on_natural_disconnect_before_or_after_reconnect() {
        let relay = Relay::default();
        let mut old = relay.connect("mac").unwrap();
        let call = relay.send(
            "mac",
            crate::computer_use::tests::owner(),
            "window".into(),
            Control::Take {
                epoch: "epoch".into(),
            },
        );
        let (result, ()) = tokio::join!(call, async {
            let id = old.recv().await.unwrap().id;
            let late = || Reply {
                id: id.clone(),
                result: Ok(Value::Bool(true)),
            };
            drop(old);
            assert!(!relay.waiting("mac", &id));
            assert!(relay.answer("mac", late()).is_err());
            let mut replacement = relay.connect("mac").unwrap();
            assert!(relay.answer("mac", late()).is_err());
            assert!(replacement.try_recv().is_err());
        });
        assert!(result.is_err());
    }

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
                    previous: None,
                    menu_offset: None,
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
