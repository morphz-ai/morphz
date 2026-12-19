//! Short-lived WebRTC transport for a single observed window. The Runtime
//! still authorizes every user input. Only the pixels and gesture payloads
//! travel directly, and no channel can promote itself to controller.
use super::{control::nonce, Computer, Control, Result, Work};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
    RTCIceGatheringState, RTCIceServer, RTCPeerConnectionState, RTCSessionDescription,
};

const LEASE: Duration = Duration::from_secs(7);
const TICKET: Duration = Duration::from_millis(1500);
const CHUNK: usize = 12 * 1024;

#[derive(Default)]
pub(super) struct Peers(Mutex<HashMap<String, Weak<Peer>>>);

pub(super) struct Peer {
    id: String,
    host: Weak<Computer>,
    work: Work,
    window: String,
    epoch: String,
    key: Option<String>,
    change: watch::Receiver<()>,
    lease: watch::Sender<Option<Instant>>,
    ticket: Mutex<Option<(String, Instant)>>,
}

impl Peers {
    pub(super) fn attach(
        &self,
        host: &Arc<Computer>,
        work: &Work,
        window: &str,
        epoch: String,
        key: Option<String>,
        change: watch::Receiver<()>,
    ) -> Result<Arc<Peer>> {
        let mut peers = self.0.lock().map_err(|_| "streams unavailable")?;
        peers.retain(|_, p| p.upgrade().is_some_and(|p| p.active()));
        if peers.len() >= 64 {
            return Err("too many open window streams".into());
        }
        let peer = Arc::new(Peer {
            id: nonce()?,
            host: Arc::downgrade(host),
            work: work.clone(),
            window: window.into(),
            epoch,
            key,
            change,
            lease: watch::channel(Some(Instant::now() + LEASE)).0,
            ticket: Mutex::new(None),
        });
        peers.insert(peer.id.clone(), Arc::downgrade(&peer));
        Ok(peer)
    }

    fn find(&self, work: &Work, window: &str, id: &str) -> Result<Arc<Peer>> {
        self.0
            .lock()
            .map_err(|_| "streams unavailable")?
            .get(id)
            .and_then(Weak::upgrade)
            .filter(|p| p.work.owner == work.owner && p.work.job == work.job && p.window == window)
            .ok_or_else(|| "no such window stream".into())
    }

    // The authenticated command carries no coordinates, text or keys. Give
    // it a one-use capability bound to this peer and current control epoch.
    pub(super) fn renew(&self, work: &Work, window: &str, id: &str, input: bool) -> Result<Value> {
        let peer = self.find(work, window, id)?;
        if !peer.active() || (input && peer.key.is_none()) {
            return Err("stream expired or read only".into());
        }
        let mut receipt = json!({"peer":id});
        if input {
            let token = nonce()?;
            *peer.ticket.lock().map_err(|_| "input unavailable")? =
                Some((token.clone(), Instant::now()));
            receipt["ticket"] = json!(token);
        }
        if !peer.lease.send_if_modified(|deadline| {
            if deadline.is_some_and(|d| d > Instant::now()) {
                *deadline = Some(Instant::now() + LEASE);
                true
            } else {
                false
            }
        }) {
            return Err("stream expired".into());
        }
        Ok(receipt)
    }
    pub(super) fn hangup(&self, work: &Work, window: &str, id: &str) -> Result<Value> {
        // A browser can close the channel before the final HTTP request arrives.
        // A lost peer has already achieved the desired state.
        let mut peers = self.0.lock().map_err(|_| "streams unavailable")?;
        if let Some(peer) = peers.get(id).and_then(Weak::upgrade) {
            if peer.work.owner != work.owner || peer.work.job != work.job || peer.window != window {
                return Err("no such window stream".into());
            }
            peer.end();
        }
        peers.remove(id);
        Ok(json!({}))
    }
    pub(super) fn disconnect(&self) {
        if let Ok(mut peers) = self.0.lock() {
            for p in peers.drain().filter_map(|(_, p)| p.upgrade()) {
                p.end();
            }
        }
    }
}

fn is_recoverable_stream_error(error: &str) -> bool {
    matches!(
        error,
        "window_stream_timeout"
            | "window_stream_busy"
            | "point_unavailable"
            | "invalid_point"
            | "invalid_drag"
            | "invalid_delta"
            | "invalid_text"
            | "unknown_key"
            | "unknown_modifier"
            | "modifiers_required"
            | "foreground_required"
            | "gesture_interrupted_check_result"
            | "menu_unavailable"
            | "menu_item_unavailable"
            | "stale_frame"
            | "stale_menu"
            | "text_unavailable"
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Packet {
    id: u32,
    ticket: Option<String>,
    command: Control,
}

impl Peer {
    fn active(&self) -> bool {
        !self.change.has_changed().unwrap_or(true)
            && self.lease.borrow().is_some_and(|d| Instant::now() < d)
    }
    fn end(&self) {
        self.lease.send_replace(None);
    }
    async fn closed(&self) {
        let mut lease = self.lease.subscribe();
        let mut change = self.change.clone();
        loop {
            let Some(deadline) = *lease.borrow_and_update() else {
                return;
            };
            tokio::select! {
                _=change.changed()=>return,
                _=tokio::time::sleep_until(deadline.into())=>if !self.active(){return},
                _=lease.changed()=>{}
            }
        }
    }

    async fn deliver(&self, kind: &str, packet: Packet) -> Result<Value> {
        if !self.active() {
            return Err("stream expired".into());
        }
        match &packet.command {
            Control::View { key, .. }
                if kind == "morphz-view" && key == &self.key && packet.ticket.is_none() => {}
            Control::Input { key, .. }
                if kind == "morphz-input" && self.key.as_ref() == Some(key) =>
            {
                let valid = self
                    .ticket
                    .lock()
                    .map_err(|_| "input unavailable")?
                    .take()
                    .is_some_and(|(token, t)| {
                        t.elapsed() <= TICKET && Some(token) == packet.ticket
                    });
                if !valid {
                    return Err("input authorization expired".into());
                }
            }
            _ => return Err("invalid stream command".into()),
        }
        let host = self.host.upgrade().ok_or("window service ended")?;
        let reply = match host
            .control_bound(&self.work, &self.window, packet.command, Some(&self.epoch))
            .await
        {
            Ok(reply) => {
                if !self.active() {
                    return Err("control ended".into());
                }
                json!({"id": packet.id, "receipt": reply})
            }
            Err(error) => {
                let message = error.to_string();
                if !self.active() || !is_recoverable_stream_error(&message) {
                    return Err(error);
                }
                // Ordinary transient/delivery errors must not tear down the peer.
                // Ownership, epoch, driver and unknown errors stay fail-closed.
                json!({"id": packet.id, "error": message})
            }
        };
        Ok(reply)
    }

    async fn channel(&self, dc: Arc<dyn DataChannel>, kind: String) -> Result<()> {
        while let Some(event) = dc.poll().await {
            match event {
                DataChannelEvent::OnMessage(msg) => {
                    if msg.data.len() > 8192 {
                        return Err("oversize stream command".into());
                    }
                    let packet: Packet = serde_json::from_slice(&msg.data)?;
                    let reply = self.deliver(&kind, packet).await?;
                    let encoded = serde_json::to_string(&reply)?;
                    if encoded.len() > 3_000_000 {
                        return Err("oversize preview".into());
                    }
                    // Reliable, ordered channels. Only one in-flight request
                    // per channel. Split UTF-8 at valid boundaries before SCTP.
                    let mut data = encoded.as_str();
                    while !data.is_empty() {
                        if !self.active() {
                            return Err("stream ended".into());
                        }
                        let n = data.floor_char_boundary(CHUNK);
                        let (part, rest) = data.split_at(n);
                        let prefix = if rest.is_empty() { '.' } else { '+' };
                        dc.send_text(&format!("{prefix}{part}")).await?;
                        data = rest;
                    }
                }
                DataChannelEvent::OnClose => break,
                _ => {}
            }
        }
        Ok(())
    }

    pub(super) async fn answer(self: Arc<Self>, sdp: String) -> Result<Value> {
        if sdp.len() > 32768
            || sdp.lines().filter(|s| s.starts_with("m=")).count() != 1
            || !sdp.lines().any(|s| s.starts_with("m=application "))
            || sdp
                .lines()
                .filter(|s| s.starts_with("a=candidate:"))
                .count()
                > 64
        {
            return Err("expected a bounded data-only offer".into());
        }
        let offer = RTCSessionDescription::offer(sdp)?;
        let (gathered, mut ready) = mpsc::channel(1);
        let handler = Arc::new(Events {
            peer: Arc::downgrade(&self),
            gathered,
            opened: Arc::default(),
        });
        let connection = PeerConnectionBuilder::new()
            .with_configuration(
                RTCConfigurationBuilder::new()
                    .with_ice_servers(servers()?)
                    .build(),
            )
            .with_handler(handler)
            .with_udp_addrs(vec!["0.0.0.0:0"])
            .build()
            .await?;
        let exchange = async {
            connection.set_remote_description(offer).await?;
            let answer = connection.create_answer(None).await?;
            connection.set_local_description(answer).await?;
            ready.recv().await.ok_or("candidate gathering stopped")?;
            let local = connection
                .local_description()
                .await
                .ok_or("no local description")?;
            if !self.active() || local.sdp.len() > 32768 {
                return Err("unavailable window stream".into());
            }
            Ok::<_, super::PermissionError>(local.sdp)
        };
        let answer = match tokio::time::timeout(Duration::from_secs(4), exchange).await {
            Ok(Ok(answer)) => answer,
            _ => {
                self.end();
                let _ = connection.close().await;
                return Err("window stream negotiation failed".into());
            }
        };
        let reply = json!({"peer":self.id,"answer":answer});
        tokio::spawn(async move {
            self.closed().await;
            self.end();
            let _ = connection.close().await;
        });
        Ok(reply)
    }
}

fn servers() -> Result<Vec<RTCIceServer>> {
    // Only the execution node may supply relay credentials. Never reflect
    // them in the signalling response and never use public STUN by default.
    let Some(config) = std::env::var_os("MORPHZ_COMPUTER_ICE_SERVERS") else {
        return Ok(Vec::new());
    };
    let value: Vec<RTCIceServer> =
        serde_json::from_str(config.to_str().ok_or("invalid ICE settings")?)
            .map_err(|_| "invalid ICE settings")?;
    if value.len() > 8 || value.iter().any(|v| v.urls.is_empty() || v.urls.len() > 8) {
        return Err("invalid ICE server count".into());
    }
    Ok(value)
}

struct Events {
    peer: Weak<Peer>,
    gathered: mpsc::Sender<()>,
    opened: Arc<Mutex<Vec<String>>>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Events {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.gathered.try_send(());
        }
    }
    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        if matches!(
            state,
            RTCPeerConnectionState::Disconnected
                | RTCPeerConnectionState::Failed
                | RTCPeerConnectionState::Closed
        ) {
            if let Some(peer) = self.peer.upgrade() {
                peer.end();
            }
        }
    }
    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        let Some(peer) = self.peer.upgrade() else {
            return;
        };
        // The callback runs on the driver. Even label() needs it to be polling.
        let opened = self.opened.clone();
        tokio::spawn(async move {
            let Ok(kind) = dc.label().await else {
                peer.end();
                return;
            };
            if !matches!(kind.as_str(), "morphz-view" | "morphz-input")
                || !opened.lock().is_ok_and(|mut channels| {
                    if channels.contains(&kind) {
                        return false;
                    }
                    channels.push(kind.clone());
                    true
                })
            {
                peer.end();
                return;
            }
            tokio::select! {
                _=peer.closed()=>{},
                _=peer.channel(dc,kind)=>peer.end(),
            };
        });
    }
}

#[cfg(test)]
mod tests {
    use super::super::{tests::owner, Action};
    use super::*;
    const WIN: &str = "810-1-1-1";

    async fn target() -> (Arc<Computer>, Work, Value) {
        let host = Arc::new(Computer::testing(|args| {
            match args["action"].as_str().unwrap() {
                "control_status" => Ok(json!({})),
                "observe" | "preview" => Ok(
                    json!({"local_revision":"private","source":{"window":WIN},"jpeg":"A".repeat(45000),"width":400,"height":300}),
                ),
                "type" => Ok(json!({"delivered":true})),
                _ => panic!("unexpected request"),
            }
        }));
        let who = owner();
        let obs = host
            .agent(who.clone(), Action::Observe(WIN.into(), None))
            .await
            .unwrap();
        (host, who, obs)
    }

    #[tokio::test]
    async fn direct_view_cannot_acquire_input_or_cross_jobs() {
        let (host, who, obs) = target().await;
        let peers = Peers::default();
        let (change, rx) = watch::channel(());
        let agent = peers
            .attach(
                &host,
                &who,
                WIN,
                obs["epoch"].as_str().unwrap().into(),
                None,
                rx,
            )
            .unwrap();
        let mut other = who.clone();
        other.job = "other".into();
        assert!(peers.renew(&other, WIN, &agent.id, false).is_err());
        assert!(peers.renew(&who, WIN, &agent.id, true).is_err());
        assert!(peers.hangup(&who, "other", &agent.id).is_err());
        let take = || Control::Take {
            epoch: obs["epoch"].as_str().unwrap().into(),
        };
        assert!(agent
            .deliver(
                "morphz-input",
                Packet {
                    id: 1,
                    ticket: None,
                    command: take()
                }
            )
            .await
            .is_err());
        let hand = host.control(&who, WIN, take()).await.unwrap();
        let key = hand["key"].as_str().unwrap().to_string();
        let human = peers
            .attach(
                &host,
                &who,
                WIN,
                hand["epoch"].as_str().unwrap().into(),
                Some(key.clone()),
                change.subscribe(),
            )
            .unwrap();
        let view = |key| Packet {
            id: 1,
            ticket: None,
            command: Control::View {
                previous: None,
                key,
                menu_offset: None,
                thumbnail: false,
            },
        };
        assert!(agent.deliver("morphz-view", view(None)).await.is_err());
        let picture = human
            .deliver("morphz-view", view(Some(key.clone())))
            .await
            .unwrap();
        let input = |ticket, sequence| Packet {
            id: 2,
            ticket,
            command: Control::Input {
                key: key.clone(),
                frame: picture["receipt"]["frame"].as_str().unwrap().into(),
                sequence,
                input: super::super::Input::Type { text: "ok".into() },
            },
        };
        assert!(human.deliver("morphz-input", input(None, 1)).await.is_err());
        let ticket = peers.renew(&who, WIN, &human.id, true).unwrap()["ticket"]
            .as_str()
            .map(str::to_owned);
        assert_eq!(
            human
                .deliver("morphz-input", input(ticket.clone(), 1))
                .await
                .unwrap()["receipt"]["delivered"],
            true
        );
        assert!(human
            .deliver("morphz-input", input(ticket, 2))
            .await
            .is_err());
        change.send_replace(());
        assert!(peers.renew(&who, WIN, &human.id, false).is_err());
        assert!(human.deliver("morphz-view", view(Some(key))).await.is_err());
        peers.disconnect();
        assert!(!human.active());
    }
}
