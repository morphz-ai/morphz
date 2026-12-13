use super::*;

pub(in crate::orchestrator::context) fn project_mind_seed(source: &MindState) -> MindState {
    let frame_ids = source
        .frames
        .iter()
        .map(|frame| frame.id.clone())
        .collect::<HashSet<_>>();
    let frames = source
        .frames
        .iter()
        .cloned()
        .map(|mut frame| {
            frame
                .sources
                .retain(|source_id| frame_ids.contains(source_id));
            frame.created_version = 0;
            frame.updated_version = 0;
            frame
        })
        .collect::<Vec<_>>();
    let relations = source
        .relations
        .iter()
        .filter(|relation| {
            frame_ids.contains(&relation.subject) && frame_ids.contains(&relation.object)
        })
        .cloned()
        .map(|mut relation| {
            relation.created_version = 0;
            relation
        })
        .collect::<Vec<_>>();
    MindState {
        version: 0,
        frames,
        relations,
        // Observation retirement is materialized by SessionProjectionStore:
        // retired observations are absent from a delegation seed, while each
        // imported active observation receives a new target Event ID. Copying
        // source observation IDs here would create dangling retire markers and
        // would not prevent resurrection. Frame IDs remain stable, so only
        // their retirement state belongs in the seeded Mind.
        retired: source
            .retired
            .iter()
            .filter(|id| frame_ids.contains(*id))
            .cloned()
            .collect(),
        // Retirement windows belong to the source Context's cognitive clock;
        // a newly seeded Context starts with no inherited pending intent.
        retiring: BTreeMap::new(),
        protected: source
            .protected
            .iter()
            .filter(|id| frame_ids.contains(*id))
            .cloned()
            .collect(),
        checkpoints: Vec::new(),
        mutation_clocks: ContextMutationClocks {
            tracking_started_version: Some(0),
            ..Default::default()
        },
    }
}

pub(crate) fn mind_state_hash(state: &MindState) -> Result<String, String> {
    crate::context_store::context_state_hash(state)
}

/// Historical opaque JSON fence accepted only while importing or validating
/// an existing Mind Projection. New authoritative writes use the native
/// Context AST commitment above.
pub(in crate::orchestrator::context) fn mind_state_hash_legacy_json(
    state: &MindState,
) -> Result<String, String> {
    let mut writer = Sha256Writer::default();
    serde_json::to_writer(&mut writer, state)
        .map_err(|error| format!("failed to serialize Mind Snapshot: {error}"))?;
    Ok(format!("{:x}", writer.finish()))
}

/// Streams the canonical JSON bytes directly into SHA-256. `serde_json` emits
/// the same compact byte sequence through `to_writer` as through `to_vec`, but
/// a large Context no longer needs a second Context-sized allocation merely to
/// establish its optimistic-concurrency fence.
#[derive(Default)]
pub(in crate::orchestrator::context) struct Sha256Writer(
    pub(in crate::orchestrator::context) Sha256,
);

impl Sha256Writer {
    pub(in crate::orchestrator::context) fn finish(self) -> sha2::digest::Output<Sha256> {
        self.0.finalize()
    }
}

impl Write for Sha256Writer {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Hash view used before object-local Context mutation clocks were persisted.
/// The clocks are serde-defaulted for compatibility, but even an empty field
/// changes the serialized projection fence.
#[derive(Serialize)]
pub(in crate::orchestrator::context) struct MindCheckpointHashV34<'a> {
    pub(in crate::orchestrator::context) id: &'a str,
    pub(in crate::orchestrator::context) frames: &'a [ContextFrame],
    pub(in crate::orchestrator::context) relations: &'a [ContextRelation],
    pub(in crate::orchestrator::context) retired: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) retiring: &'a BTreeMap<String, FrameRetirement>,
    pub(in crate::orchestrator::context) protected: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) created_version: u64,
}

#[derive(Serialize)]
pub(in crate::orchestrator::context) struct MindStateHashV34<'a> {
    pub(in crate::orchestrator::context) version: u64,
    pub(in crate::orchestrator::context) frames: &'a [ContextFrame],
    pub(in crate::orchestrator::context) relations: &'a [ContextRelation],
    pub(in crate::orchestrator::context) retired: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) retiring: &'a BTreeMap<String, FrameRetirement>,
    pub(in crate::orchestrator::context) protected: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) checkpoints: Vec<MindCheckpointHashV34<'a>>,
}

pub(in crate::orchestrator::context) fn mind_state_hash_v34(
    state: &MindState,
) -> Result<Option<String>, String> {
    if state.mutation_clocks != ContextMutationClocks::default() {
        return Ok(None);
    }
    let legacy = MindStateHashV34 {
        version: state.version,
        frames: &state.frames,
        relations: &state.relations,
        retired: &state.retired,
        retiring: &state.retiring,
        protected: &state.protected,
        checkpoints: state
            .checkpoints
            .iter()
            .map(|checkpoint| MindCheckpointHashV34 {
                id: &checkpoint.id,
                frames: &checkpoint.frames,
                relations: &checkpoint.relations,
                retired: &checkpoint.retired,
                retiring: &checkpoint.retiring,
                protected: &checkpoint.protected,
                created_version: checkpoint.created_version,
            })
            .collect(),
    };
    let bytes = serde_json::to_vec(&legacy)
        .map_err(|error| format!("failed to serialize Mind v34 Snapshot: {error}"))?;
    Ok(Some(format!("{:x}", Sha256::digest(bytes))))
}

/// Hash view used before Context protocol v22 introduced Runtime-derived
/// Frame provenance. `serde(default)` makes those records readable, but the
/// added field still changes their serialized bytes and therefore their
/// projection fence. Keep the exact legacy field order for hash validation.
#[derive(Serialize)]
pub(in crate::orchestrator::context) struct ContextFrameHashV21<'a> {
    pub(in crate::orchestrator::context) id: &'a str,
    pub(in crate::orchestrator::context) body: &'a str,
    pub(in crate::orchestrator::context) sources: &'a [String],
    pub(in crate::orchestrator::context) revision: u64,
    pub(in crate::orchestrator::context) created_version: u64,
    pub(in crate::orchestrator::context) updated_version: u64,
}

impl<'a> From<&'a ContextFrame> for ContextFrameHashV21<'a> {
    fn from(frame: &'a ContextFrame) -> Self {
        Self {
            id: &frame.id,
            body: &frame.body,
            sources: &frame.sources,
            revision: frame.revision,
            created_version: frame.created_version,
            updated_version: frame.updated_version,
        }
    }
}

#[derive(Serialize)]
pub(in crate::orchestrator::context) struct MindCheckpointHashV21<'a> {
    pub(in crate::orchestrator::context) id: &'a str,
    pub(in crate::orchestrator::context) frames: Vec<ContextFrameHashV21<'a>>,
    pub(in crate::orchestrator::context) relations: &'a [ContextRelation],
    pub(in crate::orchestrator::context) retired: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) retiring: &'a BTreeMap<String, FrameRetirement>,
    pub(in crate::orchestrator::context) protected: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) created_version: u64,
}

#[derive(Serialize)]
pub(in crate::orchestrator::context) struct MindStateHashV21<'a> {
    pub(in crate::orchestrator::context) version: u64,
    pub(in crate::orchestrator::context) frames: Vec<ContextFrameHashV21<'a>>,
    pub(in crate::orchestrator::context) relations: &'a [ContextRelation],
    pub(in crate::orchestrator::context) retired: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) retiring: &'a BTreeMap<String, FrameRetirement>,
    pub(in crate::orchestrator::context) protected: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) checkpoints: Vec<MindCheckpointHashV21<'a>>,
}

pub(in crate::orchestrator::context) fn context_frames_hash_v21(
    frames: &[ContextFrame],
) -> Vec<ContextFrameHashV21<'_>> {
    frames.iter().map(Into::into).collect()
}

pub(in crate::orchestrator::context) fn has_only_legacy_frame_provenance(
    state: &MindState,
) -> bool {
    let legacy = FrameIdentityProvenance::default();
    state.frames.iter().all(|frame| frame.provenance == legacy)
        && state.checkpoints.iter().all(|checkpoint| {
            checkpoint
                .frames
                .iter()
                .all(|frame| frame.provenance == legacy)
        })
}

pub(in crate::orchestrator::context) fn mind_state_hash_v21(
    state: &MindState,
) -> Result<Option<String>, String> {
    if state.mutation_clocks != ContextMutationClocks::default()
        || !has_only_legacy_frame_provenance(state)
    {
        return Ok(None);
    }
    let legacy = MindStateHashV21 {
        version: state.version,
        frames: context_frames_hash_v21(&state.frames),
        relations: &state.relations,
        retired: &state.retired,
        retiring: &state.retiring,
        protected: &state.protected,
        checkpoints: state
            .checkpoints
            .iter()
            .map(|checkpoint| MindCheckpointHashV21 {
                id: &checkpoint.id,
                frames: context_frames_hash_v21(&checkpoint.frames),
                relations: &checkpoint.relations,
                retired: &checkpoint.retired,
                retiring: &checkpoint.retiring,
                protected: &checkpoint.protected,
                created_version: checkpoint.created_version,
            })
            .collect(),
    };
    let bytes = serde_json::to_vec(&legacy)
        .map_err(|error| format!("failed to serialize Mind v21 Snapshot: {error}"))?;
    Ok(Some(format!("{:x}", Sha256::digest(bytes))))
}

/// Hash schema used by Context protocol v20, before cognitive Frame
/// retirement added the `retiring` maps to Mind and checkpoint state.
///
/// Projection hashes fence serialized state, so adding a serde-defaulted field
/// changes the digest even when its semantic value is empty. Keep the old
/// schema explicit instead of weakening validation or rewriting a database on
/// read. New writes always use `mind_state_hash`; this candidate is accepted
/// only for states which can be represented losslessly by v20.
#[derive(Serialize)]
pub(in crate::orchestrator::context) struct MindCheckpointHashV20<'a> {
    pub(in crate::orchestrator::context) id: &'a str,
    pub(in crate::orchestrator::context) frames: Vec<ContextFrameHashV21<'a>>,
    pub(in crate::orchestrator::context) relations: &'a [ContextRelation],
    pub(in crate::orchestrator::context) retired: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) protected: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) created_version: u64,
}

#[derive(Serialize)]
pub(in crate::orchestrator::context) struct MindStateHashV20<'a> {
    pub(in crate::orchestrator::context) version: u64,
    pub(in crate::orchestrator::context) frames: Vec<ContextFrameHashV21<'a>>,
    pub(in crate::orchestrator::context) relations: &'a [ContextRelation],
    pub(in crate::orchestrator::context) retired: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) protected: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) checkpoints: Vec<MindCheckpointHashV20<'a>>,
}

#[cfg(test)]
pub(crate) fn mind_state_hash_v20(state: &MindState) -> Result<Option<String>, String> {
    mind_state_hash_v20_inner(state)
}

#[cfg(not(test))]
fn mind_state_hash_v20(state: &MindState) -> Result<Option<String>, String> {
    mind_state_hash_v20_inner(state)
}

pub(in crate::orchestrator::context) fn mind_state_hash_v20_inner(
    state: &MindState,
) -> Result<Option<String>, String> {
    if state.mutation_clocks != ContextMutationClocks::default()
        || !state.retiring.is_empty()
        || !has_only_legacy_frame_provenance(state)
        || state
            .checkpoints
            .iter()
            .any(|checkpoint| !checkpoint.retiring.is_empty())
    {
        return Ok(None);
    }
    let legacy = MindStateHashV20 {
        version: state.version,
        frames: context_frames_hash_v21(&state.frames),
        relations: &state.relations,
        retired: &state.retired,
        protected: &state.protected,
        checkpoints: state
            .checkpoints
            .iter()
            .map(|checkpoint| MindCheckpointHashV20 {
                id: &checkpoint.id,
                frames: context_frames_hash_v21(&checkpoint.frames),
                relations: &checkpoint.relations,
                retired: &checkpoint.retired,
                protected: &checkpoint.protected,
                created_version: checkpoint.created_version,
            })
            .collect(),
    };
    let bytes = serde_json::to_vec(&legacy)
        .map_err(|error| format!("failed to serialize Mind v20 Snapshot: {error}"))?;
    Ok(Some(format!("{:x}", Sha256::digest(bytes))))
}

pub(crate) fn mind_state_hash_matches(
    state: &MindState,
    recorded_hash: &str,
) -> Result<bool, String> {
    if mind_state_hash(state)? == recorded_hash {
        return Ok(true);
    }
    mind_state_hash_matches_legacy(state, recorded_hash)
}

pub(in crate::orchestrator::context) fn mind_state_hash_matches_legacy(
    state: &MindState,
    recorded_hash: &str,
) -> Result<bool, String> {
    if mind_state_hash_legacy_json(state)? == recorded_hash {
        return Ok(true);
    }
    if mind_state_hash_v34(state)?.as_deref() == Some(recorded_hash) {
        return Ok(true);
    }
    if mind_state_hash_v21(state)?.as_deref() == Some(recorded_hash) {
        return Ok(true);
    }
    Ok(mind_state_hash_v20(state)?.as_deref() == Some(recorded_hash))
}

pub(in crate::orchestrator::context) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

/// Recall cursors are opaque pagination state, not authorization tokens. The
/// Runtime revalidates Context access and every query parameter when a cursor
/// is consumed. A stable domain-separated digest therefore provides the
/// required corruption/tamper detection without tying pagination to one
/// process-local random key and breaking restart or multi-worker continuity.
pub(in crate::orchestrator::context) fn recall_cursor_integrity(
    domain: &[u8],
    payload: &[u8],
) -> sha2::digest::Output<Sha256> {
    let mut digest = Sha256::new();
    digest.update(domain);
    digest.update(payload);
    digest.finalize()
}

pub(in crate::orchestrator::context) fn hex_decode(value: &str) -> Result<Vec<u8>, DynError> {
    if !value.len().is_multiple_of(2) {
        return Err("hex cursor has an invalid length".into());
    }
    value
        .as_bytes()
        .chunks_exact(2)
        .map(|chunk| {
            let text = std::str::from_utf8(chunk)?;
            Ok(u8::from_str_radix(text, 16)?)
        })
        .collect()
}

pub(crate) fn frame_recall_document_from_parts(
    context_id: &str,
    frame: &ContextFrame,
    retiring: Option<&FrameRetirement>,
    retired_in_state: bool,
    matching_relations: &[ContextRelation],
    retired_override: Option<bool>,
) -> RecallDocument {
    let mut text = frame_recall_text(frame, retiring);
    for relation in matching_relations
        .iter()
        .filter(|relation| relation.subject == frame.id || relation.object == frame.id)
    {
        append_frame_recall_relation(&mut text, relation);
    }
    finish_frame_recall_document(
        context_id,
        frame,
        retired_override.unwrap_or(retired_in_state),
        &text,
    )
}

pub(crate) fn frame_recall_text(
    frame: &ContextFrame,
    retiring: Option<&FrameRetirement>,
) -> String {
    let mut text = format!("{} {}", frame.id, frame.body);
    if let Some(retirement) = retiring {
        text.push_str(" retiring ");
        text.push_str(&retirement.reason);
    }
    for source in &frame.sources {
        text.push(' ');
        text.push_str(source);
    }
    if let Some(principal_id) = &frame.provenance.formed_principal_id {
        text.push(' ');
        text.push_str(principal_id);
    }
    if let Some(session_id) = &frame.provenance.formed_session_id {
        text.push(' ');
        text.push_str(session_id);
    }
    for principal_id in &frame.provenance.source_principal_ids {
        text.push(' ');
        text.push_str(principal_id);
    }
    for session_id in &frame.provenance.source_session_ids {
        text.push(' ');
        text.push_str(session_id);
    }
    text
}

pub(crate) fn append_frame_recall_relation(text: &mut String, relation: &ContextRelation) {
    text.push(' ');
    text.push_str(&relation.subject);
    text.push(' ');
    text.push_str(&relation.relation);
    text.push(' ');
    text.push_str(&relation.object);
}

pub(crate) fn finish_frame_recall_document(
    context_id: &str,
    frame: &ContextFrame,
    retired: bool,
    text: &str,
) -> RecallDocument {
    let searchable_text = crate::memory::segment_recall_text(text);
    let mut hash = Sha256::new();
    hash.update(format!("{}:{}:", frame.revision, retired).as_bytes());
    hash.update(searchable_text.as_bytes());
    let state_hash = format!("{:x}", hash.finalize());
    RecallDocument {
        context_id: context_id.to_string(),
        document_kind: RecallDocumentKind::Frame,
        document_id: frame.id.clone(),
        revision: frame.revision,
        searchable_text,
        legacy_searchable_chunks: Vec::new(),
        preview: frame.body.chars().take(500).collect(),
        retired,
        // Frame recency is a property of the stable Frame, not of the
        // projection pass that happened to materialize it.  Using the global
        // Mind version here made a maintenance rebuild rewrite every Frame's
        // ordering key and changed Recall pagination despite unchanged
        // cognitive content.  Relation/lifecycle mutations can still replace
        // the document at the same stable Frame version; the transactional
        // Outbox generation fences stale writers.
        updated_sequence: frame.updated_version,
        state_hash,
    }
}

pub(in crate::orchestrator::context) fn frame_recall_document(
    context_id: &str,
    state: &MindState,
    frame: &ContextFrame,
    retired_override: Option<bool>,
) -> RecallDocument {
    let matching_relations: Vec<ContextRelation> = state
        .relations
        .iter()
        .filter(|relation| relation.subject == frame.id || relation.object == frame.id)
        .cloned()
        .collect();
    frame_recall_document_from_parts(
        context_id,
        frame,
        state.retiring.get(&frame.id),
        state.retired.contains(&frame.id),
        &matching_relations,
        retired_override,
    )
}

pub(crate) fn all_frame_recall_documents(
    context_id: &str,
    state: &MindState,
) -> Vec<RecallDocument> {
    state
        .frames
        .iter()
        .map(|frame| frame_recall_document(context_id, state, frame, None))
        .collect()
}

pub(in crate::orchestrator::context) fn changed_frame_recall_documents(
    context_id: &str,
    current: &MindState,
    next: &MindState,
) -> Vec<RecallDocument> {
    let current_frames = current
        .frames
        .iter()
        .map(|frame| (frame.id.as_str(), frame))
        .collect::<HashMap<_, _>>();
    let next_frames = next
        .frames
        .iter()
        .map(|frame| (frame.id.as_str(), frame))
        .collect::<HashMap<_, _>>();
    let mut affected = BTreeSet::new();
    for id in current_frames.keys().chain(next_frames.keys()) {
        if current_frames.get(id) != next_frames.get(id)
            || current.retired.contains(*id) != next.retired.contains(*id)
            || current.retiring.get(*id) != next.retiring.get(*id)
        {
            affected.insert((*id).to_string());
        }
    }
    if current.relations != next.relations {
        // A single edge change must not detach every connected document.
        // Compare ordered postings per endpoint, including order-only edits.
        fn edges(relations: &[ContextRelation]) -> HashMap<&str, Vec<&ContextRelation>> {
            let mut result = HashMap::<&str, Vec<&ContextRelation>>::new();
            for edge in relations {
                result.entry(edge.subject.as_str()).or_default().push(edge);
                if edge.object != edge.subject {
                    result.entry(edge.object.as_str()).or_default().push(edge);
                }
            }
            result
        }
        let before = edges(&current.relations);
        let after = edges(&next.relations);
        for &id in before.keys().chain(after.keys()) {
            if before.get(id) != after.get(id) {
                affected.insert(id.to_owned());
            }
        }
    }
    affected
        .into_iter()
        .filter_map(|id| {
            next_frames
                .get(id.as_str())
                .map(|frame| frame_recall_document(context_id, next, frame, None))
                .or_else(|| {
                    current_frames.get(id.as_str()).map(|frame| {
                        // Rollback may remove a Frame from the current Mind. Its
                        // immutable history remains searchable as inactive.
                        frame_recall_document(context_id, current, frame, Some(true))
                    })
                })
        })
        .collect()
}
