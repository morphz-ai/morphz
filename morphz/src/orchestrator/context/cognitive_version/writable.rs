//! Durable writable forks. Packing is a storage codec, not a model format.
//! A short, immutable page manifest is bound to a native context and version;
//! no page identifier is accepted from a tool or followed into a live parent.
use super::*;
use crate::context_db_runtime as ast;
use crate::context_store::{
    ContextFrameGraphRecord, ContextMutationPlan, ContextStateCommitment, ContextStateHead,
    ContextStateRecord,
};
use rewind::digest;

pub(crate) fn is_branch(context: &str) -> bool {
    context
        .strip_prefix("delegate-context-cow_")
        .is_some_and(|n| n.len() == 64 && n.bytes().all(|c| c.is_ascii_hexdigit()))
}

const PAGE: usize = 96 * 1024;
const MAX_PAGE: usize = 768 * 1024;
const MAX_PARTS: usize = 256;
const MAX_CONTENT: usize = 16 * 1024 * 1024;

// Keep frame bodies separate from provenance, which can carry local aliases.
// Stable buckets group by hash prefix rather than branch-local order.
// Checkpoints share unchanged bodies with the current Mind.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Manifest {
    pub(super) scope: String,
    pub(super) pages: Vec<String>,
    pub(super) bytes: usize,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Root {
    pub(super) data: Manifest,
    pub(super) seal: String,
}
#[derive(Default)]
pub(super) struct Pack {
    pub(super) blocks: BTreeMap<String, String>,
}
fn key(scope: &str, body: &str) -> String {
    let mut h = Sha256::new();
    h.update(b"morphz/writable/page/1\0");
    h.update(scope.as_bytes());
    h.update([0]);
    h.update(body.as_bytes());
    format!("!cow:{:x}", h.finalize())
}
impl Root {
    pub(super) fn bind(context: &str, slot: &str, data: Manifest) -> ResultOf<Self> {
        Ok(Self {
            seal: digest(&("writable/root/1", context, slot, &data))?,
            data,
        })
    }
    pub(super) fn verify(&self, context: &str, slot: &str) -> ResultOf<()> {
        if !is_branch(context)
            || self.data.pages.is_empty()
            || self.data.pages.len() > MAX_PARTS
            || self.data.bytes > MAX_CONTENT
            || self.data.scope.len() != 64
            || self
                .data
                .pages
                .iter()
                .any(|k| k.len() != 69 || !k.starts_with("!cow:"))
            || self.seal != digest(&("writable/root/1", context, slot, &self.data))?
        {
            return Err("invalid writable fork root".into());
        }
        Ok(())
    }
}

impl Pack {
    fn push(&mut self, m: &mut Manifest, body: String) -> ResultOf<()> {
        if body.is_empty()
            || body.len() > MAX_PAGE
            || m.pages.len() >= MAX_PARTS
            || body.len() > MAX_CONTENT - m.bytes
        {
            return Err("writable fork page budget exceeded".into());
        }
        let id = key(&m.scope, &body);
        m.bytes += body.len();
        m.pages.push(id.clone());
        self.blocks.entry(id).or_insert(body);
        Ok(())
    }
    pub(super) fn pack(&mut self, scope: &str, state: &MindState) -> ResultOf<Manifest> {
        let mut m = Manifest {
            scope: scope.into(),
            pages: vec![],
            bytes: 0,
        };
        let mut header = state.clone();
        let mut bodies = BTreeMap::new();
        // References here are strictly internal to this encoding. In particular
        // a user-supplied body resembling a digest is still data, not a pointer.
        let mut remaining = MAX_CONTENT;
        for f in frames_mut(&mut header) {
            remaining = remaining
                .checked_sub(f.body.len())
                .ok_or("expanded fork budget")?;
            let id = key(scope, &f.body);
            bodies
                .entry(id.clone())
                .or_insert_with(|| std::mem::take(&mut f.body));
            f.body = id;
        }
        let meta = serde_json::to_string(&header)?;
        // Header pages and content pages are independent. Inserting or removing
        // an item doesn't move all subsequent body boundaries. Bucket by hash
        // prefix, then split only oversized buckets.
        split_metadata(self, &mut m, &meta)?;
        self.push(&mut m, "null".into())?;
        // Never let an update to a small Mind repack the entire body set.
        // Keep a stable six-bit prefix even below a page, and refine only
        // oversized groups. Skip the "!cow:" key namespace.
        let bodies = bodies.into_iter().collect::<Vec<_>>();
        let prefix = |id: &str| u8::from_str_radix(&id[5..7], 16).unwrap() >> 2;
        for chunk in bodies.chunk_by(|a, b| prefix(&a.0) == prefix(&b.0)) {
            self.bucket(&mut m, chunk, 6)?;
        }
        Ok(m)
    }
    fn bucket(
        &mut self,
        m: &mut Manifest,
        bodies: &[(String, String)],
        pos: usize,
    ) -> ResultOf<()> {
        if bodies.is_empty() {
            return Ok(());
        }
        let size = bodies.iter().map(|(_, s)| s.len() + 80).sum::<usize>();
        if size <= PAGE || bodies.len() == 1 {
            return self.push(m, serde_json::to_string(bodies)?);
        }
        if pos >= 69 {
            return Err("duplicate writable fork digest".into());
        }
        for chunk in bodies.chunk_by(|a, b| a.0.as_bytes()[pos] == b.0.as_bytes()[pos]) {
            self.bucket(m, chunk, pos + 1)?;
        }
        Ok(())
    }
}
fn split_metadata(pack: &mut Pack, m: &mut Manifest, mut s: &str) -> ResultOf<()> {
    while !s.is_empty() {
        let (a, b) = s.split_at(s.floor_char_boundary(PAGE.min(s.len())));
        pack.push(m, a.to_owned())?;
        s = b;
    }
    Ok(())
}
fn frames_mut(state: &mut MindState) -> impl Iterator<Item = &mut ContextFrame> {
    state.frames.iter_mut().chain(
        state
            .checkpoints
            .iter_mut()
            .flat_map(|c| c.frames.iter_mut()),
    )
}

impl Manifest {
    pub(super) fn unpack(&self, blocks: &BTreeMap<String, String>) -> ResultOf<MindState> {
        let mut metadata = String::new();
        let mut payloads = BTreeMap::new();
        let mut bytes = 0;
        let mut header = true;
        for k in &self.pages {
            let body = blocks.get(k).ok_or("missing writable fork page")?;
            bytes += body.len();
            if bytes > self.bytes || body.len() > MAX_PAGE || key(&self.scope, body) != *k {
                return Err("corrupt writable fork page".into());
            }
            if header {
                if body == "null" {
                    header = false;
                } else {
                    metadata.push_str(body);
                }
            } else {
                for (hash, text) in serde_json::from_str::<Vec<(String, String)>>(body)? {
                    if key(&self.scope, &text) != hash || payloads.insert(hash, text).is_some() {
                        return Err("invalid fork content".into());
                    }
                }
            }
        }
        if header || bytes != self.bytes {
            return Err("invalid writable fork size".into());
        }
        let mut state: MindState = serde_json::from_str(&metadata)?;
        let mut remaining = MAX_CONTENT;
        let mut used = HashSet::new();
        for f in frames_mut(&mut state) {
            let body = payloads.get(&f.body).ok_or("missing fork content")?;
            remaining = remaining
                .checked_sub(body.len())
                .ok_or("expanded fork budget")?;
            used.insert(f.body.clone());
            f.body.clone_from(body);
        }
        if used.len() != payloads.len() {
            return Err("unreachable fork content".into());
        }
        Ok(state)
    }
}

impl Pack {
    pub(super) fn share_observations(
        &mut self,
        scope: &str,
        ctx: &str,
        events: &mut [Event],
    ) -> ResultOf<()> {
        let mut remaining = MAX_CONTENT;
        for e in events {
            let text = e.payload.remove("text").ok_or("missing fork observation")?;
            let mut m = Manifest {
                scope: scope.into(),
                pages: vec![],
                bytes: 0,
            };
            self.push(&mut m, serde_json::to_string(&text)?)?;
            remaining = remaining
                .checked_sub(m.bytes)
                .ok_or("fork observation budget")?;
            let root = Root::bind(ctx, &e.id, m)?;
            e.payload.insert("material_ref".into(), json!(root));
        }
        Ok(())
    }
}
pub(super) fn resolve_text(root: &Root, blocks: &BTreeMap<String, String>) -> ResultOf<String> {
    let m = &root.data;
    if m.pages.len() != 1 {
        return Err("invalid observation page".into());
    }
    let page = blocks.get(&m.pages[0]).ok_or("missing fork observation")?;
    if key(&m.scope, page) != m.pages[0] || page.len() != m.bytes {
        return Err("corrupt fork observation".into());
    }
    Ok(serde_json::from_str(page)?)
}

impl Pack {
    pub(super) fn value(&mut self, scope: &str, v: &impl Serialize) -> ResultOf<Manifest> {
        let mut m = Manifest {
            scope: scope.to_owned(),
            pages: vec![],
            bytes: 0,
        };
        let mut data = serde_json::to_string(v)?;
        // A separate domain prevents lexical values from aliasing Mind pages.
        data.insert_str(0, "index:");
        split_metadata(self, &mut m, &data)?;
        Ok(m)
    }
}
impl Manifest {
    pub(super) fn value<T: serde::de::DeserializeOwned>(
        &self,
        blocks: &BTreeMap<String, String>,
    ) -> ResultOf<T> {
        let mut serialized = String::new();
        for k in &self.pages {
            let body = blocks.get(k).ok_or("missing lexical page")?;
            if key(&self.scope, body) != *k || serialized.len() + body.len() > self.bytes {
                return Err("invalid lexical page".into());
            }
            serialized.push_str(body)
        }
        if serialized.len() != self.bytes || self.bytes > MAX_CONTENT {
            return Err("invalid lexical size".into());
        }
        Ok(serde_json::from_str(
            serialized
                .strip_prefix("index:")
                .ok_or("invalid lexical content")?,
        )?)
    }
}

pub(super) fn verify_transition(
    current: &ContextStateRecord,
    plan: &ContextMutationPlan,
    next: &MindState,
    commit: &ContextStateCommitment,
    head: &ContextStateHead,
) -> ResultOf<()> {
    plan.validate_shape()?;
    if plan.expected_revision != current.revision
        || plan.expected_state_hash != current.state_hash
        || commit != &crate::context_store::context_state_commitment(next)?
        || commit.revision() != plan.next_revision
        || commit.state_hash() != plan.next_state_hash
    {
        return Err("invalid writable mutation fence".into());
    }
    if let [crate::context_store::ContextStateMutation::ReplaceMind { state }] =
        plan.mutations.as_slice()
    {
        if state != next {
            return Err("invalid writable replacement".into());
        }
        return Ok(());
    }
    // Use the native AST compiler and all its ordering, shape and root
    // checks. The materialization is in RAM only, never a second disk tree.
    let ctx = &plan.context_id;
    let basis = ast::materialize_context_state_snapshot(
        ctx,
        &current.state,
        &crate::context_store::context_state_commitment(&current.state)?,
        current.head_event_id.as_deref(),
        current.updated_at,
    )?;
    let mut nodes = basis
        .nodes
        .into_iter()
        .map(|n| (n.node_id.clone(), n))
        .collect::<HashMap<_, _>>();
    let meta_node = nodes
        .remove(ast::META_NODE_ID)
        .ok_or("missing branch metadata")?;
    let basis = ast::RuntimeMutationBasis {
        context_revision: basis.revision,
        meta_node,
        nodes,
        hash_only_node_ids: Default::default(),
    };
    let meta = ast::ProjectionMeta {
        revision: head.revision,
        state_hash: head.state_hash.clone(),
        head_event_id: head.head_event_id.clone(),
        updated_at: head.updated_at,
    };
    let ops = ast::compile_runtime_operations(plan, &meta, &basis.meta_node, &basis.nodes)?;
    let patch = ast::apply_runtime_operations_to_basis(ctx, &basis, &ops)?;
    if patch.state_hash != head.state_hash
        || patch.root_hash != ast::expected_runtime_root_hash_from_commitment(commit, meta)?
    {
        return Err("writable mutation disagrees with native AST".into());
    }
    Ok(())
}
pub(crate) fn graph(r: ContextStateRecord) -> ContextFrameGraphRecord {
    let s = r.state;
    let retired_frame_ids = s
        .frames
        .iter()
        .filter(|f| s.retired.contains(&f.id))
        .map(|f| f.id.clone())
        .collect();
    ContextFrameGraphRecord {
        context_id: r.context_id,
        revision: r.revision,
        state_hash: r.state_hash,
        frames: s.frames,
        relations: s.relations,
        retiring: s.retiring,
        retired_frame_ids,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cognitive_fork_writable_scope_and_copy_cost() -> ResultOf<()> {
        let source = MindState {
            frames: (0..160)
                .map(|i| ContextFrame {
                    id: format!("f{i}"),
                    body: format!("(note {i} {})", "w".repeat(6000)),
                    revision: 1,
                    created_version: 0,
                    updated_version: 0,
                    sources: vec!["alias".into()],
                    provenance: Default::default(),
                })
                .collect(),
            ..Default::default()
        };
        let scope = "1".repeat(64);
        let context = format!("delegate-context-cow_{scope}");
        let mut pack = Pack::default();
        let m = pack.pack(&scope, &source)?;
        let root = Root::bind(&context, "snapshot:0", m.clone())?;
        root.verify(&context, "snapshot:0")?;
        assert!(root.verify(&context, "snapshot:1").is_err());
        assert!(root
            .verify(&context.replace('1', "2"), "snapshot:0")
            .is_err());
        assert_eq!(m.unpack(&pack.blocks)?, source);
        let before = pack.blocks.len();
        let mut child = source.clone();
        child.frames[0].sources = vec!["another".into()];
        let remapped = pack.pack(&scope, &child)?;
        assert_eq!(before + 1, pack.blocks.len());
        child.frames[0].body = "(replace first)".into();
        child.frames[0].revision += 1;
        let changed = pack.pack(&scope, &child)?;
        assert_eq!(changed.unpack(&pack.blocks)?, child);
        let extra: usize = changed
            .pages
            .iter()
            .filter(|k| !m.pages.contains(k))
            .map(|k| pack.blocks[k].len())
            .sum();
        assert!(extra < source.frames.len() * 6000 / 3, "{extra}");
        assert_eq!(m.unpack(&pack.blocks)?, source);
        let mut small = source.clone();
        small.frames.truncate(10);
        let base = pack.pack(&scope, &small)?;
        small.frames[0].body = "(fact changed)".to_owned();
        let derived = pack.pack(&scope, &small)?;
        assert!(
            derived
                .pages
                .iter()
                .filter(|id| base.pages.contains(id))
                .count()
                >= 5
        );
        assert_eq!(derived.unpack(&pack.blocks)?, small);
        let k = &remapped.pages[0];
        pack.blocks.get_mut(k).unwrap().push(' ');
        assert!(remapped.unpack(&pack.blocks).is_err());
        pack.blocks.remove(k);
        assert!(remapped.unpack(&pack.blocks).is_err());
        Ok(())
    }
}
