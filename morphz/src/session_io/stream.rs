//! Bounded, process-local draft snapshots. Durable messages remain the authority.
use crate::event::Event;
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;

const MAX_DRAFTS: usize = 64;
pub(super) const MAX_DRAFT_BYTES: usize = 256 * 1024;

pub struct Streams {
    state: Mutex<State>,
    lane_activity_changed: tokio::sync::watch::Sender<u64>,
}

impl Default for Streams {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            lane_activity_changed: tokio::sync::watch::channel(0).0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn activity_wakeups_coalesce_retain_busy_changes_and_ignore_duplicate_phases() {
        let streams = Streams::default();
        let mut changed = streams.subscribe_lane_activity();
        assert!(!changed.has_changed().unwrap());
        let mut input = Event::new(
            "root".into(),
            "TEST".into(),
            crate::event::TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(),
            serde_json::from_value(json!({"session_id":"session", "root_turn_id":"root",
                "client_message_id":"lane-a", "principal_id":"human",
                "lane":{"id":"lane-a"}}))
            .unwrap(),
        );
        streams.observe(&mut input);
        // The subscriber is deliberately busy until several actual changes
        // have committed to the bounded in-memory projection.
        for phase in ["streaming", "reasoning"] {
            let mut event = input.clone();
            event.topic = "runtime/model_attempt_state".into();
            event.payload.insert("state".into(), json!(phase));
            streams.observe(&mut event);
        }
        assert!(changed.has_changed().unwrap());
        changed.changed().await.unwrap();
        assert!(!changed.has_changed().unwrap());
        let responses = streams.lane_activity("session", "lane-a", Some("human"));
        assert_eq!(responses.len(), 1);
        assert_eq!(responses[0].phase, "reasoning");
        assert!(streams
            .lane_activity("session", "lane-a", Some("other"))
            .is_empty());
        let mut duplicate = input.clone();
        duplicate.topic = "runtime/model_attempt_state".into();
        duplicate.payload.insert("state".into(), json!("reasoning"));
        streams.observe(&mut duplicate);
        assert!(!changed.has_changed().unwrap());
        duplicate
            .payload
            .insert("state".into(), json!("generating_tool_call"));
        streams.observe(&mut duplicate);
        assert!(
            changed.has_changed().unwrap(),
            "a late change remains pending"
        );
        changed.changed().await.unwrap();
        assert_eq!(
            streams.lane_activity("session", "lane-a", Some("human"))[0].phase,
            "tool_call"
        );
    }

    fn event(root: &str, attempt: &str, kind: &str, text: &str) -> Event {
        Event::new("draft".into(), "model".into(), "agent_call".into(), "runtime/model_stream".into(),
            serde_json::from_value(json!({"session_id":"s","root_turn_id":root,"model_attempt_id":attempt,"stream":{"kind":kind,"text":text}})).unwrap())
    }
    #[test]
    fn provisional_reclassification_replaces_only_the_live_prefix_and_keeps_sequence() {
        let streams = Streams::default();
        streams.observe(&mut event("r", "m", "text_delta", "临时进度"));
        let mut replacement = event("r", "m", "text_snapshot", "");
        streams.observe(&mut replacement);
        let update = &replacement.payload["session_io_stream"];
        assert_eq!(update["delta_seq"], 2);
        assert_eq!(update["snapshot"], true);
        assert_eq!(update["operation"], "text.replace");
        assert_eq!(streams.snapshots("s")[0]["text"], "");
        streams.observe(&mut event("r", "m", "text_delta", "真实正文"));
        assert_eq!(streams.snapshots("s")[0]["text"], "真实正文");
        assert_eq!(streams.snapshots("s")[0]["delta_seq"], 3);
        let mut terminal = event("r", "m", "completed", "");
        terminal.topic = "session/io_state".into();
        streams.observe(&mut terminal);
        let mut late = event("r", "m", "text_snapshot", "不能覆盖已提交答案");
        streams.observe(&mut late);
        assert!(!late.payload.contains_key("session_io_stream"));
    }
    #[test]
    fn only_public_body_protects_the_exact_turn_until_terminal() {
        let streams = Streams::default();
        let protected = || streams.has_public_text("s", Some(("r", 1)));
        let emit = |attempt, visibility, kind, text| {
            let mut e = event("r", attempt, kind, text);
            e.payload
                .insert("model_output_visibility".into(), json!(visibility));
            e.payload.insert("thread_generation".into(), json!(1));
            streams.observe(&mut e);
        };
        emit("private", "internal", "text_delta", "hidden");
        emit("a", "public", "started", "");
        emit("a", "public", "reasoning_delta", "thinking");
        emit("a", "public", "text_snapshot", "");
        assert!(!protected());
        emit("a", "public", "text_delta", "正文");
        assert!(protected());
        assert!(!streams.has_public_text("other", Some(("r", 1))));
        assert!(!streams.has_public_text("s", Some(("other", 1))));
        assert!(!streams.has_public_text("s", Some(("r", 2))));
        emit("a", "public", "text_delta", &"z".repeat(MAX_DRAFT_BYTES));
        for i in 0..=MAX_DRAFTS {
            streams.observe(&mut event("peer", &format!("attempt-{i}"), "started", ""));
        }
        assert!(protected());
        let mut done = event("r", "a", "completed", "");
        done.topic = "chat/reply".into();
        streams.observe(&mut done);
        assert!(!streams.has_public_text("s", None));
    }

    #[test]
    fn drafts_are_sequenced_bounded_and_terminal_fenced() {
        let stream = Streams::default();
        let mut first = event("r", "m", "started", "");
        stream.observe(&mut first);
        assert_eq!(first.payload["session_io_stream"]["output_id"], "io_text_m");
        for (i, text) in ["Hello", " 世界"].into_iter().enumerate() {
            let mut delta = event("r", "m", "text_delta", text);
            stream.observe(&mut delta);
            assert_eq!(
                delta.payload["session_io_stream"]["delta_seq"],
                (i + 1) as u64
            );
        }
        assert_eq!(stream.snapshots("s")[0]["text"], "Hello 世界");
        assert!(stream.snapshots("other-session").is_empty());
        let mut private = event("r", "m", "reasoning_delta", "not public");
        stream.observe(&mut private);
        assert!(!private.payload.contains_key("session_io_stream"));
        let mut terminal = event("r", "m", "completed", "");
        terminal.topic = "session/io_state".into();
        stream.observe(&mut terminal);
        let mut late = event("r", "m", "text_delta", "late");
        stream.observe(&mut late);
        assert!(!late.payload.contains_key("session_io_stream"));
        assert!(stream.snapshots("s").is_empty());
        for i in 0..100 {
            stream.observe(&mut event(
                &format!("r{i}"),
                &format!("m{i}"),
                "started",
                "",
            ));
        }
        assert_eq!(stream.snapshots("s").len(), MAX_DRAFTS);
        assert!(stream.state.lock().unwrap().order.len() <= MAX_DRAFTS);
        let mut huge = event("r99", "m99", "text_delta", &"a".repeat(MAX_DRAFT_BYTES + 1));
        stream.observe(&mut huge);
        assert_eq!(huge.payload["session_io_stream"]["type"], "stream.reset");
        assert!(!stream
            .snapshots("s")
            .iter()
            .any(|d| d["output_id"] == "io_text_m99"));
    }
    #[test]
    fn projected_parent_and_private_child_have_distinct_drafts_with_one_physical_identity() {
        let streams = Streams::default();
        let mut private = event("child", "physical", "text_delta", "internal value");
        private
            .payload
            .insert("model_output_visibility".into(), json!("internal"));
        streams.observe(&mut private);
        let mut public = event("parent", "physical", "text_delta", "public leaf");
        public
            .payload
            .insert("publication_key".into(), json!("parent-activation"));
        public.payload.insert(
            "result_source".into(),
            json!({"plan_execution_id":"plan","effect_sequence":2,"path":["answer"]}),
        );
        streams.observe(&mut public);
        let snapshots = streams.snapshots("s");
        assert_eq!(snapshots.len(), 2);
        let public = snapshots
            .iter()
            .find(|value| value["root_turn_id"] == "parent")
            .unwrap();
        assert_eq!(public["model_attempt_id"], "physical");
        assert_eq!(public["publication_key"], "parent-activation");
        assert_eq!(public["result_source"]["path"][0], "answer");
    }
    #[test]
    fn draft_snapshot_carries_actual_infer_provenance_and_first_visible_time() {
        let stream = Streams::default();
        let mut started = event("root", "attempt", "started", "");
        started
            .payload
            .insert("model_output_visibility".into(), json!("internal"));
        started.payload.insert(
            "inference_source".into(),
            json!({"plan_execution_id":"plan", "effect_sequence":2}),
        );
        stream.observe(&mut started);
        let mut text = started.clone();
        text.timestamp += chrono::Duration::seconds(1);
        text.payload.insert(
            "stream".into(),
            json!({"kind":"text_delta", "text":"typed value"}),
        );
        stream.observe(&mut text);
        let snapshot = &stream.snapshots("s")[0];
        assert_eq!(snapshot["model_output_visibility"], "internal");
        assert_eq!(snapshot["inference_source"]["plan_execution_id"], "plan");
        assert_eq!(snapshot["timestamp"], json!(text.timestamp));
        assert_eq!(snapshot["text"], "typed value");
    }

    #[test]
    fn cancelled_generation_fences_late_drafts_but_not_an_explicit_retry() {
        let streams = Streams::default();
        let mut first = event("root", "old", "text_delta", "old body");
        first.payload.insert("thread_generation".into(), json!(1));
        streams.observe(&mut first);
        let mut cancelled = first.clone();
        cancelled.topic = "runtime/thread_cancelled".into();
        streams.observe(&mut cancelled);
        assert!(streams.snapshots("s").is_empty());
        let mut late = first.clone();
        streams.observe(&mut late);
        assert!(
            !late.payload.contains_key("session_io_stream") || streams.snapshots("s").is_empty()
        );
        let mut retry = event("root", "new", "text_delta", "retry body");
        retry.payload.insert("thread_generation".into(), json!(2));
        streams.observe(&mut retry);
        assert_eq!(streams.snapshots("s")[0]["text"], "retry body");
        streams.observe(&mut cancelled);
        assert_eq!(
            streams.snapshots("s")[0]["text"],
            "retry body",
            "a late old-generation terminal must not erase the new generation"
        );
    }
    #[test]
    fn infer_and_thread_returns_close_only_their_actual_root_draft() {
        for topic in ["plan/infer_result", "runtime/thread_result"] {
            let stream = Streams::default();
            stream.observe(&mut event("infer-root", "infer-attempt", "started", ""));
            stream.observe(&mut event(
                "infer-root",
                "infer-attempt",
                "text_delta",
                "typed value",
            ));
            stream.observe(&mut event("other-root", "other-attempt", "started", ""));
            stream.observe(&mut event(
                "other-root",
                "other-attempt",
                "text_delta",
                "other draft",
            ));
            assert_eq!(stream.snapshots("s").len(), 2);
            let mut returned = event("infer-root", "infer-attempt", "completed", "");
            returned.topic = topic.into();
            stream.observe(&mut returned);
            assert_eq!(stream.snapshots("s").len(), 1);
            assert_eq!(stream.snapshots("s")[0]["text"], "other draft");
            let mut late = event("infer-root", "infer-attempt", "text_delta", "late");
            stream.observe(&mut late);
            assert!(!late.payload.contains_key("session_io_stream"));
        }
    }
}
#[derive(Default)]
struct State {
    lane_activity: super::lane_activity::LaneActivity,
    drafts: BTreeMap<String, Value>,
    // A first public byte is irreversible for interruption, even if the UI
    // draft is replaced, exceeds its byte budget or is evicted under load.
    published: BTreeMap<String, BTreeMap<String, u64>>,
    order: VecDeque<String>,
    closed: VecDeque<(String, Option<u64>)>,
}
impl Streams {
    pub(crate) fn has_public_text(&self, session: &str, turn: Option<(&str, u64)>) -> bool {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .published
            .get(session)
            .is_some_and(|turns| match turn {
                Some((root, generation)) => turns.get(root) == Some(&generation),
                None => !turns.is_empty(),
            })
    }

    pub fn observe(&self, event: &mut Event) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.lane_activity.observe(event) {
            event
                .payload
                .insert("session_io_lane_activity_changed".into(), json!(true));
            // This is a post-commit projection wakeup, independent of which
            // Web Event mirror wins Event-ID deduplication. Watch retains a
            // change received while a transport consumer is busy.
            self.lane_activity_changed
                .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
        }
        let Some(root) = event
            .payload
            .get("root_turn_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            return;
        };
        let generation = event
            .payload
            .get("thread_generation")
            .and_then(Value::as_u64);
        if matches!(
            event.topic.as_str(),
            "chat/reply"
                | "chat/no_reply"
                | "chat/cancelled"
                | "runtime/dialogue_interrupted"
                | "runtime/thread_cancelled"
                | "session/io_state"
                | "plan/infer_result"
                | "runtime/thread_result"
        ) {
            if let Some(session) = event.payload.get("session_id").and_then(Value::as_str) {
                if let Some(turns) = state.published.get_mut(session) {
                    if generation.is_none() || turns.get(&root) == generation.as_ref() {
                        turns.remove(&root);
                    }
                    if turns.is_empty() {
                        state.published.remove(session);
                    }
                }
            }
            state.drafts.retain(|_, draft| {
                draft["root_turn_id"] != root
                    || generation.is_some_and(|generation| {
                        draft["thread_generation"].as_u64() != Some(generation)
                    })
            });
            // Completed drafts must not leave an ever-growing eviction queue.
            let live_ids: std::collections::BTreeSet<_> = state.drafts.keys().cloned().collect();
            state.order.retain(|id| live_ids.contains(id));
            state.closed.push_back((root, generation));
            if state.closed.len() > 4096 {
                state.closed.pop_front();
            }
            return;
        }
        if event.topic != "runtime/model_stream"
            || state.closed.iter().any(|(closed, version)| {
                closed == &root && (version.is_none() || *version == generation)
            })
        {
            return;
        }
        let Some(attempt) = event
            .payload
            .get("model_attempt_id")
            .and_then(Value::as_str)
        else {
            return;
        };
        let publication = event.payload.get("publication_key").and_then(Value::as_str);
        let output_id = publication
            .filter(|key| *key != attempt)
            .map(|key| format!("io_text_{key}_{attempt}"))
            .unwrap_or_else(|| format!("io_text_{attempt}"));
        let Some(stream) = event.payload.get("stream") else {
            return;
        };
        let kind = stream["kind"].as_str().unwrap_or_default();
        if !matches!(
            kind,
            "started" | "text_delta" | "text_snapshot" | "failed" | "incomplete"
        ) {
            return;
        }
        if !state.drafts.contains_key(&output_id) {
            while state.drafts.len() >= MAX_DRAFTS {
                if let Some(id) = state.order.pop_front() {
                    state.drafts.remove(&id);
                } else {
                    break;
                }
            }
            state.order.push_back(output_id.clone());
            state.drafts.insert(output_id.clone(), json!({"type":"output.started","output_id":output_id,"root_turn_id":root,"session_id":event.payload.get("session_id"),"thread_id":event.payload.get("thread_id"),"thread_generation":event.payload.get("thread_generation"),"activation_id":event.payload.get("activation_id"),"model_attempt_id":attempt,"publication_key":publication,"result_source":event.payload.get("result_source"),"model_output_visibility":event.payload.get("model_output_visibility"),"inference_source":event.payload.get("inference_source"),"timestamp":event.timestamp,"delta_seq":0,"text":"","complete":false}));
        }
        let State {
            drafts, published, ..
        } = &mut *state;
        let draft = drafts.get_mut(&output_id).expect("draft inserted");
        if draft["aborted"] == true {
            return;
        }
        let mut update = draft.clone();
        match kind {
            "started" => {
                update["type"] = json!("output.started");
            }
            "text_delta" | "text_snapshot" => {
                let text = stream["text"].as_str().unwrap_or_default();
                if draft["model_output_visibility"] == "public"
                    && draft["text"].as_str().is_some_and(str::is_empty)
                    && !text.is_empty()
                {
                    if let (Some(session), Some(generation)) =
                        (draft["session_id"].as_str(), generation)
                    {
                        published
                            .entry(session.into())
                            .or_default()
                            .insert(root, generation);
                    }
                }
                let replace = kind == "text_snapshot";
                let current = if replace {
                    ""
                } else {
                    draft["text"].as_str().unwrap_or_default()
                };
                if current.len().saturating_add(text.len()) > MAX_DRAFT_BYTES {
                    draft["aborted"] = json!(true);
                    draft["text"] = json!("");
                    update["type"] = json!("stream.reset");
                    update["reason"] = json!("draft_buffer_exceeded; await the durable result");
                    update["text"] = json!("");
                } else {
                    let seq = draft["delta_seq"].as_u64().unwrap_or_default() + 1;
                    let first_visible = current.is_empty();
                    let prefix = format!("{current}{text}");
                    if first_visible {
                        draft["timestamp"] = json!(event.timestamp);
                        update["timestamp"] = json!(event.timestamp);
                    }
                    draft["text"] = json!(prefix);
                    draft["delta_seq"] = json!(seq);
                    update["type"] = json!("output.delta");
                    update["operation"] = json!(if replace {
                        "text.replace"
                    } else {
                        "text.append"
                    });
                    if replace {
                        // Reuse the existing complete-prefix contract. Old
                        // consumers already replace snapshots atomically;
                        // they must not append a corrected provisional leaf.
                        update["snapshot"] = json!(true);
                    }
                    update["text"] = json!(text);
                    update["delta_seq"] = json!(seq);
                }
            }
            _ => {
                draft["aborted"] = json!(true);
                update["type"] = json!("output.aborted");
                update["text"] = json!("");
            }
        }
        event.payload.insert("session_io_stream".into(), update);
    }
    pub(crate) fn verified_visible_reply(
        &self,
        session: &str,
        visible: &super::VisibleReply,
    ) -> Option<Value> {
        use sha2::{Digest, Sha256};
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let draft = state.drafts.get(&visible.output_id)?;
        if draft["session_id"] != session || draft["model_output_visibility"] != "public" {
            return None;
        }
        let text = draft["text"].as_str()?.get(..visible.bytes)?;
        if text.is_empty()
            || !format!("{:x}", Sha256::digest(text.as_bytes()))
                .eq_ignore_ascii_case(&visible.sha256)
        {
            return None;
        }
        let mut snapshot = draft.clone();
        snapshot["text"] = json!(text);
        Some(snapshot)
    }

    pub fn snapshots(&self, session: &str) -> Vec<Value> {
        self.snapshots_for_roots(session, None)
    }
    pub(crate) fn lane_activity(
        &self,
        session: &str,
        lane: &str,
        principal: Option<&str>,
    ) -> Vec<super::lane_activity::ResponseActivity> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .lane_activity
            .snapshot(session, lane, principal)
    }
    pub(crate) fn subscribe_lane_activity(&self) -> tokio::sync::watch::Receiver<u64> {
        self.lane_activity_changed.subscribe()
    }
    pub fn snapshot_roots(&self, session: &str) -> Vec<String> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .drafts
            .values()
            .filter(|draft| draft["session_id"] == session && draft["aborted"] != true)
            .filter_map(|draft| draft["root_turn_id"].as_str().map(str::to_owned))
            .collect()
    }
    pub fn snapshots_for_roots(
        &self,
        session: &str,
        roots: Option<&std::collections::HashSet<String>>,
    ) -> Vec<Value> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .drafts
            .values()
            .filter(|draft| draft["session_id"] == session && draft["aborted"] != true)
            .filter(|draft| {
                roots.is_none_or(|roots| {
                    draft["root_turn_id"]
                        .as_str()
                        .is_some_and(|root| roots.contains(root))
                })
            })
            .cloned()
            .map(|mut draft| {
                draft["snapshot"] = json!(true);
                draft
            })
            .collect()
    }
}
