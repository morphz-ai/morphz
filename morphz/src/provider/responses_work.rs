//! Lossless stateless Responses continuation for a single Work thread.
//!
//! The Context engine remains the authority for every result. Keep only
//! provider outputs, proven evaluation tails and fingerprints here, never a second copy of the Inbox.
//! A cache miss, restart or interrupted stream needs no special recovery.
use super::errors_and_cache::{sha256_json, OPENAI_TRACKED_CACHE_COHORTS};
use super::{json, Arc, Digest, ModelAttemptBinding, Mutex, Response, Sha256, Value};
use crate::llm::{PromptTokenAccuracy, PromptTokenCount};
use crate::sexpr::SExpr;
use std::collections::{BTreeMap, HashMap, VecDeque};

type Key = [u8; 32];

tokio::task_local! {
    static ACTIVE: Work;
}

/// Eligibility of the current evaluation is independent of the visibility
/// of previously admitted, local turns. A peer can change the former only.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Evaluation {
    Local,
    /// Proof of the exact visible peer projection, or the continued ownership
    /// of an attached group with no peer content in its scheduling metadata.
    Scoped(Key),
    Transient,
    FinalStep,
}

impl Evaluation {
    /// Re-evaluate membership from the current bounded view. A parent's
    /// historical "running" snapshot can be superseded by "completed" while
    /// its children are still visible. Never grant this to a detached peer,
    /// another principal, a changed generation or a preview of child work.
    pub(crate) fn attached_group(
        owner: &crate::memory::ThreadRecord,
        view: &crate::orchestrator::context::ContextView,
    ) -> Option<Self> {
        use crate::memory::{ThreadLifetime, ThreadSupervisorKind};

        if view.thread_groups.is_empty() || view.thread_group_members.is_empty() {
            return None;
        }
        let groups = view
            .thread_groups
            .iter()
            .filter(|g| {
                g.supervisor_kind == ThreadSupervisorKind::Thread
                    && g.supervisor_id == owner.id
                    && g.generation == owner.generation
                    && g.session_id == owner.session_id
                    && g.context_id == owner.context_id
            })
            .map(|g| g.id.as_str())
            .collect::<std::collections::HashSet<_>>();
        if groups.len() != view.thread_groups.len() {
            return None;
        }
        let threads = view
            .threads
            .iter()
            .map(|t| (t.id.as_str(), t))
            .collect::<HashMap<_, _>>();
        let mut children = BTreeMap::new();
        for m in &view.thread_group_members {
            let t = *threads.get(m.thread_id.as_str())?;
            let route = &t.supervision;
            if !groups.contains(m.group_id.as_str())
                || t.context_id != owner.context_id
                || t.session_id != owner.session_id
                || t.agent_id != owner.agent_id
                || t.initiating_principal_id != owner.initiating_principal_id
                || route.lifetime != ThreadLifetime::Attached
                || route.supervisor_kind != ThreadSupervisorKind::Thread
                || route.supervisor_id.as_deref() != Some(&owner.id)
                || route.parent_thread_id.as_deref() != Some(&owner.id)
                || route.generation != owner.generation
                || route.thread_group_id.as_deref() != Some(&m.group_id)
                || children
                    .insert(t.root_turn_id.as_str(), (&t.id, t.generation, &m.group_id))
                    .is_some()
            {
                return None;
            }
        }
        let activations = view
            .active_activations
            .iter()
            .map(|a| (a.id.as_str(), a))
            .collect::<HashMap<_, _>>();
        for peer in &view.concurrent_activations {
            let active = activations.get(peer.activation_id.as_str())?;
            let (_, generation, _) = children.get(peer.root_turn_id.as_str())?;
            if !peer.is_scheduler_metadata_only()
                || peer.session_id != owner.session_id
                || active.agent_id != owner.agent_id
                || active.context_id != owner.context_id
                || active.session_id != owner.session_id
                || active.generation != *generation
                || active.root_turn_id != peer.root_turn_id
                || active.initiating_principal_id != owner.initiating_principal_id
            {
                return None;
            }
        }
        Some(Self::Scoped(sha256_json(&json!([
            "attached-group",
            children
        ]))))
    }

    pub(crate) fn with_peers(
        session: &str,
        peers: &[crate::orchestrator::context::ConcurrentActivationView],
    ) -> Self {
        if !peers.is_empty()
            && peers.iter().all(|p| {
                p.session_id == session
                    && !p.activation_id.is_empty()
                    && !p.root_turn_id.is_empty()
                    && !p.thread_id.is_empty()
            })
        {
            Self::Scoped(sha256_json(&json!(peers)))
        } else {
            Self::Transient
        }
    }
}

/// Never inferred from a prompt, model argument, cache key or caller header.
pub(crate) struct Work {
    thread: Key,
    session: String,
    activation: String,
    call_event: String,
    // Durable assistant event + output event -> admitted observation.
    results: HashMap<String, (String, u64)>,
    turns: HashMap<String, Key>,
    headroom: u64,
    evaluation: Evaluation,
}

impl Work {
    pub(crate) fn new<'a>(
        activation: &crate::memory::ThreadActivationRecord,
        thread: &str,
        model_attempt: &str,
        results: impl Iterator<Item = (String, (String, u64))>,
        turns: impl Iterator<Item = (&'a str, &'a str)>,
        headroom: u64,
        evaluation: Evaluation,
    ) -> Self {
        Self {
            thread: sha256_json(&json!([
                activation.agent_id,
                activation.context_id,
                activation.session_id,
                activation.initiating_principal_id,
                thread,
                activation.root_turn_id,
                activation.generation
            ])),
            session: activation.session_id.clone(),
            activation: activation.id.clone(),
            call_event: format!("call_{model_attempt}"),
            results: results.collect(),
            turns: turns
                .filter_map(|(id, text)| {
                    let turn = id
                        .strip_prefix("turn-entry:")?
                        .strip_prefix(&activation.root_turn_id)?
                        .strip_prefix(':')?;
                    Some((turn.to_owned(), Sha256::digest(text.as_bytes()).into()))
                })
                .collect(),
            headroom,
            evaluation,
        }
    }

    pub(crate) async fn run<F: std::future::Future>(self, f: F) -> F::Output {
        ACTIVE.scope(self, f).await
    }
}

// Per credential generation. Bound both the number of idle threads and
// retained payload bytes. Eviction only removes an optimization.
const STORE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Store(Mutex<VecDeque<Arc<Chain>>>);

/// Calibration is based on the logical request, but the provider counts
/// the rendered one. The difference already includes the rendered history.
/// No other thread, media inventory or uncalibrated estimate earns credit.
#[derive(Clone, Copy)]
pub(super) struct WorkUsage {
    pub key: u64,
    pub shape: u64,
    pub anchor: super::errors_and_cache::PromptUsageAnchor,
}

impl WorkUsage {
    fn applied_to(&self, count: &PromptTokenCount) -> bool {
        count.accuracy == PromptTokenAccuracy::UsageCalibratedEstimate
            && count.calibration_key == Some(self.key)
            && count.calibration_shape == Some(self.shape)
            && count.tokens > 0
            && count.base_estimate_tokens > 0
            && count.tokens as i128 - count.base_estimate_tokens as i128
                == self.anchor.actual_prompt_tokens as i128
                    - self.anchor.base_estimate_tokens as i128
    }
}

struct Chain {
    usage: Option<WorkUsage>,
    key: Key,
    source: Vec<Key>,
    groups: Vec<Group>,
    pending: Arc<Batch>,
    bytes: usize,
}

struct Batch {
    activation: String,
    call_event: String,
    items: Vec<Value>,
    status: Option<Arc<Status>>,
    bytes: usize,
    tokens: u64,
}

#[derive(Clone)]
struct Group {
    start: usize,
    end: usize,
    output: Arc<Batch>,
    include_status: bool,
    receipts: Vec<Receipt>,
}

#[derive(Clone)]
struct Receipt {
    index: usize,
    id: String,
    sequence: u64,
    // Only remove a verified exact copy of the native invocation.
    inline: Option<Substitution>,
    change: Option<Substitution>,
}

#[derive(Clone)]
struct Substitution {
    span: std::ops::Range<usize>,
    replacement: String,
}

impl Substitution {
    fn unique(text: &str, before: &str, replacement: String) -> Option<Self> {
        let mut found = text.match_indices(before);
        let (pos, _) = found.next()?;
        found.next().is_none().then_some(Self {
            span: pos..pos + before.len(),
            replacement,
        })
    }

    fn apply(&self, s: &mut String) {
        s.replace_range(self.span.clone(), &self.replacement);
    }
}

impl Group {
    fn visible(&self, work: &Work) -> bool {
        if self.include_status && !self.output.status_visible(work) {
            return false;
        }
        self.receipts.iter().all(|r| {
            work.results
                .get(&format!("output_{}_{}", self.output.activation, r.id))
                .is_some_and(|(event, seq)| event == &self.output.call_event && *seq == r.sequence)
        })
    }
}

fn inline_call(
    form: &SExpr,
    text: &str,
    call: &Value,
    verified_change: bool,
) -> Option<Substitution> {
    use crate::session_io::native::parse_tool_arguments;

    let (tool, at_source) = match (
        form.get_path(&["inbox-append", "observation", "tool-call"]),
        form.get_path(&["source", "tool-call"]),
    ) {
        (Some(t), None) => (t, false),
        (None, Some(t)) => (t, true),
        _ => return None,
    };
    let SExpr::List(fields) = tool else {
        return None;
    };
    let id = atom(tool, &["id"])?;
    if fields.len() != 4
        || id.is_empty()
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        || id != call["call_id"]
        || atom(tool, &["name"])? != call["name"]
    {
        return None;
    }
    let from_diff = verified_change && tool.get_path(&["arguments-from-diff"]).is_some();
    if !from_diff
        && parse_tool_arguments(atom(tool, &["arguments"])?).ok()?
            != parse_tool_arguments(call["arguments"].as_str()?).ok()?
    {
        return None;
    }
    let replacement = if at_source {
        // Progress and annotations share this source. Keep the id/name
        // anchor used by result-of and accepted-by-source in this delta.
        let key = if from_diff {
            "arguments-from-diff"
        } else {
            "arguments"
        };
        if !matches!(&fields[3], SExpr::List(v) if matches!(v.first(), Some(SExpr::Atom(k)) if k == key))
        {
            return None;
        }
        SExpr::List(fields[..3].to_vec()).to_string()
    } else {
        format!("(caused-by {id})")
    };
    Substitution::unique(text, &tool.to_string(), replacement)
}

fn change_body(prior: &Value, form: &SExpr, call: &Value, sequence: u64) -> Option<Substitution> {
    let s = text(prior)?.trim_end();
    if !s.trim_start().starts_with("(context-delta ") {
        return None;
    }
    let previous = crate::sexpr::parse(s.trim()).ok()?;
    let (full, short) =
        crate::orchestrator::orchestrator::native_change(&previous, form, call, sequence)?;
    Substitution::unique(s, &full, short)
}

// A tool wake can have an explicit mutable evaluation after its last
// observation. Carry that item ONLY when a newer evaluation supersedes
// it and the exact canonical TurnEntry is still admitted. Never copy an
// Inbox, a bare annotation receipt, a peer directory or an arbitrary tail.
struct Status {
    proof: Key,
    peers: Option<Key>,
    item: Value,
    bytes: usize,
    tokens: u64,
}

enum VerifiedTail {
    ReplaceOnly,
    Retain(Arc<Status>),
}

impl Work {
    // Superseding an old status and retaining this one are independent.
    // A new full directory or a peer wake can do the former but not the latter.
    fn verified_tail(&self, item: &Value) -> Option<VerifiedTail> {
        let proof = *self.turns.get(&self.activation)?;
        if self.evaluation == Evaluation::FinalStep {
            return Some(VerifiedTail::ReplaceOnly);
        }
        let parts = item.get("content")?.as_array()?;
        if item.get("role")? != "user"
            || !(1..=2).contains(&parts.len())
            || parts.iter().any(|p| p["type"] != "input_text")
            || parts.get(1).is_some_and(|p| {
                !p["text"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("\n(current-response-annotations "))
            })
        {
            return None;
        }
        let s = parts[0]["text"].as_str()?.trim();
        if !s.starts_with("(context-delta ") {
            return None;
        }
        let form = crate::sexpr::parse(s).ok()?;
        let patch = atom(&form, &["kernel", "patch-current-activation", "id"]);
        if atom(&form, &["operation"]) != Some("set-active-evaluation")
            || patch.or_else(|| atom(&form, &["kernel", "current-activation", "id"]))?
                != self.activation
            || form.get_path(&["inbox-append"]).is_some()
        {
            return None;
        }
        if self.evaluation == Evaluation::Transient
            || patch.is_none()
            || atom(&form, &["kernel", "wake", "cause"]) != Some("tool-output")
            || form.get_path(&["session-directory"]).is_some()
        {
            return Some(VerifiedTail::ReplaceOnly);
        }
        let peers = match self.evaluation {
            Evaluation::Scoped(key) => Some(key),
            _ => None,
        };
        Some(VerifiedTail::Retain(Arc::new(Status {
            proof,
            peers,
            item: item.clone(),
            bytes: serde_json::to_vec(item).ok()?.len(),
            tokens: super::protocol_client::serialized_request_token_estimate(item) as u64,
        })))
    }
}

pub(super) struct Dispatch {
    status: Option<Arc<Status>>,
    key: Key,
    previous: Option<Arc<Chain>>,
    source: Vec<Key>,
    groups: Vec<Group>,
    activation: String,
    call_event: String,
}

fn text(item: &Value) -> Option<&str> {
    if item.get("role")? != "user" {
        return None;
    }
    let content = item.get("content")?;
    if let Some(s) = content.as_str() {
        return Some(s);
    }
    let [part] = content.as_array()?.as_slice() else {
        return None;
    };
    (part.get("type")? == "input_text").then(|| part.get("text")?.as_str())?
}

fn atom<'a>(form: &'a SExpr, path: &[&str]) -> Option<&'a str> {
    if let SExpr::Atom(s) = form.get_path(path)? {
        Some(s)
    } else {
        None
    }
}

impl Batch {
    fn input_only(activation: &str, call_event: &str, status: &Option<Arc<Status>>) -> Self {
        Self {
            activation: activation.to_owned(),
            call_event: call_event.to_owned(),
            items: vec![],
            status: status.clone(),
            bytes: status.as_ref().map_or(0, |s| s.bytes),
            tokens: 0,
        }
    }

    fn status_visible(&self, work: &Work) -> bool {
        self.status.as_ref().is_some_and(|s| {
            work.turns.get(&self.activation) == Some(&s.proof)
                && s.peers
                    .is_none_or(|key| work.evaluation == Evaluation::Scoped(key))
        })
    }

    fn pair(&self, work: &Work, start: usize, input: &[Value]) -> Option<Vec<Receipt>> {
        let mut expected = HashMap::new();
        for call in self
            .items
            .iter()
            .filter(|item| item["type"] == "function_call")
        {
            let id = call["call_id"].as_str()?;
            let (event, seq) = work
                .results
                .get(&format!("output_{}_{id}", self.activation))?;
            if event != &self.call_event
                || expected
                    .insert(format!("@e{seq}"), (id, call, *seq))
                    .is_some()
            {
                return None;
            }
        }
        if expected.is_empty() {
            return None;
        }
        let mut receipts = vec![];
        // Parse only NEW envelopes. The ref locates an already authorized
        // receipt, including compressed read-ok where no call id is printed.
        for (i, item) in input.iter().enumerate().skip(start) {
            let Some(s) = text(item).filter(|s| s.trim_start().starts_with("(context-delta "))
            else {
                continue;
            };
            let forms = crate::sexpr::parse_all(s).ok()?;
            let form = forms.first()?;
            if atom(form, &["operation"]) != Some("append-inbox-observation") {
                continue;
            }
            let Some(reference) = atom(form, &["inbox-append", "observation", "ref"]) else {
                continue;
            };
            if let Some((id, call, sequence)) = expected.remove(reference) {
                for path in [
                    &["source", "tool-call", "id"][..],
                    &["inbox-append", "observation", "tool-call", "id"],
                ] {
                    if atom(form, path).is_some_and(|v| v != id) {
                        return None;
                    }
                }
                let change = if i > start && matches!(call["name"].as_str(), Some("write" | "edit"))
                {
                    change_body(&input[i - 1], form, call, sequence)
                } else {
                    None
                };
                let inline = inline_call(form, s, call, change.is_some());
                receipts.push(Receipt {
                    index: i,
                    id: id.to_string(),
                    sequence,
                    change: if inline.is_some() { change } else { None },
                    inline,
                });
            }
        }
        expected.is_empty().then_some(receipts)
    }
}

impl Store {
    pub(super) fn prepare(
        &self,
        binding: &ModelAttemptBinding,
        request: &mut Value,
        measurement: Option<&PromptTokenCount>,
    ) -> Option<Dispatch> {
        ACTIVE
            .try_with(|work| {
                if binding
                    .request_session_id
                    .as_ref()
                    .is_some_and(|s| s != &work.session)
                    || request["store"] == true
                    || !request["previous_response_id"].is_null()
                    || !request["conversation"].is_null()
                    || !request["prompt_cache_key"].is_string()
                    || request["prompt_cache_options"]["mode"] == "explicit"
                {
                    return None;
                }
                let mut h = Sha256::new();
                h.update(work.thread);
                h.update(serde_json::to_vec(binding).ok()?);
                for (name, value) in request.as_object()? {
                    if name != "input" {
                        h.update(serde_json::to_vec(&(name, value)).ok()?);
                    }
                }
                let key = h.finalize().into();
                let input = request.get_mut("input")?.as_array_mut()?;
                if input.is_empty()
                    || input
                        .iter()
                        .any(|item| !item["type"].is_null() && item["type"] != "message")
                {
                    return None;
                }
                let previous = self.0.lock().ok()?.iter().find(|c| c.key == key).cloned();
                let tail = work.verified_tail(input.last()?);
                let supersedes = tail.is_some();
                let mut next = Dispatch {
                    status: match tail {
                        Some(VerifiedTail::Retain(status)) => Some(status),
                        _ => None,
                    },
                    key,
                    previous,
                    source: input.iter().map(sha256_json).collect(),
                    groups: vec![],
                    activation: work.activation.clone(),
                    call_event: work.call_event.clone(),
                };
                if let Some(old) = &next.previous {
                    let same = old
                        .source
                        .iter()
                        .zip(&next.source)
                        .take_while(|(a, b)| a == b)
                        .count();
                    // Losing a volatile tail does not invalidate earlier groups.
                    next.groups.extend(
                        old.groups
                            .iter()
                            .take_while(|g| g.end <= same && g.visible(work))
                            .cloned(),
                    );
                    // When a local job settles, the verified last tool step
                    // can supersede the explicit live evaluation. Do not infer
                    // this authority from text in a user message or receipt.
                    let include_status = same + 1 == old.source.len()
                        && supersedes
                        && old.pending.status_visible(work);
                    let extends = next.groups.len() == old.groups.len()
                        && (same == old.source.len() || include_status);
                    if extends && same < input.len() {
                        if let Some(receipts) = old.pending.pair(work, same, input) {
                            next.groups.push(Group {
                                start: same,
                                end: receipts.last()?.index + 1,
                                output: old.pending.clone(),
                                include_status,
                                receipts,
                            });
                        } else if include_status {
                            // Waiting or an out-of-band completion can have
                            // no paired receipt. Only the previously *sent*
                            // input is certified. Never replay an unpaired
                            // call, its reasoning or a fabricated result.
                            next.groups.push(Group {
                                start: same,
                                end: same,
                                output: Arc::new(Batch::input_only(
                                    &old.pending.activation, &old.pending.call_event, &old.pending.status,
                                )),
                                include_status: true,
                                receipts: vec![],
                            });
                        }
                    }
                    // Only credit the exact groups present in the last
                    // measured request. Its output and any superseded status
                    // added this turn are new input and still need headroom.
                    let covered = if extends && work.headroom > 0
                        && old.usage.zip(measurement).is_some_and(|(a, m)| a.applied_to(m))
                    {
                        old.groups.len()
                    } else {
                        0
                    };
                    // Keep the longest affordable prefix of complete groups.
                    // Leave the unrendered suffix in its authorized structured
                    // representation, with no partial calls or lost receipts.
                    let mut extra = 0u64;
                    let mut kept = covered;
                    for g in &next.groups[covered..] {
                        let status = if g.include_status {
                            g.output.status.as_ref().map_or(0, |s| s.tokens)
                        } else {
                            0
                        };
                        let Some(total) = extra.checked_add(g.output.tokens)
                            .and_then(|n| n.checked_add(status))
                            .filter(|n| *n <= work.headroom) else { break };
                        extra = total;
                        kept += 1;
                    }
                    next.groups.truncate(kept);
                    tracing::debug!(target: "morphz::responses_work",
                        matched_items = same, prior_items = old.source.len(),
                        retained_steps = next.groups.len(), admitted_states = work.turns.len(),
                        prior_state = old.pending.status.is_some(),
                        state_visible = old.pending.status_visible(work),
                        replaced_state = include_status, current_state = next.status.is_some(),
                        calibrated_steps = covered, continuation_tokens = extra, available = work.headroom,
                        "verified Work continuation");
                    if !next.groups.is_empty() {
                        render(input, &next.groups);
                    }
                }
                Some(next)
            })
            .ok()
            .flatten()
    }

    pub(super) fn complete(
        &self,
        d: Dispatch,
        stream: Events,
        response: &Response,
        usage: Option<WorkUsage>,
    ) {
        let pending = stream.batch(&d, response);
        let bytes = d.groups.iter().map(|g| g.output.bytes).sum::<usize>()
            + d.source.len() * std::mem::size_of::<Key>()
            + pending.as_ref().map_or(0, |p| p.bytes);
        let Ok(mut store) = self.0.lock() else { return };
        // Never let an older completion overwrite a newer branch.
        if let Some(index) = store.iter().position(|c| c.key == d.key) {
            if !d
                .previous
                .as_ref()
                .is_some_and(|p| Arc::ptr_eq(p, &store[index]))
            {
                return;
            }
            store.remove(index);
        } else if d.previous.is_some() {
            return;
        }
        let Some(pending) = pending.filter(|_| bytes <= STORE_BYTES) else {
            return;
        };
        let mut total = bytes + store.iter().map(|c| c.bytes).sum::<usize>();
        while total > STORE_BYTES || store.len() >= OPENAI_TRACKED_CACHE_COHORTS {
            let Some(c) = store.pop_front() else { break };
            total -= c.bytes;
        }
        store.push_back(Arc::new(Chain {
            usage,
            key: d.key,
            source: d.source,
            groups: d.groups,
            pending: Arc::new(pending),
            bytes,
        }));
    }
}

fn render(input: &mut Vec<Value>, groups: &[Group]) {
    let mut sent = Vec::with_capacity(input.len());
    let mut cursor = 0;
    for group in groups {
        sent.extend(input[cursor..group.start].iter_mut().map(Value::take));
        if let Some(status) = group
            .output
            .status
            .as_ref()
            .filter(|_| group.include_status)
        {
            sent.push(status.item.clone());
        }
        sent.extend_from_slice(&group.output.items);
        for receipt in &group.receipts {
            let mut output = text(&input[receipt.index])
                .expect("verified receipt")
                .to_owned();
            if let Some(inline) = &receipt.inline {
                inline.apply(&mut output);
            }
            if let Some(change) = &receipt.change {
                // Always apply to the same certified source as the paired
                // call. A new root inherits the original full observation.
                let item = &mut input[receipt.index - 1];
                let mut body = text(item).expect("verified change").to_owned();
                change.apply(&mut body);
                if item["content"].is_string() {
                    item["content"] = Value::String(body);
                } else {
                    item["content"][0]["text"] = Value::String(body);
                }
            }
            sent.push(json!({"type":"function_call_output","call_id":receipt.id,"output":output}));
            input[receipt.index] = Value::Null;
        }
        sent.extend(
            input[group.start..group.end]
                .iter_mut()
                .filter(|v| !v.is_null())
                .map(Value::take),
        );
        cursor = group.end;
    }
    sent.extend(input[cursor..].iter_mut().map(Value::take));
    *input = sent;
}

// Accept the full terminal snapshot or a complete, contiguous done sequence.
// Never rebuild an interleaved assistant turn from normalized text and calls.
#[derive(Default)]
pub(super) struct Events {
    done: BTreeMap<u64, Value>,
    output: Option<Vec<Value>>,
    tokens: Option<u64>,
    invalid: bool,
}

impl std::fmt::Debug for Events {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Responses output (private)")
    }
}

impl Events {
    pub(super) fn observe(&mut self, kind: &str, event: &Value) {
        match kind {
            "response.output_item.done" => {
                if let (Some(i), Some(item)) = (event["output_index"].as_u64(), event.get("item")) {
                    self.invalid |= self.done.insert(i, item.clone()).is_some();
                } else {
                    self.invalid = true;
                }
            }
            "response.completed" => {
                let response = &event["response"];
                self.invalid |= self.output.is_some() || response["status"] != "completed";
                self.tokens = response["usage"]["output_tokens"].as_u64();
                let done = std::mem::take(&mut self.done);
                self.invalid |= done.keys().copied().ne(0..done.len() as u64);
                let ordered: Vec<_> = done.into_values().collect();
                let output = response["output"]
                    .as_array()
                    .filter(|items| !items.is_empty());
                self.invalid |= !ordered.is_empty() && output.is_some_and(|o| o != &ordered);
                self.output = Some(output.cloned().unwrap_or(ordered));
            }
            "response.failed" | "response.incomplete" | "error" => self.invalid = true,
            _ => (),
        }
    }

    fn batch(self, d: &Dispatch, response: &Response) -> Option<Batch> {
        if self.invalid {
            return None;
        }
        let items = self.output?;
        let mut calls = response.tool_calls.iter();
        let mut ids = std::collections::HashSet::new();
        for item in &items {
            match item["type"].as_str()? {
                "reasoning" => (),
                "message" if item["role"] == "assistant" => (),
                "function_call" => {
                    let call = calls.next()?;
                    if call.id.is_empty()
                        || !ids.insert(&call.id)
                        || item["call_id"] != call.id
                        || item["name"] != call.func_name
                        || item["arguments"] != call.arguments
                    {
                        return None;
                    }
                }
                _ => return None,
            }
        }
        if calls.next().is_some() {
            return None;
        }
        // A completed response can still lose terminal admission to a
        // concurrent Signal. Preserve only the previously authorized input
        // for this same Thread generation. Neither an uncommitted reply nor
        // its opaque reasoning may become part of a later request.
        if response.tool_calls.is_empty() {
            // Ordinary finished threads should release their history as
            // before, without displacing other threads from the bounded store.
            let delegated = d.groups.iter().any(|g| {
                g.output
                    .items
                    .iter()
                    .any(|i| i["type"] == "function_call" && i["name"] == "delegate")
            });
            return delegated.then(|| Batch::input_only(&d.activation, &d.call_event, &d.status));
        }
        let bytes = serde_json::to_vec(&items).ok()?.len();
        Some(Batch {
            activation: d.activation.clone(),
            call_event: d.call_event.clone(),
            items,
            status: d.status.clone(),
            bytes: bytes + d.status.as_ref().map_or(0, |s| s.bytes),
            tokens: self.tokens.unwrap_or(bytes as u64),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::ToolCallRepr;

    fn binding() -> ModelAttemptBinding {
        serde_json::from_value(json!({
            "requested_alias":"model", "route_id":"route", "route_revision":"1",
            "provider_instance_id":"provider","auth_account_id":"one","physical_model":"model",
            "protocol":"openai-responses","provider_adapter":"codex","provider_adapter_version":"1",
            "endpoint":"local","request_session_id":"s"
        }))
        .unwrap()
    }

    fn work(n: usize) -> Work {
        Work {
            thread: [1; 32],
            session: "s".into(),
            activation: format!("work_{n}"),
            call_event: format!("call_work_{n}"),
            turns: HashMap::new(),
            headroom: 5000,
            evaluation: Evaluation::Local,
            results: (1..n)
                .map(|i| {
                    (
                        format!("output_work_{i}_c{i}"),
                        (format!("call_work_{i}"), i as u64),
                    )
                })
                .collect(),
        }
    }

    fn source(n: usize) -> Value {
        let mut items = vec![json!({"role":"user","content":"seed"})];
        for i in 1..n {
            let text = format!(
                r#"(context-delta (operation append-inbox-observation) (inbox-append (observation (ref @e{i}) (tool-call (id c{i}) (name read) (arguments {{}})) (tool-output "body {i}"))))
(tool-step {i})"#
            );
            items.push(json!({"role":"user","content":[{"type":"input_text","text":text}]}));
        }
        json!({"model":"model","tools":["read"],"store":false,"input":items,"prompt_cache_key":"shared"})
    }

    fn completed(i: usize) -> (Events, Response, Vec<Value>) {
        let output = vec![
            json!({"type":"reasoning","encrypted_content":format!("opaque_{i}"),"summary":[]}),
            json!({"type":"message","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"progress"}]}),
            json!({"type":"function_call","call_id":format!("c{i}"),"name":"read","arguments":"{}","id":"item"}),
        ];
        let mut events = Events::default();
        for (idx, item) in output.iter().enumerate().rev() {
            events.observe(
                "response.output_item.done",
                &json!({"output_index":idx,"item":item}),
            );
        }
        events.observe("response.completed",&json!({"response":{"output":output,"status":"completed","usage":{"output_tokens":60}}}));
        let response = Response {
            content: "progress".into(),
            tool_calls: vec![ToolCallRepr {
                id: format!("c{i}"),
                r#type: "function".into(),
                func_name: "read".into(),
                arguments: "{}".into(),
            }],
        };
        (events, response, output)
    }

    fn prepare(store: &Store, work: Work, q: &mut Value) -> Dispatch {
        ACTIVE.sync_scope(work, || store.prepare(&binding(), q, None).unwrap())
    }

    fn step(store: &Store, i: usize) -> Value {
        let mut q = source(i);
        let d = prepare(store, work(i), &mut q);
        let (e, r, _) = completed(i);
        store.complete(d, e, &r, None);
        q
    }

    #[test]
    fn preserves_original_order_phase_prefix_and_only_one_result_per_call() {
        let store = Store::default();
        let mut prev = step(&store, 1);
        for i in 2..=25 {
            let q = step(&store, i);
            let sent = q["input"].as_array().unwrap();
            let before = prev["input"].as_array().unwrap();
            assert!(sent.starts_with(before));
            assert_eq!(sent[before.len()..sent.len() - 1], completed(i - 1).2);
            let receipt = sent.last().unwrap();
            assert_eq!(receipt["call_id"], format!("c{}", i - 1));
            assert_eq!(receipt["type"], "function_call_output");
            let s = receipt["output"].as_str().unwrap();
            assert!(s.contains("(caused-by ") && s.contains("body ") && s.contains("tool-step"));
            assert!(!s.contains("(arguments"));
            prev = q;
        }
    }

    #[test]
    fn native_call_with_progress_keeps_the_source_and_its_references() {
        let store = Store::default();
        step(&store, 1);
        let mut q = source(2);
        let delta = r#"(context-delta (operation append-inbox-observation) (source (attempt work_1) (assistant-text "still working") (tool-call (id c1) (name read) (arguments {})) (ref @e8)) (inbox-append (observation (ref @e1) (result-of source.tool-call) (tool-output "body 1"))))"#;
        q["input"][1]["content"][0]["text"] = json!(delta);
        prepare(&store, work(2), &mut q);
        let items = q["input"].as_array().unwrap();
        assert_eq!(items[1..items.len() - 1], completed(1).2);
        let receipt = items.last().unwrap();
        assert_eq!(receipt["call_id"], "c1");
        assert_eq!(receipt["output"], delta.replace(" (arguments {})", ""));
    }

    #[test]
    fn compact_source_requires_an_unambiguous_matching_native_call() {
        let args = SExpr::Atom(r#"{"content":"hello","path":"a"}"#.to_owned());
        let block = format!("(tool-call (id w1) (name write) (arguments {args}))");
        let raw = format!("(context-delta (source (assistant-text progress) {block}))");
        let call = json!({"call_id":"w1","name":"write","arguments":r#"{ "path":"a", "content":"hello" }"#});
        let compact = |s: &str| inline_call(&crate::sexpr::parse(s).unwrap(), s, &call, false);
        assert_eq!(
            compact(&raw).unwrap().replacement,
            "(tool-call (id w1) (name write))"
        );
        for s in [
            raw.replace("w1", "w2"),
            raw.replace("write", "read"),
            raw.replace("hello", "changed"),
            raw.replace("arguments", "unknown"),
            raw.replace("(id w1)", "(id w1) (more value)"),
            raw.replace(&block, &format!("{block} {block}")),
            format!("(context-delta (source {block}) (inbox-append (observation {block})))"),
            raw.replace(
                &args.to_string(),
                &SExpr::Atom(r#"{"path":"b","path":"a","content":"hello"}"#.to_owned()).to_string(),
            ),
        ] {
            assert!(compact(&s).is_none(), "{s}");
        }
    }

    #[test]
    fn native_write_reference_is_local_to_the_visible_pair_and_exact_bytes() {
        let content = "事实-71\n".repeat(100);
        let sha = format!("{:x}", Sha256::digest(content.as_bytes()));
        let args = json!({"path":"a.txt","mode":"create","content":content}).to_string();
        let diff = crate::tool::single_change_preview("a.txt", 1, "", &content);
        let body =
            format!("File change committed: operation=create path=a.txt sha256={sha}\n{diff}");
        let change = format!("(context-delta (operation append-inbox-observation) (inbox-append (observation (ref @e7) (turn 1) (session s) (kind file_change) (topic chat/file_change) (actor System-CodingTools) (content (representation full) (total-chars {}) (text {})))))",body.chars().count(),SExpr::Atom(body));
        let raw = format!(
            "File write succeeded: operation=create path=a.txt bytes={} sha256={sha}\n{diff}",
            content.len()
        );
        let receipt = format!(
            r#"(context-delta (operation append-inbox-observation) (inbox-append (observation (ref @e8) (turn 1) (session s) (actor System-Executor) (tool-call (id c1) (name write) (arguments {})) (tool-status success) (tool-output (original-chars {}) (text "Write succeeded: operation=create bytes={} [path, sha256 and diff identical to @e7]")))))"#,
            SExpr::Atom(args.clone()),
            raw.chars().count(),
            content.len()
        );
        let store = Store::default();
        let mut q = source(1);
        let first = prepare(&store, work(1), &mut q);
        let (_, mut response, mut batch) = completed(1);
        batch[2]["name"] = json!("write");
        batch[2]["arguments"] = json!(args);
        response.tool_calls[0].func_name = "write".into();
        response.tool_calls[0].arguments = args;
        let mut events = Events::default();
        events.observe(
            "response.completed",
            &json!({"response":{"output":batch,"status":"completed","usage":{"output_tokens":60}}}),
        );
        store.complete(first, events, &response, None);
        let admitted = || {
            let mut w = work(2);
            w.results.get_mut("output_work_1_c1").unwrap().1 = 8;
            w
        };
        q["input"].as_array_mut().unwrap().extend([
            json!({"role":"user","content":change}),
            json!({"role":"user","content":receipt}),
        ]);
        let canonical = q.clone();
        prepare(&store, admitted(), &mut q);
        let out = q["input"].as_array().unwrap();
        assert_eq!(out[1..4], batch);
        let sent = text(out.last().unwrap()).unwrap();
        assert!(
            sent.contains("committed hunk matches native write c1 content") && sent.contains(&sha)
        );
        assert!(!sent.contains("事实-71"));
        // Application sessions use longer identities than the short CLI
        // fixture. The first occurrence may be this change or an earlier
        // observation in the same stream. Never follow a different alias.
        for (owner, reply, compact) in [
            ("long-session", "(same-as @e7)", true),
            ("(same-as @e2)", "(same-as @e2)", true),
            ("(same-as @e2)", "(same-as @e3)", false),
            ("(same-as @e7)", "(same-as @e7)", false),
            ("(same-as @e8)", "(same-as @e8)", false),
            ("long-session", "(same-as @e6)", false),
            ("long-session", "(same-as @e07)", false),
            ("(same-as @e2)", "long-session", false),
        ] {
            let mut next = canonical.clone();
            next["input"][1]["content"] =
                json!(change.replace("(session s)", &format!("(session {owner})")));
            next["input"][2]["content"] =
                json!(receipt.replace("(session s)", &format!("(session {reply})")));
            prepare(&store, admitted(), &mut next);
            let item = text(next["input"].as_array().unwrap().last().unwrap()).unwrap();
            assert_eq!(
                item.contains("committed hunk matches native"),
                compact,
                "{owner} to {reply}"
            );
            assert_eq!(item.contains("事实-71"), !compact);
        }
        let mut incomplete = canonical.clone();
        incomplete["input"][2]["content"] =
            json!(receipt.replace(&format!("(original-chars {}) ", raw.chars().count()), ""));
        prepare(&store, admitted(), &mut incomplete);
        assert_eq!(
            text(incomplete["input"].as_array().unwrap().last().unwrap()),
            Some(change.as_str())
        );
        let mut restart = canonical.clone();
        prepare(&Store::default(), admitted(), &mut restart);
        assert_eq!(restart, canonical);
        for other in [
            change.replacen("事实-71", "事实-72", 1),
            change.replace(&sha, &"0".repeat(64)),
            change.replace("(session s)", "(session x)"),
            change.replace("(turn 1)", "(turn 0)"),
            change.replace("@e7", "@e6"),
            change.replace("operation=create", "operation=overwrite"),
        ] {
            let mut next = canonical.clone();
            next["input"][1]["content"] = json!(other);
            prepare(&store, admitted(), &mut next);
            assert_eq!(
                text(next["input"].as_array().unwrap().last().unwrap()).unwrap(),
                other
            );
        }
        let mut admitted = admitted();
        admitted.results.clear();
        let mut no_result = canonical.clone();
        prepare(&store, admitted, &mut no_result);
        assert_eq!(no_result, canonical);
    }

    #[test]
    fn keeps_only_certified_groups_after_tail_change_or_retirement() {
        let store = Store::default();
        step(&store, 1);
        let mut original = source(2);
        original["input"]
            .as_array_mut()
            .unwrap()
            .push(json!({"role":"user","content":"status"}));
        let d = prepare(&store, work(2), &mut original);
        let (e, r, _) = completed(2);
        store.complete(d, e, &r, None);
        let mut changed = source(3);
        let d = prepare(&store, work(3), &mut changed);
        assert_eq!(d.groups.len(), 1);
        assert!(changed.to_string().contains("opaque_1"));
        assert!(!changed.to_string().contains("opaque_2"));
        let mut retired = source(3);
        retired["input"][0]["content"] = json!("new seed");
        assert!(prepare(&store, work(3), &mut retired).groups.is_empty());
        assert!(!retired.to_string().contains("opaque_"));
        let mut missing = work(3);
        missing.results.remove("output_work_1_c1");
        assert!(prepare(&store, missing, &mut source(3)).groups.is_empty());
    }

    #[test]
    fn calibrated_work_charges_only_the_new_group_and_requires_matching_usage() {
        let store = Store::default();
        step(&store, 1);
        let mut prior = source(2);
        let d = prepare(&store, work(2), &mut prior);
        assert_eq!(d.groups.len(), 1);
        let (e, r, _) = completed(2);
        let usage = WorkUsage {
            key: 7,
            shape: 8,
            anchor: super::super::errors_and_cache::PromptUsageAnchor {
                actual_prompt_tokens: 182156,
                base_estimate_tokens: 144958,
            },
        };
        store.complete(d, e, &r, Some(usage));
        let measure = PromptTokenCount {
            tokens: 183229,
            base_estimate_tokens: 146031,
            calibration_key: Some(7),
            calibration_shape: Some(8),
            model: "model".into(),
            source: "test".into(),
            accuracy: PromptTokenAccuracy::UsageCalibratedEstimate,
        };
        let trial = |budget, m: &PromptTokenCount, revoke| {
            let mut w = work(3);
            w.headroom = budget;
            if revoke {
                w.results.remove("output_work_1_c1");
            }
            let mut q = source(3);
            let d = ACTIVE.sync_scope(w, || store.prepare(&binding(), &mut q, Some(m)).unwrap());
            if !d.groups.is_empty() {
                assert!(q["input"]
                    .as_array()
                    .unwrap()
                    .starts_with(prior["input"].as_array().unwrap()));
            }
            d.groups.len()
        };
        assert_eq!(trial(60, &measure, false), 2);
        assert_eq!(trial(59, &measure, false), 1);
        assert_eq!(trial(0, &measure, false), 0);
        assert_eq!(trial(60, &measure, true), 0);
        for mismatch in [
            PromptTokenCount {
                calibration_key: Some(9),
                ..measure.clone()
            },
            PromptTokenCount {
                calibration_shape: Some(10),
                ..measure.clone()
            },
            PromptTokenCount {
                tokens: 183230,
                ..measure.clone()
            },
            PromptTokenCount {
                accuracy: PromptTokenAccuracy::HeuristicEstimate,
                ..measure.clone()
            },
            PromptTokenCount {
                accuracy: PromptTokenAccuracy::Exact,
                ..measure.clone()
            },
        ] {
            assert_eq!(trial(60, &mismatch, false), 1);
            assert_eq!(trial(59, &mismatch, false), 0);
        }
    }

    #[test]
    fn budget_keeps_whole_prefix_and_canonical_receipts_for_unaffordable_suffix() {
        let store = Store::default();
        step(&store, 1);
        let prior = step(&store, 2);
        step(&store, 3);
        let mut q = source(4);
        let canonical = q.clone();
        let mut w = work(4);
        w.headroom = 119;
        let d = prepare(&store, w, &mut q);
        assert_eq!(d.groups.len(), 1);
        let sent = q["input"].as_array().unwrap();
        let prefix = prior["input"].as_array().unwrap();
        assert!(sent.starts_with(prefix));
        assert_eq!(
            &sent[prefix.len()..],
            &canonical["input"].as_array().unwrap()[2..]
        );
        assert!(!q.to_string().contains("opaque_2"));
        assert!(!q.to_string().contains("opaque_3"));
        let (e, r, _) = completed(4);
        store.complete(d, e, &r, None);
        let after = step(&store, 5);
        assert!(after["input"].as_array().unwrap().starts_with(sent));
        assert!(after.to_string().contains("opaque_4"));
    }

    #[test]
    fn no_cross_thread_route_account_session_tool_or_budget_reuse() {
        let store = Store::default();
        step(&store, 1);
        let mut other = work(2);
        other.thread = [2; 32];
        assert!(prepare(&store, other, &mut source(2)).groups.is_empty());
        let mut small = work(2);
        small.headroom = 59;
        assert!(prepare(&store, small, &mut source(2)).groups.is_empty());
        let mut route = binding();
        route.auth_account_id = "two".into();
        ACTIVE.sync_scope(work(2), || {
            assert!(store
                .prepare(&route, &mut source(2), None)
                .unwrap()
                .groups
                .is_empty());
            route.request_session_id = Some("other".into());
            assert!(store.prepare(&route, &mut source(2), None).is_none());
            let mut q = source(2);
            q["tools"] = json!(["exec"]);
            assert!(store
                .prepare(&binding(), &mut q, None)
                .unwrap()
                .groups
                .is_empty());
            q["previous_response_id"] = json!("prev");
            assert!(store.prepare(&binding(), &mut q, None).is_none());
        });
        assert!(store.prepare(&binding(), &mut source(2), None).is_none());
        assert!(prepare(&Store::default(), work(2), &mut source(2))
            .groups
            .is_empty());
    }

    #[test]
    fn does_not_infer_authority_from_text_or_partial_batches() {
        let store = Store::default();
        let d = prepare(&store, work(1), &mut source(1));
        let (mut e, mut r, _) = completed(1);
        let mut second = r.tool_calls[0].clone();
        second.id = "other".into();
        r.tool_calls.push(second);
        e.output.as_mut().unwrap().push(json!({"type":"function_call","id":"item2","call_id":"other","name":"read","arguments":"{}"}));
        store.complete(d, e, &r, None);
        assert!(prepare(&store, work(2), &mut source(2)).groups.is_empty());
        let mut both = work(2);
        both.results
            .insert("output_work_1_other".into(), ("call_work_1".into(), 2));
        let mut q = source(3);
        q["input"][2]["content"][0]["text"] = json!(
            r#"(context-delta (operation append-inbox-observation) (inbox-append (observation (ref @e7) (text "(ref @e2)"))))"#
        );
        assert!(prepare(&store, both, &mut q).groups.is_empty());
        let mut q = source(3);
        q["input"][2]["content"][0]["text"]=json!("(context-delta (operation append-inbox-observation) (inbox-append (observation (ref @e2) (read-ok data))))");
        let mut both = work(2);
        both.results
            .insert("output_work_1_other".into(), ("call_work_1".into(), 2));
        assert_eq!(prepare(&store, both, &mut q).groups[0].receipts.len(), 2);
        assert_eq!(q["input"][6]["call_id"], "other");
    }

    #[test]
    fn incomplete_modified_or_stale_responses_cannot_be_replayed() {
        let store = Store::default();
        let d = prepare(&store, work(1), &mut source(1));
        let (mut e, r, out) = completed(1);
        e.observe("response.incomplete", &json!({}));
        assert!(e.batch(&d, &r).is_none());
        let mut partial = Events::default();
        partial.observe(
            "response.output_item.done",
            &json!({"output_index":2,"item":out[2]}),
        );
        partial.observe(
            "response.completed",
            &json!({"response":{"status":"completed"}}),
        );
        assert!(partial.batch(&d, &r).is_none());
        let (e, mut r, _) = completed(1);
        r.tool_calls[0].arguments = "modified".into();
        assert!(e.batch(&d, &r).is_none());
        step(&store, 1);
        let (e, r, _) = completed(2);
        store.complete(d, e, &r, None);
        assert_eq!(prepare(&store, work(2), &mut source(2)).groups.len(), 1);
    }
    fn with_status(i: usize) -> (Work, Value) {
        let mut w = work(i);
        for j in 1..=i {
            w.turns.insert(format!("work_{j}"), [j as u8; 32]);
        }
        let mut q = source(i);
        let text=format!("\n(context-delta (operation set-active-evaluation) (kernel (patch-current-activation (id work_{i})) (wake (cause tool-output))))");
        q["input"]
            .as_array_mut()
            .unwrap()
            .push(json!({"role":"user","content":[{"type":"input_text","text":text}]}));
        (w, q)
    }

    #[test]
    fn waiting_preserves_only_the_certified_input_without_a_fictitious_tool_result() {
        let store = Store::default();
        step(&store, 1);
        let (w, mut prior) = with_status(2);
        let d = prepare(&store, w, &mut prior);
        let (mut e, mut r, _) = completed(2);
        let call = &mut r.tool_calls[0];
        call.func_name = "no_reply".into();
        call.arguments = r#"{"mode":"wait"}"#.into();
        let item = &mut e.output.as_mut().unwrap()[2];
        item["name"] = json!(call.func_name);
        item["arguments"] = json!(call.arguments);
        store.complete(d, e, &r, None);

        let wake = || {
            let (mut w, mut q) = with_status(3);
            w.results.remove("output_work_2_c2");
            q["input"][2] = json!({"role":"user","content":"job settled"});
            (w, q)
        };
        let (mut w, mut q) = wake();
        w.turns.remove("work_2");
        assert_eq!(prepare(&store, w, &mut q).groups.len(), 1);
        let (mut w, mut q) = wake();
        w.headroom = 60; // Only enough for the first tool group.
        assert_eq!(prepare(&store, w, &mut q).groups.len(), 1);
        let (w, mut q) = wake();
        let d = prepare(&store, w, &mut q);
        let prefix = prior["input"].as_array().unwrap();
        let sent = q["input"].as_array().unwrap();
        assert!(sent.starts_with(prefix));
        assert_eq!(sent.len(), prefix.len() + 2);
        assert_eq!(sent[prefix.len()]["content"], "job settled");
        assert!(!q.to_string().contains("opaque_2"));
        let (e, r, _) = completed(3);
        store.complete(d, e, &r, None);
        let (mut w, mut later) = with_status(4);
        later["input"][2] = json!({"role":"user","content":"job settled"});
        w.turns.remove("work_2");
        assert_eq!(prepare(&store, w, &mut later).groups.len(), 1);
        assert!(!later.to_string().contains("opaque_3"));
    }

    #[test]
    fn a_transient_peer_does_not_invalidate_local_history_or_enter_the_next_request() {
        let store = Store::default();
        step(&store, 1);
        let (w, mut prior) = with_status(2);
        let d = prepare(&store, w, &mut prior);
        let (e, r, _) = completed(2);
        store.complete(d, e, &r, None);
        let (mut w, mut peer) = with_status(3);
        w.evaluation = Evaluation::Transient;
        let d = prepare(&store, w, &mut peer);
        assert!(peer["input"]
            .as_array()
            .unwrap()
            .starts_with(prior["input"].as_array().unwrap()));
        assert!(d.status.is_none());
        let (e, r, _) = completed(3);
        store.complete(d, e, &r, None);
        let (w, mut after) = with_status(4);
        let d = prepare(&store, w, &mut after);
        assert_eq!(d.groups.len(), 2);
        assert!(after.to_string().contains("opaque_2"));
        assert!(!after.to_string().contains("work_3"));
        assert!(!after.to_string().contains("opaque_3"));
    }

    #[test]
    fn a_peer_preview_requires_the_same_authorized_projection_on_every_step() {
        let mut peer = crate::orchestrator::context::ConcurrentActivationView {
            activation_id: "peer".into(),
            root_turn_id: "peer-root".into(),
            session_id: "s".into(),
            thread_kind: "execution".into(),
            thread_id: "other-thread".into(),
            status: "running".into(),
            root_preview: "VISIBLE-ONLY-WHILE-RUNNING".into(),
            pending_tools: vec![],
        };
        assert!(!peer.is_scheduler_metadata_only());
        let mut scheduling = peer.clone();
        scheduling.root_preview = "[event unavailable]".into();
        assert!(scheduling.is_scheduler_metadata_only());
        scheduling.pending_tools.push("read".into());
        assert!(!scheduling.is_scheduler_metadata_only());
        let scope = Evaluation::with_peers("s", std::slice::from_ref(&peer));
        assert!(matches!(scope, Evaluation::Scoped(_)));
        assert!(
            Evaluation::with_peers("other", std::slice::from_ref(&peer)) == Evaluation::Transient
        );
        let store = Store::default();
        step(&store, 1);
        let (mut w, mut prior) = with_status(2);
        w.evaluation = scope;
        let text = &mut prior["input"][2]["content"][0]["text"];
        *text = json!(text.as_str().unwrap().replace(
            "(wake ",
            "(concurrent-activations (activation (root-input VISIBLE-ONLY-WHILE-RUNNING))) (wake "
        ));
        let d = prepare(&store, w, &mut prior);
        let (e, r, _) = completed(2);
        store.complete(d, e, &r, None);
        let (mut w, mut q) = with_status(3);
        w.evaluation = scope;
        let d = prepare(&store, w, &mut q);
        assert!(q["input"]
            .as_array()
            .unwrap()
            .starts_with(prior["input"].as_array().unwrap()));
        let (e, r, _) = completed(3);
        store.complete(d, e, &r, None);
        peer.root_preview = "redacted".into();
        for evaluation in [
            Evaluation::Local,
            Evaluation::Transient,
            Evaluation::with_peers("s", &[peer]),
        ] {
            let (mut w, mut after) = with_status(4);
            w.evaluation = evaluation;
            assert_eq!(prepare(&store, w, &mut after).groups.len(), 1);
            assert!(!after.to_string().contains("VISIBLE-ONLY-WHILE-RUNNING"));
            assert!(!after.to_string().contains("opaque_2"));
        }
    }

    #[test]
    fn verified_step_after_job_completion_preserves_only_admitted_evaluations() {
        let store = Store::default();
        step(&store, 1);
        let (w, mut prior) = with_status(2);
        let d = prepare(&store, w, &mut prior);
        let (e, r, _) = completed(2);
        store.complete(d, e, &r, None);

        // source(3) ends in the literal text of a tool-step. This alone
        // cannot authorize an evaluation, even with a matching old proof.
        let (w, _) = with_status(3);
        let mut q = source(3);
        assert_eq!(prepare(&store, w, &mut q).groups.len(), 1);
        for missing in ["work_2", "work_3"] {
            let (mut w, _) = with_status(3);
            w.evaluation = Evaluation::FinalStep;
            w.turns.remove(missing);
            let mut q = source(3);
            assert_eq!(prepare(&store, w, &mut q).groups.len(), 1);
            assert!(!q.to_string().contains("opaque_2"));
        }
        let (mut w, _) = with_status(3);
        w.evaluation = Evaluation::FinalStep;
        let mut current = source(3);
        let d = prepare(&store, w, &mut current);
        assert_eq!(d.groups.len(), 2);
        assert!(current["input"]
            .as_array()
            .unwrap()
            .starts_with(prior["input"].as_array().unwrap()));
        assert_eq!(
            current["input"].as_array().unwrap().last().unwrap()["call_id"],
            "c2"
        );
        let (e, r, _) = completed(3);
        store.complete(d, e, &r, None);
        let (mut revoked, _) = with_status(4);
        revoked.evaluation = Evaluation::FinalStep;
        revoked.results.remove("output_work_2_c2");
        let mut after = source(4);
        assert_eq!(prepare(&store, revoked, &mut after).groups.len(), 1);
        assert!(!after.to_string().contains("opaque_2"));
        assert!(!after.to_string().contains("opaque_3"));
    }

    #[test]
    fn superseded_evaluation_must_still_belong_to_the_admitted_history() {
        let store = Store::default();
        step(&store, 1);
        let (w, mut prior) = with_status(2);
        let d = prepare(&store, w, &mut prior);
        let (e, r, _) = completed(2);
        store.complete(d, e, &r, None);
        let (mut w, mut changed) = with_status(3);
        w.turns.remove("work_2");
        let d = prepare(&store, w, &mut changed);
        assert_eq!(d.groups.len(), 1);
        assert!(!changed.to_string().contains("opaque_2"));
        let (w, mut next) = with_status(3);
        let d = prepare(&store, w, &mut next);
        assert_eq!(d.groups.len(), 2);
        assert!(next["input"]
            .as_array()
            .unwrap()
            .starts_with(prior["input"].as_array().unwrap()));
        let (e, r, _) = completed(3);
        store.complete(d, e, &r, None);
        let (mut w, mut changed) = with_status(4);
        w.turns.insert("work_2".into(), [0; 32]);
        let d = prepare(&store, w, &mut changed);
        assert_eq!(d.groups.len(), 1);
        assert!(!changed.to_string().contains("opaque_2"));
        assert!(!changed.to_string().contains("opaque_3"));
    }
}
