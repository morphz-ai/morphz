//! Admission and evaluation are distinct boundaries. Never infer one from the other.
//! Persist references only. Never use today's session_projections or a
//! provider checkpoint as a substitute for missing historical evidence.
use super::rewind::digest;
use super::snapshot::{with_native, Owner};
use super::*;
use serde_json::Value;

pub(crate) const ORIGINAL: &str = "@original";
pub(crate) fn notice(id: &str) -> Value {
    json!({"delegation_id":id,"status":"completed","result_op":"context_snapshot.result"})
}
pub(crate) const SCOPE_ERROR: &str =
    "HISTORY_SCOPE_UNAVAILABLE: requires one verified owner of an active shared root or rewind session";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Anchor<'a> {
    Input(&'a str),
    Evaluation(&'a str),
}

/// Parent-only receipt. An admission has no physical model call.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvaluationBoundary {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub call_event_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model_attempt_id: String,
    pub input_event_id: String,
    pub input_sequence: u64,
    pub trigger_event_id: String,
    pub trigger_sequence: u64,
    pub input_digest: String,
    pub projection: String,
    pub differences: Vec<String>,
}

impl EvaluationBoundary {
    pub(super) fn anchor(&self) -> Anchor<'_> {
        if self.projection == "before_input_text_v1" {
            Anchor::Input(&self.input_event_id)
        } else {
            Anchor::Evaluation(&self.call_event_id)
        }
    }
}

// A preview is deliberately absent from the Recall residency manifest.
// Record a recipe, not a copy of the text. Routed results may be present
// outside the Inbox, or also inside it after a provider fallback.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Evidence {
    pub previews: BTreeMap<String, (usize, String)>,
    pub routed: BTreeSet<String>,
    pub signals: BTreeSet<String>,
    pub tool_limit: usize,
}

pub(crate) fn evidence(
    engine: &ContextEngine,
    context: &ContextView,
    routed: &HashSet<String>,
    signals: &[crate::memory::ThreadSignalRecord],
) -> Option<Value> {
    if engine.versions.is_none() {
        return None;
    }
    if context.observations.len() > MAX_LIVE || signals.len() > MAX_LIVE || routed.len() > MAX_LIVE
    {
        return Some(json!({"unavailable":"membership_budget"}));
    }
    let mut evidence = Evidence::default();
    for item in &context.observations {
        if item.representation == "preview" {
            evidence.previews.insert(
                item.id.clone(),
                (
                    item.visible_chars,
                    format!("{:x}", Sha256::digest(item.preview.as_bytes())),
                ),
            );
        }
    }
    if evidence.previews.is_empty() && routed.is_empty() && signals.len() == 1 {
        return None;
    }
    evidence.routed.extend(routed.iter().cloned());
    for item in &context.observations {
        evidence.routed.remove(&item.id);
    }
    evidence
        .signals
        .extend(signals.iter().map(|s| s.event_id.clone()));
    evidence.tool_limit = engine.config.observation_preview_chars;
    let Ok(body) = serde_json::to_value(&evidence) else {
        return Some(json!({"unavailable":"invalid_membership"}));
    };
    if serde_json::to_vec(&body).map_or(true, |b| b.len() > 24 * 1024) {
        return Some(json!({"unavailable":"membership_budget"}));
    }
    Some(body)
}

pub(super) fn validate_call_id(id: &str) -> ResultOf<()> {
    if !id.starts_with("call_") || validated_id(id).is_err() {
        return Err("expected an assistant call_event_id from evaluations".into());
    }
    Ok(())
}

pub(super) fn input_text(event: &Event) -> ResultOf<String> {
    if !crate::event::is_input_event(event) || event.topic != "chat/user_message" {
        return Err("HISTORY_INPUT_UNAVAILABLE: expected user input".into());
    }
    let original = event_text(event);
    let text = if let Some(message) = crate::session_io::event_message(event) {
        use crate::session_io::{Content, Data};
        match message.content {
            Content::Utf8 { value } => value,
            Content::Json {
                value: Data::Object(mut fields),
            } if message.format.id == "morphz.application.input"
                && matches!(message.format.version.as_str(), "1" | "17") =>
            {
                // The registered application envelope is metadata, not an
                // instruction, a routing capability or proof of identity.
                let valid_id =
                    |v: Option<Data>| matches!(v,Some(Data::String(id)) if !id.trim().is_empty());
                for key in ["input_id", "workspace_id", "author_actant_id"] {
                    if !valid_id(fields.remove(key)) {
                        return Err(
                            "HISTORY_INPUT_UNAVAILABLE: incomplete application envelope".into()
                        );
                    }
                }
                if message.format.version == "17" {
                    let Some(Data::Object(mut origin)) = fields.remove("channel_origin") else {
                        return Err("HISTORY_INPUT_UNAVAILABLE: missing channel origin".into());
                    };
                    if !valid_id(origin.remove("channel"))
                        || !valid_id(origin.remove("account_id"))
                        || !matches!(origin.remove("peer_name"), None | Some(Data::String(_)))
                        || !origin.is_empty()
                    {
                        return Err("HISTORY_INPUT_UNAVAILABLE: invalid channel origin".into());
                    }
                }
                let Some(Data::String(text)) = fields.remove("text") else {
                    return Err("HISTORY_INPUT_UNAVAILABLE: no application text".into());
                };
                if fields.is_empty() {
                    text
                } else {
                    original
                }
            }
            Content::Json {
                value: Data::Object(mut fields),
            } if message.format.id == "morphz.chat" => {
                let Some(Data::String(text)) = fields.remove("text") else {
                    return Err("HISTORY_INPUT_UNAVAILABLE: no chat text".into());
                };
                if fields.iter().any(|(key, v)| {
                    !matches!(key.as_str(), "attachments" | "references")
                        || !matches!(v,Data::Array(a) if a.is_empty())
                }) {
                    original
                } else {
                    text
                }
            }
            _ => original,
        }
    } else {
        original
    };
    if text.trim().is_empty() || text.len() > MAX_EVENT_BYTES {
        return Err("HISTORY_INPUT_UNAVAILABLE: empty or over budget".into());
    }
    Ok(text)
}

// A version is an authorized cut, not a promise that its trigger can be
// replayed verbatim. Validate that material only when it is actually used.
pub(super) fn anchor_digest(event: &Event) -> ResultOf<String> {
    match input_text(event) {
        Ok(text) => digest(&text),
        Err(_) => digest(&("historical-anchor/v1", &event.id, &event.payload)),
    }
}

// Some references can name nonresident objects in the original graph. Do not
// make those objects (including retired frames) retrievable through local Recall.
pub(super) fn visible_mind(
    m: &mut MindState,
    live: &BTreeMap<i64, String>,
    view: Option<&ContextViewManifest>,
) -> ResultOf<()> {
    m.frames.retain(|f| !m.retired.contains(&f.id));
    let frames = m
        .frames
        .iter()
        .map(|f| f.id.clone())
        .collect::<BTreeSet<_>>();
    if frames.len() != m.frames.len()
        || view.is_some_and(|v| frames.iter().ne(v.resident_frame_ids.iter()))
    {
        return Err("HISTORY_MIND_MEMBERSHIP_MISMATCH".into());
    }
    let mut visible = frames;
    visible.extend(live.values().cloned());
    for f in &mut m.frames {
        f.sources.retain(|s| visible.contains(s));
    }
    m.relations
        .retain(|r| visible.contains(&r.subject) && visible.contains(&r.object));
    m.protected.retain(|s| visible.contains(s));
    m.retired.clear();
    m.retiring.clear();
    m.checkpoints.clear();
    if m.frames.len() + m.relations.len() + live.len() > 4096
        || m.frames.iter().map(|f| f.sources.len()).sum::<usize>() > 16384
    {
        return Err("HISTORY_MEMBERSHIP_OVER_BUDGET".into());
    }
    Ok(())
}

// Recreate *only* material the recorded request disclosed. Replace the
// event in memory before building the private Recall index as well as the
// first message; the original store remains immutable.
pub(super) fn project_observation(e: &mut Event, evidence: Option<&Evidence>) -> ResultOf<()> {
    let Some(proof) = evidence else { return Ok(()) };
    let preview = proof.previews.get(&e.id);
    let routed = proof.routed.contains(&e.id);
    if preview.is_none() && !routed {
        return Ok(());
    }
    let text = if preview.is_some() && crate::session_io::event_message(e).is_some() {
        event_text(e)
    } else {
        visible_text(e)?
    };
    if routed
        && !matches!(
            e.event_type.as_str(),
            TYPE_TOOL_OUTPUT | crate::event::TYPE_AGENT_CALL
        )
    {
        return Err("HISTORY_ROUTED_EVENT_UNSUPPORTED".into());
    }
    if routed && e.event_type != TYPE_TOOL_OUTPUT {
        return Ok(());
    }
    if routed && replay_and_focus::is_full_recall_chunk(e, &event_text(e)) {
        return Ok(());
    }
    if preview.is_none() && crate::session_io::event_message(e).is_some() {
        return Err("HISTORY_INCOMPLETE_MATERIAL: typed preview".into());
    }
    let preview = if let Some((length, hash)) = preview {
        let (part, clipped) = tool_budget::preview_at(e, &text, *length);
        if !clipped || *length == 0 || format!("{:x}", Sha256::digest(part.as_bytes())) != *hash {
            return Err("HISTORY_PREVIEW_MISMATCH".into());
        }
        part
    } else {
        tool_budget::preview(e, &text, proof.tool_limit).0
    };
    if preview == text {
        return Ok(());
    }
    e.payload.insert("text".into(), Value::String(preview));
    for key in [
        "tool_calls",
        "references",
        "session_io",
        "io_message",
        "io_format_binding",
        "attachments",
        "model_attachments",
    ] {
        e.payload.remove(key);
    }
    Ok(())
}

#[test]
fn exec_preview_proof_replays_the_same_excerpt_without_expanding_the_log() {
    let raw = json!({"kind":"exec_result","execution":"completed","exit_code":1,
        "artifact_path":"/offline/never-open","output":format!("HEAD{}TAIL", "hidden".repeat(400))})
    .to_string();
    let event = Event::new(
        "ev".into(),
        "System-Executor".into(),
        TYPE_TOOL_OUTPUT.into(),
        "chat/tool_output".into(),
        serde_json::from_value(json!({"tool_name":"exec","text":raw,
            "tool_status":"success","exec_preview_tokens":64,"result_preview_chars":3000}))
        .unwrap(),
    );
    let (preview, clipped) = tool_budget::preview(&event, &raw, 3000);
    assert!(clipped && preview.contains("TAIL") && preview.len() < raw.len());
    let mut proof = Evidence {
        tool_limit: 3000,
        ..Default::default()
    };
    proof.previews.insert(
        event.id.clone(),
        (
            preview.chars().count(),
            format!("{:x}", Sha256::digest(preview.as_bytes())),
        ),
    );
    let mut replay = event.clone();
    project_observation(&mut replay, Some(&proof)).unwrap();
    assert_eq!(replay.payload["text"], preview);
    let mut changed = event.clone();
    changed
        .payload
        .insert("exec_preview_tokens".into(), json!(32));
    assert!(project_observation(&mut changed, Some(&proof)).is_err());
    proof.previews.clear();
    proof.routed.insert(event.id.clone());
    let mut routed = event;
    project_observation(&mut routed, Some(&proof)).unwrap();
    assert_eq!(routed.payload["text"], preview);
}

fn public_prefix(e: &Event) -> ResultOf<Option<String>> {
    let mut prefix = None;
    for (field, identity) in [
        ("concurrent_assistant_reply", "root_turn_id"),
        ("interrupted_assistant_reply", "id"),
    ] {
        let Some(v) = e.payload.get(field).filter(|v| !v.is_null()) else {
            continue;
        };
        if prefix.is_some()
            || !crate::event::is_input_event(e)
            || v[identity].as_str().is_none_or(str::is_empty)
        {
            return Err("HISTORY_INCOMPLETE_MATERIAL: ambiguous public prefix".into());
        }
        prefix = Some(
            v["text"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("HISTORY_INCOMPLETE_MATERIAL: missing public prefix")?
                .to_owned(),
        );
    }
    Ok(prefix)
}

pub(super) fn visible_text(e: &Event) -> ResultOf<String> {
    // An observation is not a byte grant. Keep the public receipt (including
    // inert references) even when its external object is no longer available.
    // Only an explicit, authorized read may open that exact object.
    use crate::session_io::{self, projection};
    // Only the receipt is historical evidence. Never follow a Recall cursor,
    // reopen an exec log, or run the original tool in the parent workspace.
    if e.event_type == TYPE_TOOL_OUTPUT
        && e.payload.get("tool_name").and_then(Value::as_str) == Some("recall")
    {
        let text = event_text(e);
        if replay_and_focus::is_full_recall_chunk(e, &text) {
            let page: Value = serde_json::from_str(&text)?;
            if !page["typed_page"].is_null() {
                let data: session_io::Data = serde_json::from_value(page["typed_page"].clone())?;
                return Ok(data.json());
            }
            if !page["typed_message"].is_null() {
                let mut typed = e.clone();
                typed
                    .payload
                    .insert("io_message".into(), page["typed_message"].clone());
                if !page["format_binding"].is_null() {
                    typed
                        .payload
                        .insert("io_format_binding".into(), page["format_binding"].clone());
                }
                typed.payload.remove("tool_name");
                return visible_text(&typed);
            }
        }
    }
    if let Some(msg) = session_io::event_message(e) {
        let budget = if let Some(v) = e.payload.get("session_io") {
            let input: session_io::AcceptedInput = serde_json::from_value(v.clone())?;
            input
                .binding
                .limits
                .max_projection_bytes
                .saturating_sub(projection::input_overhead(&input.binding))
        } else {
            let limits: session_io::Limits = e
                .payload
                .get("io_limits")
                .cloned()
                .map(serde_json::from_value)
                .transpose()?
                .unwrap_or_default();
            let binding: Option<session_io::FormatBinding> = e
                .payload
                .get("io_format_binding")
                .cloned()
                .map(serde_json::from_value)
                .transpose()?;
            limits.max_projection_bytes.saturating_sub(
                binding
                    .as_ref()
                    .map(projection::definition_bytes)
                    .unwrap_or_default(),
            )
        };
        if msg
            .content
            .expression()
            .to_string()
            .len()
            .saturating_add(128)
            > budget
        {
            return Err("HISTORY_INCOMPLETE_MATERIAL: typed preview".into());
        }
    }
    // event_text is what the Inbox used. material() would add hidden
    // tool arguments even when only assistant text was rendered.
    Ok(match public_prefix(e)? {
        Some(text) => json!({"partial_assistant_reply":text, "input":event_text(e)}).to_string(),
        None => event_text(e),
    })
}

pub(super) struct Original {
    pub index: Option<usize>,
    pub text: String,
    pub prefix: Option<String>,
}

impl Original {
    pub(super) fn from_event(index: Option<usize>, e: &Event) -> ResultOf<Self> {
        Ok(Self {
            index,
            text: input_text(e)?,
            prefix: public_prefix(e)?,
        })
    }
}

pub(super) fn first_input(p: &snapshot::Basis, s: &sealed::Start) -> ResultOf<Option<Original>> {
    let Some(b) = p.frozen.info.evaluation.as_ref() else {
        if s.task == ORIGINAL {
            return Err("@original requires before_input or before_evaluation".into());
        }
        return Ok(None);
    };
    if s.task != ORIGINAL {
        return Ok(Some(Original {
            index: None,
            text: s.task.clone(),
            prefix: None,
        }));
    }
    if let Some(event) = p.pending_input.as_ref() {
        return Ok(Some(Original::from_event(None, event)?));
    }
    let (n, event) = p
        .events
        .iter()
        .enumerate()
        .find(|(_, e)| e.id == b.input_event_id)
        .ok_or("cannot exclude the replay input; use before_input to select prior observations")?;
    let text = input_text(event)?;
    if digest(&text)? != b.input_digest {
        return Err("historical input mismatch".into());
    }
    Ok(Some(Original {
        index: Some(n),
        text,
        prefix: public_prefix(event)?,
    }))
}

impl Versions {
    // Attached failures wake the parent through the native delivery path.
    // Also keep the diagnostic on the same private result surface as detached.
    pub(crate) async fn record_attached_failure(
        &self,
        o: &Owner,
        id: &str,
        reason: &str,
    ) -> ResultOf<()> {
        with_native!(self, k, db, {
            let mut tx = k::enter(db, o).await?;
            let Some(meta) = k::private(&self.workspace, &mut tx, o, &audit::metadata(id)).await?
            else {
                return Ok(());
            };
            let key = format!("fork_{id}_result_1");
            if k::private(&self.workspace, &mut tx, o, &key)
                .await?
                .is_none()
            {
                let until = meta["expires_at"].as_i64().ok_or("missing audit expiry")?;
                k::write_private(
                    &mut tx,
                    o,
                    &key,
                    &json!({"delegation_id":id,"status":"failed","reason":reason}),
                    until,
                )
                .await?;
                tx.commit().await?;
                self.expiry.notify(until);
            }
            Ok(())
        })
    }

    // Only the sealed runner owns settlement. A private result is already
    // durable at this point; crash recovery uses it without another request.
    pub(crate) async fn finish_historical(
        &self,
        o: &Owner,
        delegation: &crate::memory::DelegationRecord,
        success: bool,
        text: &str,
    ) -> ResultOf<Option<&'static str>> {
        with_native!(self, k, db, {
            let mut tx = k::enter(db, o).await?;
            let id = &delegation.id;
            let mut final_status = if success { "completed" } else { "failed" };
            let changed=sqlx::query("UPDATE delegations SET status=$1,updated_at=$2
                WHERE id=$3 AND parent_context_id=$4 AND parent_session_id=$5 AND initiating_principal_id=$6
                AND status='running' AND context_scope='cognitive_sealed' AND task=$7")
                .bind(final_status).bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos,true))
                .bind(id).bind(&o.context).bind(&o.session).bind(&o.principal).bind(&delegation.task).execute(&mut *tx).await?;
            if changed.rows_affected() == 0 {
                return Ok(None);
            }
            if success {
                if let Err(e) =
                    k::verify_fork_answer(&self.workspace, &mut tx, delegation, text, false).await
                {
                    if !e.is::<sealed::DeliveryRevoked>() {
                        return Err(e);
                    }
                    final_status = "failed";
                    sqlx::query("UPDATE delegations SET status='failed' WHERE id=$1")
                        .bind(id)
                        .execute(&mut *tx)
                        .await?;
                }
            } else if let Some(meta) =
                k::private(&self.workspace, &mut tx, o, &audit::metadata(id)).await?
            {
                let failure = serde_json::from_str::<Value>(text)?;
                let until = meta["expires_at"].as_i64().ok_or("missing audit expiry")?;
                // quota() rejects before any write. Even a full private store
                // must let the CAS settle a failed branch, never re-dispatch.
                match k::write_private(&mut tx, o, &format!("fork_{id}_result_1"), &failure, until)
                    .await
                {
                    Ok(()) => self.expiry.notify(until),
                    Err(e) if e.to_string() == "FORK_QUOTA_EXCEEDED" => (),
                    Err(e) => return Err(e),
                }
            }
            tx.commit().await?;
            Ok(Some(final_status))
        })
    }
}

pub(super) fn verify_route(
    engine: &ContextEngine,
    client: &dyn crate::llm::Client,
    s: &sealed::Start,
    b: &ModelAttemptBinding,
) -> ResultOf<()> {
    let alias = s.model.as_deref().ok_or("HISTORY_MODEL_UNAVAILABLE")?;
    if !client.model_is_agent_allowed(alias)
        || !engine
            .agent_allowed_evaluation_models()
            .iter()
            .any(|m| m == alias)
    {
        return Err("HISTORY_MODEL_NOT_AUTHORIZED".into());
    }
    let candidates = client.tool_projection_models(alias);
    if b.requested_alias != alias
        || b.physical_model.trim().is_empty()
        || b.physical_model == "unknown"
        || (candidates.is_empty() && b.physical_model != alias)
        || candidates.iter().any(|m| m.model != b.physical_model)
    {
        return Err("HISTORY_MODEL_MISMATCH: require an unambiguous single-model route".into());
    }
    Ok(())
}

impl Versions {
    pub(crate) async fn historical_result(
        &self,
        o: &Owner,
        id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ResultOf<SnapshotPage> {
        validated_id(id)?;
        if !id.starts_with("delegation_sealed_") || !(1..=50).contains(&limit) {
            return Err("invalid historical result request".into());
        }
        with_native!(self, k, db, {
            let mut tx = k::begin_read(db).await?;
            let meta = k::private(&self.workspace, &mut tx, o, &audit::metadata(id))
                .await?
                .ok_or("private result unavailable")?;
            let f = k::snapshot(
                &self.workspace,
                &mut tx,
                o,
                meta["snapshot_id"].as_str().ok_or("missing result owner")?,
                &self.generation,
                true,
            )
            .await?;
            if f.info.evaluation.is_none()
                || meta["delegation_id"] != id
                || meta["version"] != f.info.manifest_digest
            {
                return Err("not a historical fork".into());
            }
            if meta["execution"] == "normal" {
                return Err("Normal forks return via delegate; use context_snapshot.audit summary for status and result_event_id".into());
            }
            let status = k::fork_status(&mut tx, o, id).await?.0;
            let mut item = json!({"status":status,"delegation_id":id,"model":meta["model"],"requested_model":meta["requested_model"]});
            let mut next_cursor = None;
            if status == "failed" {
                item["reason"] = json!("private_execution_failed");
                if let Some(failure) =
                    k::private(&self.workspace, &mut tx, o, &format!("fork_{id}_result_1")).await?
                {
                    item["reason"] = failure["reason"].clone();
                }
            }
            if status == "completed" {
                let done = k::private(&self.workspace, &mut tx, o, &format!("fork_{id}_result_0"))
                    .await?
                    .ok_or("private answer expired")?;
                if done["delegation_id"] != id
                    || done["projection_digest"] != meta["projection_digest"]
                    || done["model"] != meta["model"]
                    || done["version_digest"] != meta["version"]
                {
                    return Err("historical result mismatch".into());
                }
                let raw = done["result"].as_str().ok_or("missing private text")?;
                let hash = digest(&raw)?;
                let tag = |n: usize| digest(&(id, o, &hash, n));
                let start = if let Some(s) = cursor {
                    let (n, sig) = s.split_once(':').ok_or("invalid result cursor")?;
                    let n = n.parse::<usize>()?;
                    if n >= raw.len() || !raw.is_char_boundary(n) || sig != tag(n)? {
                        return Err("wrong result cursor".into());
                    }
                    n
                } else {
                    0
                };
                let mut end = raw.len().min(start + limit.min(16) * 1024);
                while !raw.is_char_boundary(end) {
                    end -= 1;
                }
                item["result"] = json!(&raw[start..end]);
                item["result_digest"] = json!(hash);
                if end < raw.len() {
                    next_cursor = Some(format!("{end}:{}", tag(end)?));
                }
            } else if cursor.is_some() {
                return Err("no completed result".into());
            }
            tx.commit().await?;
            let mut fresh = db.acquire().await?;
            k::authorize(&self.workspace, &mut fresh, o, &f, &self.generation).await?;
            k::check_sources(&self.workspace, &mut fresh, &f.sources, &self.generation).await?;
            Ok(SnapshotPage {
                items: vec![item],
                next_cursor,
            })
        })
    }
}

impl Versions {
    pub(super) async fn input_points(
        &self,
        o: &Owner,
        cursor: Option<&str>,
        limit: usize,
    ) -> ResultOf<SnapshotPage> {
        if !(1..=50).contains(&limit) || cursor.is_some_and(|c| c.len() > MAX_ANCHOR_BYTES) {
            return Err("invalid inputs page".into());
        }
        with_native!(self, k, db, {
            let lease = k::authenticated(
                &self.workspace,
                &mut *db.acquire().await?,
                o,
                &self.generation,
            )
            .await?;
            let tag = |stamp: &str, event: &str| digest(&("inputs/v1", o, &lease, stamp, event));
            let before = if let Some(token) = cursor {
                let (stamp, event, sig): (String, String, String) = serde_json::from_str(token)?;
                if tag(&stamp, &event)? != sig {
                    return Err("wrong inputs cursor".into());
                }
                Some((stamp, event))
            } else {
                None
            };
            let page = self
                .list_points(
                    &o.session,
                    &o.principal,
                    before.as_ref().map(|(t, id)| (t.as_str(), id.as_str())),
                    limit,
                )
                .await?;
            let next_cursor = match (page.next_before_created, page.next_before_event_id) {
                (Some(at), Some(id)) => Some(serde_json::to_string(&(&at, &id, tag(&at, &id)?))?),
                _ => None,
            };
            let items = page
                .items
                .into_iter()
                .filter(|p| p.available)
                .map(|p| {
                    json!({"input_event_id":p.event_id,"timestamp":p.created_at,
                       "mind_version":p.mind_revision,"observations":p.live_count})
                })
                .collect();
            if k::authenticated(
                &self.workspace,
                &mut *db.acquire().await?,
                o,
                &self.generation,
            )
            .await?
                != lease
            {
                return Err(SCOPE_ERROR.into());
            }
            Ok(SnapshotPage { items, next_cursor })
        })
    }

    pub(crate) async fn evaluations(
        &self,
        o: &Owner,
        cursor: Option<&str>,
        limit: usize,
    ) -> ResultOf<SnapshotPage> {
        if !(1..=50).contains(&limit) {
            return Err("evaluation limit must be 1..50".into());
        }
        with_native!(self, k, db, {
            let mut tx = k::begin_read(db).await?;
            let (page, lease) =
                k::evaluations(&self.workspace, &mut tx, o, &self.generation, cursor, limit)
                    .await?;
            tx.commit().await?;
            let mut fresh = db.acquire().await?;
            if k::authenticated(&self.workspace, &mut fresh, o, &self.generation).await? != lease {
                return Err(SCOPE_ERROR.into());
            }
            Ok(page)
        })
    }
}
