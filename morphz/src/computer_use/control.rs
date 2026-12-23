use super::{native, Action, Input, Owner, Result, Work};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;

const SESSION: Duration = Duration::from_secs(600);
const AGENT_FRAME: Duration = Duration::from_secs(90);
const USER_FRAME: Duration = Duration::from_secs(3);
const USER_LEASE: Duration = Duration::from_secs(12);

pub(crate) fn nonce() -> Result<String> {
    let mut id = [0; 16];
    getrandom::fill(&mut id).map_err(|_| "could not generate control token")?;
    Ok(format!("{:032x}", u128::from_be_bytes(id)))
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Control {
    Offer {
        epoch: String,
        key: Option<String>,
        offer: String,
    },
    Renew {
        peer: String,
        #[serde(default)]
        input: bool,
    },
    Hangup {
        peer: String,
    },
    View {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous: Option<String>,
        #[serde(default)]
        thumbnail: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        menu_offset: Option<u32>,
        #[serde(default)]
        key: Option<String>,
    },
    Take {
        epoch: String,
    },
    Input {
        key: String,
        frame: String,
        sequence: u64,
        input: Input,
    },
    Pause {
        key: String,
    },
    HandBack {
        key: String,
    },
    Stop {
        epoch: String,
    },
}

struct Frame {
    token: String,
    local_revision: String,
    at: Instant,
    source: Value,
    elements: Value,
    menu: Value,
}

impl Frame {
    fn new(info: &mut Value) -> Result<Self> {
        let token = nonce()?;
        info["frame"] = json!(token);
        Ok(Self {
            token,
            local_revision: info
                .as_object_mut()
                .and_then(|o| o.remove("local_revision"))
                .and_then(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned))
                .ok_or(
                    "missing local control revision; update Morphz Computer Use on this device",
                )?,
            at: Instant::now(),
            source: info["source"].clone(),
            elements: info["elements"].clone(),
            menu: info["menu"].clone(),
        })
    }

    fn prepare(&self, window: &str, input: &Input) -> Result<Value> {
        input.validate()?;
        let mut args = serde_json::to_value(input)?;
        args["window"] = json!(window);
        args["expected"] = self.source.clone();
        args["local_revision"] = json!(self.local_revision);
        if let Input::Press { element }
        | Input::ShowMenu { element }
        | Input::ReadText { element, .. }
        | Input::ReplaceText { element, .. }
        | Input::SetScroll { element, .. }
        | Input::SetValue { element, .. } = input
        {
            args["expected_element"] = self
                .elements
                .as_array()
                .and_then(|rows| rows.iter().find(|row| row["element"] == *element))
                .ok_or("control not in current observation")?
                .clone();
        }
        if let Input::MenuItem { index } = input {
            args["expected_menu_item"] = self
                .menu
                .as_array()
                .and_then(|rows| {
                    rows.iter()
                        .find(|row| row["index"] == *index && row["enabled"] == true)
                })
                .ok_or("menu item not in current observation")?
                .clone();
        }
        Ok(args)
    }
}

enum Driver {
    Agent,
    Human {
        key: String,
        sequence: u64,
        seen: Instant,
    },
    Paused,
    Stopped,
}

// This is the last delivered action on this window, never the user's
// global mouse position. Discard it after a resize or a control change.
struct Pointer {
    source: Value,
    point: Value,
    at: Instant,
}

impl Pointer {
    fn from_request(request: &Value) -> Option<Self> {
        let source = &request["expected"];
        let (x, y) = if let (Some(x), Some(y)) = (request["x"].as_f64(), request["y"].as_f64()) {
            (
                request["end_x"].as_f64().unwrap_or(x),
                request["end_y"].as_f64().unwrap_or(y),
            )
        } else if matches!(
            request["action"].as_str(),
            Some("press" | "set_value" | "show_menu" | "replace_text" | "set_scroll")
        ) {
            let area = &source["bounds"];
            let item = &request["expected_element"]["bounds"];
            let ratio = |i: usize| -> Option<f64> {
                Some(
                    (item[i].as_f64()? + 0.5 * item[i + 2].as_f64()? - area[i].as_f64()?)
                        / area[i + 2].as_f64()?,
                )
            };
            (ratio(0)?, ratio(1)?)
        } else {
            return None;
        };
        if !(0.0..1.0).contains(&x) || !(0.0..1.0).contains(&y) {
            return None;
        }
        Some(Self {
            source: source.clone(),
            point: json!({"x":x,"y":y,"element":request["x"].is_null()}),
            at: Instant::now(),
        })
    }
}

struct Window {
    owner: Owner,
    claim: Option<super::ownership::Claim>,
    expiry: Option<tokio::task::AbortHandle>,
    jobs: VecDeque<String>,
    epoch: String,
    driver: Driver,
    transition: tokio::sync::watch::Sender<()>,
    updated: Instant,
    agent_frame: Option<Frame>,
    pointer: Option<Pointer>,
    human_frames: VecDeque<Frame>,
}

impl Drop for Window {
    fn drop(&mut self) {
        if let Some(task) = self.expiry.take() {
            task.abort();
        }
    }
}

impl Window {
    fn new(owner: Owner) -> Result<Self> {
        Ok(Self {
            owner,
            claim: None,
            expiry: None,
            jobs: VecDeque::new(),
            epoch: nonce()?,
            driver: Driver::Agent,
            transition: tokio::sync::watch::channel(()).0,
            updated: Instant::now(),
            agent_frame: None,
            pointer: None,
            human_frames: VecDeque::new(),
        })
    }

    fn switch(&mut self, driver: Driver) -> Result<()> {
        if matches!(driver, Driver::Stopped) {
            self.claim = None;
        }
        self.driver = driver;
        self.updated = Instant::now();
        self.agent_frame = None;
        self.pointer = None;
        self.human_frames.clear();
        self.epoch = nonce()?;
        self.transition.send_replace(());
        Ok(())
    }

    fn expire(&mut self) -> Result<()> {
        if matches!(self.driver,Driver::Human{seen,..} if seen.elapsed()>USER_LEASE) {
            self.switch(Driver::Paused)?;
        }
        Ok(())
    }

    fn human(&mut self, token: &str) -> Result<&mut u64> {
        match &mut self.driver {
            Driver::Human {
                key,
                sequence,
                seen,
            } if token == key => {
                *seen = Instant::now();
                Ok(sequence)
            }
            _ => Err("control has changed".into()),
        }
    }

    fn controller(&self) -> &'static str {
        match self.driver {
            Driver::Agent => "agent",
            Driver::Human { .. } => "human",
            Driver::Paused => "paused",
            Driver::Stopped => "stopped",
        }
    }

    fn stamp(&self, info: &mut Value) {
        info["epoch"] = json!(self.epoch);
        info["controller"] = json!(self.controller());
    }
}

type Lane = Arc<AsyncMutex<Window>>;
type Native = fn(Value) -> Result<Value>;

struct SeenApp {
    owner: Owner,
    window: String,
    name: String,
    at: Instant,
}

pub(crate) struct Computer {
    pub(crate) relay: super::relay::Relay,
    peers: super::stream::Peers,
    // This lock only protects the bounded set of live windows. No OS or
    // network call holds it. Independent windows run on independent lanes.
    live: Mutex<HashMap<String, Lane>>,
    // Display only. Never derive authority from this label or query the
    // desktop merely to describe an operation that has not been approved.
    seen: Mutex<VecDeque<SeenApp>>,
    front: Arc<AsyncMutex<()>>,
    perform: Native,
}

impl Default for Computer {
    fn default() -> Self {
        Self {
            relay: Default::default(),
            peers: Default::default(),
            live: Mutex::default(),
            seen: Mutex::default(),
            front: Arc::default(),
            perform: native::perform,
        }
    }
}

impl Computer {
    fn remember_app(&self, owner: &Owner, source: &Value) {
        let (Some(window), Some(app)) = (source["window"].as_str(), source["app"].as_str()) else {
            return;
        };
        let name = app
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect::<String>();
        if name.trim().is_empty() || !super::window_key(window) {
            return;
        }
        if let Ok(mut seen) = self.seen.lock() {
            seen.retain(|a| a.at.elapsed() < SESSION && (a.owner != *owner || a.window != window));
            if seen.len() >= 128 {
                seen.pop_front();
            }
            seen.push_back(SeenApp {
                owner: owner.clone(),
                window: window.to_string(),
                name,
                at: Instant::now(),
            });
        }
    }

    pub(super) fn known_app(&self, window: &str) -> Option<String> {
        let owner = super::APPROVAL_OWNER
            .try_with(Clone::clone)
            .ok()
            .or_else(|| Work::current().ok().map(|w| w.owner))?;
        self.seen
            .lock()
            .ok()?
            .iter()
            .rev()
            .find(|a| a.window == window && a.at.elapsed() < SESSION && a.owner == owner)
            .map(|a| a.name.clone())
    }

    #[cfg(test)]
    pub(crate) fn testing(perform: Native) -> Self {
        Self {
            perform,
            ..Default::default()
        }
    }
    pub(crate) async fn disconnect(&self) {
        if let Ok(mut seen) = self.seen.lock() {
            seen.clear();
        }
        self.peers.disconnect();
        let lanes = self
            .live
            .lock()
            .map(|all| {
                all.iter()
                    .map(|(w, lane)| (w.clone(), lane.clone()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for (window, lane) in lanes {
            let mut state = lane.lock().await;
            state.agent_frame = None;
            state.pointer = None;
            if matches!(state.driver, Driver::Human { .. }) {
                let _ = state.switch(Driver::Paused);
                let _ = self.indicate("paused", &window).await;
            }
        }
    }

    pub(crate) async fn shutdown(&self) {
        if let Ok(mut seen) = self.seen.lock() {
            seen.clear();
        }
        self.peers.disconnect();
        let lanes = self
            .live
            .lock()
            .map(|mut all| all.drain().collect::<Vec<_>>())
            .unwrap_or_default();
        for (window, lane) in lanes {
            let mut state = lane.lock().await;
            let _ = state.switch(Driver::Stopped);
            let _ = self.indicate("stopped", &window).await;
        }
    }

    fn lane(&self, window: &str, create: Option<&Owner>) -> Result<Lane> {
        let mut live = self
            .live
            .lock()
            .map_err(|_| "window registry unavailable")?;
        live.retain(|_, lane| {
            Arc::strong_count(lane) > 1
                || lane.try_lock().map_or(true, |state| {
                    !state.jobs.is_empty() && state.updated.elapsed() < SESSION
                })
        });
        if let Some(lane) = live.get(window) {
            return Ok(lane.clone());
        }
        let owner = create.ok_or("window operation expired")?;
        if live.len() >= 32 {
            return Err("too many active window operations".into());
        }
        let lane = Arc::new(AsyncMutex::new(Window::new(owner.clone())?));
        // Drop the physical claim after inactivity even if no other request
        // ever enters this process again. Sleeping tasks own no window lock.
        let weak = Arc::downgrade(&lane);
        let expired_window = window.to_string();
        let perform = self.perform;
        let expiry = tokio::spawn(async move {
            let mut delay = SESSION;
            loop {
                tokio::time::sleep(delay).await;
                let Some(lane) = weak.upgrade() else { return };
                let mut state = lane.lock().await;
                delay = SESSION.saturating_sub(state.updated.elapsed());
                if delay.is_zero() {
                    state.claim = None;
                    state.driver = Driver::Stopped;
                    state.agent_frame = None;
                    state.human_frames.clear();
                    state.transition.send_replace(());
                    let stop_req = json!({
                        "action":"control_status",
                        "window":expired_window,
                        "controller":"stopped"
                    });
                    let _ = tokio::task::spawn_blocking(move || perform(stop_req)).await;
                    return;
                }
            }
        });
        lane.try_lock()?.expiry = Some(expiry.abort_handle());
        live.insert(window.to_string(), lane.clone());
        Ok(lane)
    }

    async fn call(&self, request: Value) -> Result<Value> {
        let perform = self.perform;
        tokio::task::spawn_blocking(move || perform(request)).await?
    }

    // Fence old frames before contacting the helper. A dropped RPC or a
    // rejected transition must leave input paused, never silently handed back.
    async fn indicate(&self, controller: &str, window: &str) -> Result<()> {
        self.call(json!({
            "action":"control_status","window":window,"controller":controller
        }))
        .await?;
        Ok(())
    }

    async fn submit(
        &self,
        mut state: tokio::sync::OwnedMutexGuard<Window>,
        mut request: Value,
        agent: bool,
    ) -> Result<Value> {
        request["operator"] = json!(!agent);
        let foreground = if native::capabilities().background_physical_input {
            matches!(
                request["action"].as_str(),
                Some("focus" | "clipboard_read" | "clipboard_write")
            )
        } else {
            !matches!(
                request["action"].as_str(),
                Some(
                    "press"
                        | "show_menu"
                        | "set_value"
                        | "read_text"
                        | "replace_text"
                        | "set_scroll"
                        | "move_window"
                        | "resize_window"
                        | "zoom"
                        | "minimize"
                        | "menu_pick"
                        | "menu_item"
                )
            )
        };
        let front = if foreground {
            Some(
                self.front
                    .clone()
                    .try_lock_owned()
                    .map_err(|_| "another window is using foreground input")?,
            )
        } else {
            None
        };
        if agent
            && !matches!(
                request["action"].as_str(),
                Some("clipboard_read" | "read_text")
            )
        {
            crate::tool::mark_physical_side_effect().await?;
        }
        let perform = self.perform;
        // Keep both fences through the native call even if its caller disconnects.
        // Never queue unbounded key input on the blocking pool.
        let submitted = Instant::now();
        tokio::task::spawn_blocking(move || {
            let _front = front;
            let _shared_front = if foreground {
                super::ownership::acquire("foreground")?
            } else {
                None
            };
            if submitted.elapsed() > Duration::from_millis(500) {
                return Err("input expired".into());
            }
            let pointer = Pointer::from_request(&request);
            let response = perform(request);
            if let Some(mut pointer) = pointer {
                if response
                    .as_ref()
                    .is_ok_and(|value| value["delivered"] == true)
                {
                    pointer.at = Instant::now();
                    state.pointer = Some(pointer);
                }
            }
            if response.is_err() && !agent {
                state.switch(Driver::Paused)?;
            }
            state.updated = Instant::now();
            response
        })
        .await?
    }

    // Park a live Job, not the whole Thread or node. Only an observation may
    // continue after handback. Input constructed before takeover stays stale.
    pub(super) async fn wait_for_handback(&self, work: &Work, action: &Action) -> Result<()> {
        let window = match action {
            Action::Observe(window, _) | Action::Input(window, ..) => window,
            _ => return Ok(()),
        };
        let lane = self.lane(
            window,
            matches!(action, Action::Observe(..)).then_some(&work.owner),
        )?;
        let deadline = tokio::time::Instant::now() + SESSION;
        loop {
            let mut change = {
                let mut state = lane.lock().await;
                state.expire()?;
                if work.owner != state.owner {
                    return Err("window is being used by another task".into());
                }
                match state.driver {
                    Driver::Agent => return Ok(()),
                    Driver::Stopped => return Err("window control stopped by user".into()),
                    _ => state.transition.subscribe(),
                }
            };
            tokio::time::timeout_at(deadline, change.changed())
                .await
                .map_err(|_| "still paused; wait for explicit handback")??;
        }
    }

    pub(super) async fn agent(&self, work: Work, action: Action) -> Result<Value> {
        let (window, create) = match &action {
            Action::Status => return self.call(json!({"action":"status"})).await,
            Action::Displays => return self.call(json!({"action":"displays"})).await,
            Action::Launch(id) => {
                crate::tool::mark_physical_side_effect().await?;
                return self
                    .call(json!({"action":"launch","bundle_id":id,"app_id":id}))
                    .await;
            }
            Action::Windows(after) => {
                let mut request = json!({"action":"windows"});
                if let Some(after) = after {
                    request["after"] = json!(after);
                }
                let result = self.call(request).await?;
                if let Some(rows) = result["windows"].as_array() {
                    for row in rows.iter().take(16) {
                        self.remember_app(&work.owner, row);
                    }
                }
                return Ok(result);
            }
            Action::Observe(window, _) => (window.clone(), Some(&work.owner)),
            Action::Release(window) | Action::Input(window, ..) => (window.clone(), None),
        };
        let lane = self.lane(&window, create)?;
        let mut state = lane.clone().lock_owned().await;
        state.expire()?;
        if state.owner != work.owner {
            return Err("window already in use by another task".into());
        }
        if !matches!(state.driver, Driver::Agent) {
            return Err("human control or paused; await explicit handback".into());
        }
        match action {
            Action::Observe(_, cursor) => {
                state.agent_frame = None;
                let mut request = json!({"action":"observe","window":window,"max_side":1280,"local_control":true});
                if let Some(cursor) = cursor {
                    if let Some(menu) = cursor.strip_prefix("menu.") {
                        request["menu_offset"] = json!(menu.parse::<u32>()?);
                    } else {
                        request["cursor"] = json!(cursor);
                    }
                }
                let claim = if state.claim.is_none() {
                    let resource = window.clone();
                    tokio::task::spawn_blocking(move || super::ownership::acquire(&resource))
                        .await??
                } else {
                    None
                };
                let mut result = self.call(request).await?;
                let frame = Frame::new(&mut result)?;
                self.remember_app(&work.owner, &frame.source);
                if claim.is_some() {
                    state.claim = claim;
                }
                state.agent_frame = Some(frame);
                state.updated = Instant::now();
                if let Some(index) = state.jobs.iter().position(|job| *job == work.job) {
                    state.jobs.remove(index);
                } else if state.jobs.len() >= 32 {
                    state.jobs.pop_front();
                }
                state.jobs.push_back(work.job);
                state.stamp(&mut result);
                Ok(result)
            }
            Action::Input(_, token, input) => {
                let frame = state
                    .agent_frame
                    .as_ref()
                    .filter(|f| f.token == token && f.at.elapsed() <= AGENT_FRAME)
                    .ok_or("stale frame; observe again")?;
                let request = frame.prepare(&window, &input)?;
                // A read keeps the observed element and its original expiry.
                // Switching control still invalidates the entire frame.
                if matches!(input, Input::ReadText { .. }) {
                    return self.submit(state, request, true).await;
                }
                state.agent_frame = None;
                self.submit(state, request, true).await
            }
            Action::Release(_) => {
                state.switch(Driver::Stopped)?;
                let _ = self.indicate(state.controller(), &window).await;
                let mut live = self
                    .live
                    .lock()
                    .map_err(|_| "window registry unavailable")?;
                if live.get(&window).is_some_and(|l| Arc::ptr_eq(l, &lane)) {
                    live.remove(&window);
                }
                Ok(json!({"released":true}))
            }
            _ => unreachable!(),
        }
    }

    // Only the authenticated Runtime/Edge path can negotiate or renew a
    // transport. A direct channel can neither create a peer nor take control.
    pub(crate) async fn dispatch(
        self: &Arc<Self>,
        work: &Work,
        window: &str,
        command: Control,
    ) -> Result<Value> {
        if let Some(page) = window.strip_prefix("tab:") {
            match &command {
                Control::Input { input, .. } if input.controller_input() => input.validate()?,
                Control::View { .. }
                | Control::Take { .. }
                | Control::Pause { .. }
                | Control::HandBack { .. }
                | Control::Stop { .. } => (),
                _ => return Err("unsupported browser control".into()),
            }
            return crate::browser_use::native::control(work, page, command).await;
        }
        match command {
            Control::Offer { epoch, key, offer } => {
                let mut state = self.lane(window, None)?.lock_owned().await;
                state.expire()?;
                if state.owner != work.owner
                    || !state.jobs.contains(&work.job)
                    || state.epoch != epoch
                    || !matches!(
                        (&state.driver, &key),
                        (Driver::Agent, None) | (Driver::Human { .. }, Some(_))
                    )
                {
                    return Err("window or controller changed".into());
                }
                if let Some(ref key) = key {
                    state.human(key)?;
                }
                let change = state.transition.subscribe();
                let peer = self.peers.attach(self, work, window, epoch, key, change)?;
                drop(state);
                return peer.answer(offer).await;
            }
            Control::Renew { ref peer, input } => {
                return self.peers.renew(work, window, peer, input)
            }
            Control::Hangup { ref peer } => return self.peers.hangup(work, window, peer),
            _ => {}
        }
        let view = matches!(&command, Control::View { .. });
        let mut receipt = self.control(work, window, command).await?;
        if native::capabilities().rtc_stream && view && receipt["jpeg"].is_string() {
            receipt["rtc_available"] = json!(true);
        }
        Ok(receipt)
    }

    pub(crate) async fn control(
        &self,
        work: &Work,
        window: &str,
        command: Control,
    ) -> Result<Value> {
        self.control_bound(work, window, command, None).await
    }

    pub(super) async fn control_bound(
        &self,
        work: &Work,
        window: &str,
        command: Control,
        epoch: Option<&str>,
    ) -> Result<Value> {
        let mut state = self.lane(window, None)?.lock_owned().await;
        if work.owner != state.owner {
            return Err("window does not belong to this job".into());
        }
        // Preserve a live viewer's original observation across long tasks.
        // Keep the bounded set ordered by use, not just by Agent observation.
        let index = state
            .jobs
            .iter()
            .position(|job| job == &work.job)
            .ok_or("window does not belong to this job")?;
        if index + 1 != state.jobs.len() {
            state.jobs.remove(index);
            state.jobs.push_back(work.job.clone());
        }
        state.expire()?;
        if epoch.is_some_and(|expected| expected != state.epoch) {
            return Err("stream controller has changed".into());
        }
        if matches!(state.driver, Driver::Stopped) {
            return Err("window operation stopped".into());
        }
        let mut result = json!({});
        match command {
            Control::Offer { .. } | Control::Renew { .. } | Control::Hangup { .. } => {
                return Err("signalling requires the authenticated control route".into())
            }
            Control::View {
                previous,
                thumbnail,
                key,
                menu_offset,
            } => {
                let human = key.is_some();
                if let Some(token) = key {
                    state.human(&token)?;
                } else if matches!(state.driver, Driver::Human { .. } | Driver::Paused) {
                    state.stamp(&mut result);
                    return Ok(result);
                }
                if previous
                    .as_ref()
                    .is_some_and(|p| p.len() != 32 || !p.bytes().all(|b| b.is_ascii_hexdigit()))
                {
                    return Err("invalid window preview revision".into());
                }
                let request = json!({"action":"preview","window":window,"local_control":true,"max_side":if thumbnail{480}else{1280},
                    "view_epoch":state.epoch,"previous":previous,
                    "operator":human,"menu_offset":if human{menu_offset.unwrap_or_default()}else{0}});
                result = match self.call(request).await {
                    Ok(info) => info,
                    Err(error) => {
                        // A slow first frame or full preview pool must not let a
                        // passive observer interrupt the Agent. Unknown errors,
                        // loss of authority and all operator failures still stop input.
                        if human
                            || !matches!(
                                error.to_string().as_str(),
                                "window_stream_timeout" | "window_stream_busy"
                            )
                        {
                            state.switch(Driver::Paused)?;
                        }
                        return Err(error);
                    }
                };
                if let Some(pointer) = &state.pointer {
                    if pointer.source == result["source"]
                        && pointer.at.elapsed() < Duration::from_millis(1800)
                    {
                        result["pointer"] = pointer.point.clone();
                    } else {
                        state.pointer = None;
                    }
                }
                if human {
                    let frame = match Frame::new(&mut result) {
                        Ok(frame) => frame,
                        Err(error) => {
                            state.switch(Driver::Paused)?;
                            return Err(error);
                        }
                    };
                    state.human_frames.retain(|f| f.at.elapsed() <= USER_FRAME);
                    if state.human_frames.len() >= 24 {
                        state.human_frames.pop_front();
                    }
                    state.human_frames.push_back(frame);
                } else if let Some(object) = result.as_object_mut() {
                    object.remove("local_revision");
                }
                state.updated = Instant::now();
            }
            Control::Take { epoch } => {
                if state.epoch != epoch || matches!(state.driver, Driver::Human { .. }) {
                    return Err("control has changed".into());
                }
                let key = nonce()?;
                state.switch(Driver::Paused)?;
                self.indicate("human", window).await?;
                state.switch(Driver::Human {
                    key: key.clone(),
                    sequence: 0,
                    seen: Instant::now(),
                })?;
                result["key"] = json!(key);
            }
            Control::Pause { key } => {
                state.human(&key)?;
                state.switch(Driver::Paused)?;
                let _ = self.indicate(state.controller(), window).await;
            }
            Control::HandBack { key } => {
                state.human(&key)?;
                state.switch(Driver::Paused)?;
                self.indicate("agent", window).await?;
                state.switch(Driver::Agent)?;
                result["observe_required"] = json!(true);
            }
            Control::Input {
                key,
                frame,
                sequence,
                input,
            } => {
                if !input.controller_input() {
                    return Err("not a viewer input".into());
                }
                let previous = state.human(&key)?;
                if previous.checked_add(1) != Some(sequence) {
                    return Err("out of order input".into());
                }
                let frame = state
                    .human_frames
                    .iter()
                    .find(|f| f.token == frame && f.at.elapsed() <= USER_FRAME)
                    .ok_or("stale viewer frame")?;
                let request = frame.prepare(window, &input)?;
                *state.human(&key)? = sequence;
                return self.submit(state, request, false).await;
            }
            Control::Stop { epoch } => {
                if state.epoch != epoch {
                    return Err("control has changed".into());
                }
                state.switch(Driver::Stopped)?;
                let _ = self.indicate(state.controller(), window).await;
            }
        }
        state.stamp(&mut result);
        Ok(result)
    }
}
