use super::*;

enum FrameRecallGraphSource {
    Mind(Arc<MindState>),
    Compact(crate::context_store::ContextFrameGraphRecord),
}

impl FrameRecallGraphSource {
    fn version(&self) -> u64 {
        match self {
            Self::Mind(state) => state.version,
            Self::Compact(graph) => graph.revision,
        }
    }

    fn frames(&self) -> &[ContextFrame] {
        match self {
            Self::Mind(state) => &state.frames,
            Self::Compact(graph) => &graph.frames,
        }
    }

    fn relations(&self) -> &[ContextRelation] {
        match self {
            Self::Mind(state) => &state.relations,
            Self::Compact(graph) => &graph.relations,
        }
    }

    fn is_retired(&self, frame_id: &str) -> bool {
        match self {
            Self::Mind(state) => state.retired.contains(frame_id),
            Self::Compact(graph) => graph.retired_frame_ids.contains(frame_id),
        }
    }

    fn is_retiring(&self, frame_id: &str) -> bool {
        match self {
            Self::Mind(state) => state.retiring.contains_key(frame_id),
            Self::Compact(graph) => graph.retiring.contains_key(frame_id),
        }
    }
}

/// Searchable text also contains the transport envelope and segmented terms.
/// Keep the order of chronological pages and their cursors unchanged. For
/// equally ranked lexical matches prefer the phrase in the message itself.
fn dialogue_hits<'a>(
    hits: &mut [RecallSearchHit],
    events: &'a [Event],
    literal: &str,
    chronological: bool,
) -> Vec<&'a Event> {
    let by_id = events
        .iter()
        .map(|e| (e.id.as_str(), e))
        .collect::<HashMap<_, _>>();
    let mut exact = HashSet::new();
    let phrase = [literal.to_owned()];
    let terms = literal
        .split_whitespace()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    for hit in hits
        .iter_mut()
        .filter(|h| h.document_kind == RecallDocumentKind::Event)
    {
        let Some(event) = by_id.get(hit.document_id.as_str()) else {
            continue;
        };
        if !matches!(event.topic.as_str(), "chat/user_message" | "chat/reply") {
            continue;
        }
        let text = crate::session_io::event_message(event)
            .map(|msg| msg.summary())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| event_text(event));
        let found =
            !literal.is_empty() && crate::memory::normalize_recall_text(&text).contains(literal);
        if found {
            exact.insert(event.id.as_str());
        }
        hit.preview =
            crate::memory::recall_match_preview(&text, if found { &phrase } else { &terms }, &text);
    }
    if chronological || exact.is_empty() {
        return Vec::new();
    }
    let matched = |hit: &RecallSearchHit| {
        hit.document_kind == RecallDocumentKind::Event && exact.contains(hit.document_id.as_str())
    };
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| matched(b).cmp(&matched(a)))
    });
    hits.iter()
        .filter(|hit| matched(hit))
        .filter_map(|hit| by_id.get(hit.document_id.as_str()).copied())
        .filter(|event| {
            event.topic == "chat/user_message"
                && event.payload.get("root_turn_id").and_then(|v| v.as_str())
                    == Some(event.id.as_str())
        })
        .collect()
}

impl ContextEngine {
    /// Only enrich a literal user-message hit in the invoking principal's own
    /// Session. Never extend a time filter, an unscoped search or the View.
    async fn historical_replies(
        &self,
        view: &ContextViewManifest,
        context_id: &str,
        candidates: &[&Event],
        events: &[Event],
    ) -> BTreeMap<String, (String, String)> {
        use crate::memory::recall_replies::{RecallReplyRead, MAX_ROOTS};
        let (Ok(session), Ok(Some(principal))) = (
            crate::tool::CURRENT_SESSION_ID.try_with(Clone::clone),
            crate::tool::CURRENT_PRINCIPAL_ID.try_with(Clone::clone),
        ) else {
            return BTreeMap::new();
        };
        let roots = candidates
            .iter()
            .filter(|e| {
                event_session(e) == Some(session.as_str())
                    && event_principal(e) == Some(principal.as_str())
            })
            .take(MAX_ROOTS)
            .map(|e| e.id.clone())
            .collect::<Vec<_>>();
        if roots.is_empty() {
            return BTreeMap::new();
        }
        let read = RecallReplyRead {
            context: context_id,
            session: &session,
            principal: &principal,
            roots: &roots,
            through: view.event_sequence_upper_bound,
            visibility: view.event_visibility_snapshot.as_deref(),
        };
        let replies = match self.store.recall_replies(&read).await {
            Ok(replies) => replies,
            Err(error) => {
                tracing::warn!(
                    event_code = "context.recall_service.historical_reply_unavailable",
                    %error,
                    "Skipping unavailable historical Recall reply"
                );
                return BTreeMap::new();
            }
        };
        replies
            .into_iter()
            .filter(|reply| {
                reply.sequence <= read.through
                    && roots.contains(&reply.root)
                    && candidates.iter().any(|e| {
                        e.id == reply.root && e.sequence.is_some_and(|s| s < reply.sequence)
                    })
                    && !view.resident_event_ids.contains(&reply.id)
                    && !events.iter().any(|e| e.id == reply.id)
            })
            .map(|r| {
                (
                    r.root,
                    (format!("{EVENT_REFERENCE_PREFIX}{}", r.sequence), r.text),
                )
            })
            .collect()
    }

    pub(crate) async fn prior_recall_end(
        &self,
        read: &crate::memory::PriorRecall<'_>,
    ) -> Option<usize> {
        match self.store.prior_recall_end(read).await {
            Ok(end) => end,
            Err(error) => {
                tracing::warn!(
                    event_code = "context.recall_service.prior_page_hint_unavailable",
                    %error,
                    "Skipping unavailable prior Recall page hint"
                );
                None
            }
        }
    }

    /// Resolve a small, exact set of durable Event identities in one Store
    /// snapshot. Runtime recovery uses physical IDs, not model-facing @e
    /// references. An empty set must never become an unconstrained query.
    pub(crate) async fn find_events_by_ids(
        &self,
        context_id: &str,
        event_ids: &[&str],
    ) -> Result<HashMap<String, Event>, DynError> {
        if event_ids.len() > 16
            || event_ids
                .iter()
                .any(|id| id.is_empty() || id.starts_with(EVENT_REFERENCE_PREFIX))
        {
            return Err("Event boundary lookup requires at most 16 physical Event IDs".into());
        }
        if event_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut ids = event_ids
            .iter()
            .map(|id| (*id).to_owned())
            .collect::<Vec<_>>();
        ids.sort();
        ids.dedup();
        let events = self
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_owned()),
                top_k: Some(ids.len()),
                event_ids: ids,
                ..Default::default()
            })
            .await?;
        Ok(events
            .into_iter()
            .map(|event| (event.id.clone(), event))
            .collect())
    }

    pub async fn find_event(
        &self,
        context_id: &str,
        event_id: &str,
    ) -> Result<Option<Event>, DynError> {
        self.find_event_through_sequence(context_id, event_id, None, None)
            .await
    }

    /// Exact references in Recall and context_tx share one physical View.
    /// A routed observation can postdate the base snapshot; that exception
    /// belongs to its immutable ID alone, never to a sequence range.
    pub(crate) async fn find_event_in_view(
        &self,
        context_id: &str,
        event_id: &str,
        manifest: &ContextViewManifest,
    ) -> Result<Option<Event>, DynError> {
        manifest.validate_for_context(context_id)?;
        if manifest.resident_event_ids.iter().any(|id| id == event_id) {
            return self.find_event(context_id, event_id).await;
        }
        let event = self
            .find_event_through_sequence(
                context_id,
                event_id,
                Some(manifest.event_sequence_upper_bound),
                manifest.event_visibility_snapshot.clone(),
            )
            .await?;
        if event.is_none()
            && event_id.starts_with(EVENT_REFERENCE_PREFIX)
            && !manifest.resident_event_ids.is_empty()
        {
            let candidate = self.find_event(context_id, event_id).await?;
            return Ok(candidate.filter(|event| manifest.resident_event_ids.contains(&event.id)));
        }
        Ok(event)
    }

    pub(crate) async fn find_event_through_sequence(
        &self,
        context_id: &str,
        event_id: &str,
        through_sequence: Option<u64>,
        event_visibility_snapshot: Option<String>,
    ) -> Result<Option<Event>, DynError> {
        let by_reference = event_id.strip_prefix(EVENT_REFERENCE_PREFIX);
        let filter = match by_reference {
            Some(sequence) => QueryFilter {
                context_id: Some(context_id.to_string()),
                sequence: Some(sequence.parse::<u64>().map_err(|_| {
                    format!("Context short reference '{event_id}' is not a valid Event sequence")
                })?),
                through_sequence,
                event_visibility_snapshot,
                top_k: Some(1),
                ..Default::default()
            },
            None => QueryFilter {
                event_id: Some(event_id.to_string()),
                context_id: Some(context_id.to_string()),
                through_sequence,
                event_visibility_snapshot,
                top_k: Some(1),
                ..Default::default()
            },
        };
        let event = self.store.query(filter).await?.into_iter().next();
        if by_reference.is_some() && event.as_ref().is_some_and(|event| !is_observation(event)) {
            return Err(format!(
                "Context short reference '{event_id}' does not identify a visible observation; control-plane Events must not be guessed"
            )
            .into());
        }
        Ok(event)
    }

    pub fn event_reference(&self, event: &Event) -> String {
        if !is_observation(event) {
            return event.id.clone();
        }
        event
            .sequence
            .map(|sequence| format!("{EVENT_REFERENCE_PREFIX}{sequence}"))
            .unwrap_or_else(|| event.id.clone())
    }

    pub async fn find_frame(
        &self,
        context_id: &str,
        frame_id: &str,
    ) -> Result<Option<ContextFrame>, DynError> {
        let state = self.load_current_mind_arc(context_id, None).await?;
        Ok(state
            .frames
            .iter()
            .find(|frame| frame.id == frame_id)
            .cloned())
    }

    async fn load_frame_recall_graph(
        &self,
        context_id: &str,
    ) -> Result<FrameRecallGraphSource, DynError> {
        let Some(store) = &self.context_store else {
            return Ok(FrameRecallGraphSource::Mind(
                self.load_current_mind_arc(context_id, None).await?,
            ));
        };
        if let Some(state) = self.cached_context_state_arc(context_id) {
            return Ok(FrameRecallGraphSource::Mind(state));
        }
        if self.worker_coordination_mode != WorkerCoordinationMode::ExclusiveProcess {
            if let Some(resident) = self.resident_context_state_entry(context_id) {
                if let Some(resident_hash) = resident.state_hash.as_deref() {
                    if let Some(head) = store.get_context_state_head(context_id).await? {
                        if head.context_id == context_id
                            && head.revision == resident.state.version
                            && head.state_hash == resident_hash
                        {
                            return Ok(FrameRecallGraphSource::Mind(resident.state));
                        }
                    }
                }
            }
        }
        if let Some(graph) = store.get_context_frame_graph(context_id).await? {
            return Ok(FrameRecallGraphSource::Compact(graph));
        }
        Ok(FrameRecallGraphSource::Mind(
            self.load_current_mind_arc(context_id, None).await?,
        ))
    }

    async fn resolve_recall_events_batch(
        &self,
        context_id: &str,
        event_keys: &[String],
        through_sequence: Option<u64>,
        event_visibility_snapshot: Option<&str>,
    ) -> Result<HashMap<String, Event>, DynError> {
        let mut resolved = HashMap::with_capacity(event_keys.len());
        let mut physical_ids = Vec::new();
        let mut short_refs = Vec::new();
        for key in event_keys {
            if key.starts_with(EVENT_REFERENCE_PREFIX) {
                short_refs.push(key.as_str());
            } else {
                physical_ids.push(key.clone());
            }
        }
        physical_ids.sort();
        physical_ids.dedup();
        if !physical_ids.is_empty() {
            let events = self
                .store
                .query(QueryFilter {
                    context_id: Some(context_id.to_string()),
                    event_ids: physical_ids.clone(),
                    through_sequence,
                    event_visibility_snapshot: event_visibility_snapshot.map(str::to_string),
                    top_k: Some(physical_ids.len()),
                    ..Default::default()
                })
                .await?;
            for event in events {
                resolved.insert(event.id.clone(), event);
            }
        }
        for short_ref in short_refs {
            if resolved.contains_key(short_ref) {
                continue;
            }
            if let Some(event) = self
                .find_event_through_sequence(
                    context_id,
                    short_ref,
                    through_sequence,
                    event_visibility_snapshot.map(str::to_string),
                )
                .await?
            {
                resolved.insert(short_ref.to_string(), event);
            }
        }
        Ok(resolved)
    }

    pub async fn recall_frame_graph(
        &self,
        mut request: FrameRecallRequest,
    ) -> Result<FrameRecallPage, DynError> {
        let started = std::time::Instant::now();
        request.depth = request.depth.min(4);
        request.max_nodes = request.max_nodes.clamp(1, 128);
        let graph = self.load_frame_recall_graph(&request.context_id).await?;
        let mind_version = graph.version();
        if let Some(manifest) = request.view_manifest.as_ref() {
            manifest.validate_for_context(&request.context_id)?;
            if mind_version != manifest.mind_version {
                return Err(
                    "Mind changed after the physical Context View was built; retry Frame Recall from a fresh Evaluation"
                        .into(),
                );
            }
        }
        let offset = if let Some(cursor) = &request.cursor {
            let cursor = self.decode_frame_recall_cursor(cursor)?;
            if cursor.context_id != request.context_id
                || cursor.frame_id != request.frame_id
                || cursor.depth != request.depth
                || cursor.direction != request.direction
                || cursor.include_bodies != request.include_bodies
                || cursor.include_events != request.include_events
                || cursor.frames_only != request.frames_only
                || cursor.max_nodes != request.max_nodes
            {
                return Err("Recall cursor does not match the current query parameters".into());
            }
            if cursor.mind_version != mind_version {
                return Err(
                    "the Mind revision associated with the Recall cursor has changed; restart from the first page"
                        .into(),
                );
            }
            cursor.offset
        } else {
            0
        };

        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
        enum NodeKey {
            Frame(String),
            Event(String),
        }

        let all_frames = graph.frames();
        let all_relations = graph.relations();
        let frames = all_frames
            .iter()
            .map(|frame| (frame.id.as_str(), frame))
            .collect::<HashMap<_, _>>();
        if !frames.contains_key(request.frame_id.as_str()) {
            return Err(format!("frame '{}' does not exist", request.frame_id).into());
        }

        let need_ancestors = matches!(
            request.direction,
            FrameRecallDirection::Ancestors | FrameRecallDirection::Both
        );
        let need_descendants = matches!(
            request.direction,
            FrameRecallDirection::Descendants | FrameRecallDirection::Both
        );
        let mut outgoing_relations: HashMap<&str, Vec<&ContextRelation>> = HashMap::new();
        let mut incoming_relations: HashMap<&str, Vec<&ContextRelation>> = HashMap::new();
        for relation in all_relations {
            if need_ancestors {
                outgoing_relations
                    .entry(relation.subject.as_str())
                    .or_default()
                    .push(relation);
            }
            if need_descendants {
                incoming_relations
                    .entry(relation.object.as_str())
                    .or_default()
                    .push(relation);
            }
        }
        let mut descendant_sources: HashMap<&str, Vec<&str>> = HashMap::new();
        if need_descendants {
            for candidate in all_frames {
                for source in &candidate.sources {
                    if frames.contains_key(source.as_str()) {
                        descendant_sources
                            .entry(source.as_str())
                            .or_default()
                            .push(candidate.id.as_str());
                    }
                }
            }
        }

        let mut queue = VecDeque::from([(NodeKey::Frame(request.frame_id.clone()), 0_usize)]);
        let mut visited = HashSet::new();
        let mut ordered = Vec::new();
        let mut edges = BTreeSet::new();
        while let Some((node, node_depth)) = queue.pop_front() {
            if node_depth > request.depth || !visited.insert(node.clone()) {
                continue;
            }
            ordered.push((node.clone(), node_depth));
            let NodeKey::Frame(frame_id) = node else {
                continue;
            };
            let Some(frame) = frames.get(frame_id.as_str()) else {
                continue;
            };
            let mut neighbors = BTreeSet::new();
            if need_ancestors {
                for source in &frame.sources {
                    if frames.contains_key(source.as_str()) {
                        neighbors.insert(NodeKey::Frame(source.clone()));
                        edges.insert(FrameRecallEdge {
                            subject: frame_id.clone(),
                            relation: "source".to_string(),
                            object: source.clone(),
                        });
                    } else if !request.frames_only {
                        neighbors.insert(NodeKey::Event(source.clone()));
                        edges.insert(FrameRecallEdge {
                            subject: frame_id.clone(),
                            relation: "source".to_string(),
                            object: source.clone(),
                        });
                    }
                }
                if let Some(rels) = outgoing_relations.get(frame_id.as_str()) {
                    for relation in rels {
                        if frames.contains_key(relation.object.as_str()) {
                            neighbors.insert(NodeKey::Frame(relation.object.clone()));
                            edges.insert(FrameRecallEdge {
                                subject: relation.subject.clone(),
                                relation: relation.relation.clone(),
                                object: relation.object.clone(),
                            });
                        }
                    }
                }
            }
            if need_descendants {
                if let Some(descendants) = descendant_sources.get(frame_id.as_str()) {
                    for descendant_id in descendants {
                        neighbors.insert(NodeKey::Frame((*descendant_id).to_string()));
                        edges.insert(FrameRecallEdge {
                            subject: (*descendant_id).to_string(),
                            relation: "source".to_string(),
                            object: frame_id.clone(),
                        });
                    }
                }
                if let Some(rels) = incoming_relations.get(frame_id.as_str()) {
                    for relation in rels {
                        if frames.contains_key(relation.subject.as_str()) {
                            neighbors.insert(NodeKey::Frame(relation.subject.clone()));
                            edges.insert(FrameRecallEdge {
                                subject: relation.subject.clone(),
                                relation: relation.relation.clone(),
                                object: relation.object.clone(),
                            });
                        }
                    }
                }
            }
            if node_depth < request.depth {
                queue.extend(
                    neighbors
                        .into_iter()
                        .map(|neighbor| (neighbor, node_depth.saturating_add(1))),
                );
            }
        }

        if offset > ordered.len() {
            return Err("Recall cursor offset exceeds the stable traversal result".into());
        }
        let hard_end = offset.saturating_add(request.max_nodes).min(ordered.len());
        let event_keys = if request.frames_only {
            Vec::new()
        } else {
            ordered[offset..hard_end]
                .iter()
                .filter_map(|(key, _)| match key {
                    NodeKey::Event(id) => Some(id.clone()),
                    NodeKey::Frame(_) => None,
                })
                .collect::<Vec<_>>()
        };
        let events_by_key = if event_keys.is_empty() {
            HashMap::new()
        } else {
            self.resolve_recall_events_batch(
                &request.context_id,
                &event_keys,
                request
                    .view_manifest
                    .as_ref()
                    .map(|manifest| manifest.event_sequence_upper_bound),
                request
                    .view_manifest
                    .as_ref()
                    .and_then(|manifest| manifest.event_visibility_snapshot.as_deref()),
            )
            .await?
        };

        let mut nodes = Vec::with_capacity(hard_end.saturating_sub(offset));
        let mut rendered_chars = 0_usize;
        let mut end = offset;
        for (key, depth) in &ordered[offset..hard_end] {
            let node = match key {
                NodeKey::Frame(id) => {
                    let frame = frames
                        .get(id.as_str())
                        .ok_or_else(|| format!("frame '{id}' disappeared during traversal"))?;
                    FrameRecallNode::Frame {
                        id: id.clone(),
                        revision: frame.revision,
                        lifecycle: if graph.is_retired(id) {
                            "retired".to_string()
                        } else if graph.is_retiring(id) {
                            "retiring".to_string()
                        } else {
                            "active".to_string()
                        },
                        depth: *depth,
                        sources: frame.sources.clone(),
                        provenance: frame.provenance.clone(),
                        body: request.include_bodies.then(|| frame.body.clone()),
                    }
                }
                NodeKey::Event(id) => {
                    let event = events_by_key.get(id).ok_or_else(|| {
                        format!("frame source event '{id}' does not exist or is unauthorized")
                    })?;
                    let body = event_text(event);
                    FrameRecallNode::Event {
                        id: id.clone(),
                        reference: self.event_reference(event),
                        depth: *depth,
                        preview: body.chars().take(500).collect(),
                        body: request.include_events.then_some(body),
                    }
                }
            };
            let node_chars = serde_json::to_string(&node)?.chars().count();
            if !nodes.is_empty()
                && rendered_chars.saturating_add(node_chars) > FRAME_RECALL_PAGE_CHAR_BUDGET
            {
                break;
            }
            rendered_chars = rendered_chars.saturating_add(node_chars);
            nodes.push(node);
            end = end.saturating_add(1);
        }
        let selected_ids = nodes
            .iter()
            .map(|node| match node {
                FrameRecallNode::Frame { id, .. } | FrameRecallNode::Event { id, .. } => id.clone(),
            })
            .collect::<HashSet<_>>();
        let edges = edges
            .into_iter()
            .filter(|edge| {
                selected_ids.contains(&edge.subject) || selected_ids.contains(&edge.object)
            })
            .collect();
        let truncated = end < ordered.len();
        let next_cursor = if truncated {
            Some(self.encode_frame_recall_cursor(&FrameRecallCursor {
                context_id: request.context_id.clone(),
                frame_id: request.frame_id.clone(),
                mind_version,
                depth: request.depth,
                direction: request.direction,
                include_bodies: request.include_bodies,
                include_events: request.include_events,
                frames_only: request.frames_only,
                max_nodes: request.max_nodes,
                offset: end,
            })?)
        } else {
            None
        };
        let page = FrameRecallPage {
            root_frame_id: request.frame_id,
            mind_version,
            nodes,
            edges,
            truncated,
            next_cursor,
        };
        tracing::debug!(
            context_id = request.context_id,
            root_frame_id = page.root_frame_id,
            depth = request.depth,
            direction = ?request.direction,
            visited_nodes = visited.len(),
            returned_nodes = page.nodes.len(),
            returned_edges = page.edges.len(),
            truncated = page.truncated,
            latency_micros = started.elapsed().as_micros() as u64,
            event_code = "context.frame_recall.completed",
            "Frame Recall traversal completed"
        );
        Ok(page)
    }

    pub(in crate::orchestrator::context) fn encode_frame_recall_cursor(
        &self,
        cursor: &FrameRecallCursor,
    ) -> Result<String, DynError> {
        let payload = serde_json::to_vec(cursor)?;
        let signature = recall_cursor_integrity(FRAME_RECALL_CURSOR_DOMAIN, &payload);
        Ok(format!(
            "{}.{}",
            hex_encode(&payload),
            hex_encode(&signature)
        ))
    }

    pub(in crate::orchestrator::context) fn decode_frame_recall_cursor(
        &self,
        cursor: &str,
    ) -> Result<FrameRecallCursor, DynError> {
        let (payload, signature) = cursor
            .split_once('.')
            .ok_or("invalid Recall cursor format")?;
        let payload = hex_decode(payload)?;
        let signature = hex_decode(signature)?;
        if signature.as_slice()
            != recall_cursor_integrity(FRAME_RECALL_CURSOR_DOMAIN, &payload).as_slice()
        {
            return Err("invalid Recall cursor signature".into());
        }
        Ok(serde_json::from_slice(&payload)?)
    }

    pub(in crate::orchestrator::context) fn encode_recall_search_cursor(
        &self,
        cursor: &RecallSearchCursor,
    ) -> Result<String, DynError> {
        let payload = serde_json::to_vec(cursor)?;
        let signature = recall_cursor_integrity(SEARCH_RECALL_CURSOR_DOMAIN, &payload);
        Ok(format!(
            "{}.{}",
            hex_encode(&payload),
            hex_encode(&signature)
        ))
    }

    pub(in crate::orchestrator::context) fn decode_recall_search_cursor(
        &self,
        cursor: &str,
    ) -> Result<RecallSearchCursor, DynError> {
        let (payload, signature) = cursor
            .split_once('.')
            .ok_or("invalid Recall search cursor format")?;
        let payload = hex_decode(payload)?;
        let signature = hex_decode(signature)?;
        if signature.as_slice()
            != recall_cursor_integrity(SEARCH_RECALL_CURSOR_DOMAIN, &payload).as_slice()
        {
            return Err("invalid Recall search cursor signature".into());
        }
        Ok(serde_json::from_slice(&payload)?)
    }

    pub async fn mind_version(&self, context_id: &str) -> Result<u64, DynError> {
        if let Some(store) = &self.context_store {
            if let Some(head) = store.get_context_state_head(context_id).await? {
                return Ok(head.revision);
            }
        }
        Ok(self.load_current_mind_arc(context_id, None).await?.version)
    }

    /// Explicit integrity audit: replay immutable Events and compare the result
    /// with the online Projection. This never runs on the Context hot path.
    pub async fn audit_mind_projection(
        &self,
        context_id: &str,
    ) -> Result<MindProjectionAudit, DynError> {
        const MAX_STABLE_VIEW_RETRIES: usize = 8;

        let projection_store = self
            .context_store
            .as_ref()
            .ok_or("ContextEngine has no ContextStore and cannot audit the Projection")?;
        for attempt in 0..=MAX_STABLE_VIEW_RETRIES {
            let events = self.context_events(context_id).await?;
            // An old database may not have a materialized row yet. Audit is
            // also a safe explicit migration boundary, but never repairs a
            // corrupt row.
            let _ = self.load_current_mind(context_id, Some(&events)).await?;
            let full_replay_started = std::time::Instant::now();
            let replayed_state = load_mind_from_events(&events)?;
            let full_replay_micros = full_replay_started.elapsed().as_micros() as u64;
            let replayed_state_hash = mind_state_hash(&replayed_state)?;
            let projection_validation_started = std::time::Instant::now();
            let projection = projection_store.get_context_state(context_id).await?;
            let (projection_revision, projection_hash, valid_projection) = match projection {
                Some(projection) => {
                    let revision = projection.revision;
                    let stored_hash = projection.state_hash.clone();
                    let valid = Self::validate_context_state_record(context_id, projection)
                        .map(|state| state == replayed_state)
                        .unwrap_or(false);
                    (Some(revision), Some(stored_hash), valid)
                }
                None => (None, None, false),
            };
            let projection_validation_micros =
                projection_validation_started.elapsed().as_micros() as u64;

            // Events and Projection are committed atomically, but the audit
            // reads them through independent Store capabilities. A writer may
            // commit after the Event snapshot and before the Projection
            // read. That is a moving observation boundary, not corruption.
            if projection_revision.is_some_and(|revision| revision > replayed_state.version) {
                if attempt == MAX_STABLE_VIEW_RETRIES {
                    return Err(format!(
                        "Mind Projection audit could not obtain a stable view during continuous writes: Event replay revision {}, Projection revision {:?}",
                        replayed_state.version, projection_revision
                    )
                    .into());
                }
                tokio::task::yield_now().await;
                continue;
            }

            let incremental_replay_started = std::time::Instant::now();
            let incremental = self.recover_mind_from_latest_snapshot(context_id).await?;
            let incremental_replay_micros = incremental
                .as_ref()
                .map(|_| incremental_replay_started.elapsed().as_micros() as u64);
            if incremental
                .as_ref()
                .is_some_and(|recovery| recovery.state.version > replayed_state.version)
            {
                if attempt == MAX_STABLE_VIEW_RETRIES {
                    return Err(format!(
                        "Mind Projection audit could not obtain a stable Snapshot view during continuous writes: Event replay revision {}, Snapshot recovery revision {:?}",
                        replayed_state.version,
                        incremental.as_ref().map(|recovery| recovery.state.version)
                    )
                    .into());
                }
                tokio::task::yield_now().await;
                continue;
            }
            let (snapshot_revision, incremental_transactions_scanned, incremental_matches) =
                match incremental {
                    Some(recovery) => (
                        Some(recovery.snapshot_revision),
                        Some(recovery.transactions_replayed),
                        Some(recovery.state == replayed_state),
                    ),
                    None => (None, None, None),
                };
            return Ok(MindProjectionAudit {
                context_id: context_id.to_string(),
                replayed_event_revision: replayed_state.version,
                projection_revision,
                snapshot_revision,
                replayed_state_hash: replayed_state_hash.clone(),
                projection_hash: projection_hash.clone(),
                events_scanned: events.len(),
                incremental_transactions_scanned,
                incremental_matches,
                full_replay_micros,
                incremental_replay_micros,
                projection_validation_micros,
                // A Projection written before a hash-schema extension can
                // have a different stored digest while still decoding to the
                // identical Mind. Validation already required one of the
                // explicitly supported hash schemas.
                matches: valid_projection && incremental_matches.unwrap_or(true),
            });
        }
        unreachable!("bounded Mind Projection audit loop must return")
    }

    pub async fn search_events(
        &self,
        context_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<Event>, DynError> {
        let normalized = crate::memory::normalize_recall_text(query.trim());
        if normalized.is_empty() {
            return Ok(Vec::new());
        }
        if let Some(recall_store) = &self.recall_projection_store {
            let event_ids = recall_store
                .search_recall_documents(context_id, &normalized, limit.clamp(1, 100))
                .await?
                .into_iter()
                .filter(|hit| hit.document_kind == RecallDocumentKind::Event)
                .map(|hit| hit.document_id)
                .collect::<Vec<_>>();
            if event_ids.is_empty() {
                return Ok(Vec::new());
            }
            return self
                .store
                .query(QueryFilter {
                    context_id: Some(context_id.to_string()),
                    event_ids,
                    excluded_topics: vec!["chat/context_inspect".to_string()],
                    latest_k: Some(limit.clamp(1, 100)),
                    ..Default::default()
                })
                .await;
        }

        // In-memory test stores do not always install the rebuildable Recall
        // projection. Keep their compatibility behavior bounded and in Rust;
        // production storage must never run a payload LIKE scan on the Event
        // persisted Events.
        let candidates = self
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_string()),
                excluded_topics: vec!["chat/context_inspect".to_string()],
                latest_k: Some(2_048),
                ..Default::default()
            })
            .await?;
        Ok(candidates
            .into_iter()
            .filter(|event| {
                crate::memory::normalize_recall_text(&event_text(event)).contains(&normalized)
            })
            .take(limit)
            .collect())
    }

    pub async fn search_recall_documents(
        &self,
        context_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<RecallSearchHit>, DynError> {
        let started = std::time::Instant::now();
        let normalized = crate::memory::normalize_recall_text(query.trim());
        if normalized.is_empty() {
            return Ok(Vec::new());
        }
        if let Some(store) = &self.recall_projection_store {
            let capability = store.recall_index_capability().await?;
            let matches = store
                .search_recall_documents(context_id, &normalized, limit.clamp(1, 100))
                .await?;
            tracing::debug!(
                context_id,
                backend = ?capability.mode,
                indexed = capability.indexed,
                query_chars = normalized.chars().count(),
                candidate_count = matches.len(),
                returned_count = matches.len(),
                requested_limit = limit,
                latency_micros = started.elapsed().as_micros() as u64,
                event_code = "context.lexical_recall.completed",
                "Lexical Recall query completed"
            );
            return Ok(matches);
        }
        // In-memory/legacy test stores retain a bounded compatibility path;
        // production Runtime always wires RecallProjectionStore.
        let events = self.search_events(context_id, query, limit).await?;
        let matches = events
            .into_iter()
            .map(|event| {
                let preview = event_text(&event).chars().take(500).collect();
                RecallSearchHit {
                    document_kind: RecallDocumentKind::Event,
                    document_id: event.id,
                    revision: 0,
                    retired: false,
                    score: 1.0,
                    preview,
                    updated_sequence: event.sequence.unwrap_or_default(),
                    occurred_at: Some(event.timestamp),
                }
            })
            .collect::<Vec<_>>();
        tracing::debug!(
            context_id,
            backend = "legacy-event-query",
            indexed = false,
            query_chars = normalized.chars().count(),
            candidate_count = matches.len(),
            returned_count = matches.len(),
            requested_limit = limit,
            latency_micros = started.elapsed().as_micros() as u64,
            event_code = "context.lexical_recall.compatibility_fallback_completed",
            "Lexical Recall query completed through compatibility fallback"
        );
        Ok(matches)
    }

    pub async fn inspect_recall_index(
        &self,
        context_id: &str,
    ) -> Result<RecallIndexAudit, DynError> {
        self.recall_projection_store
            .as_ref()
            .ok_or("ContextEngine has no RecallProjectionStore")?
            .inspect_recall_index(context_id)
            .await
    }

    pub async fn rebuild_recall_index(
        &self,
        context_id: &str,
    ) -> Result<RecallIndexAudit, DynError> {
        let store = self
            .recall_projection_store
            .as_ref()
            .ok_or("ContextEngine has no RecallProjectionStore")?;
        let state = self.load_current_mind(context_id, None).await?;
        let mut events = self.context_events(context_id).await?;
        let mut seen_event_ids = events
            .iter()
            .map(|event| event.id.clone())
            .collect::<HashSet<_>>();
        let interrupted_replies = self
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_string()),
                topic: Some("runtime/dialogue_interrupted".to_string()),
                ..Default::default()
            })
            .await?;
        for event in interrupted_replies {
            if seen_event_ids.insert(event.id.clone()) {
                events.push(event);
            }
        }
        events.sort_by_key(|event| event.sequence);
        let mut documents = all_frame_recall_documents(context_id, &state)
            .into_iter()
            .map(crate::memory::canonicalize_recall_document)
            .collect::<Vec<_>>();
        documents.extend(
            events
                .iter()
                .filter(|event| crate::memory::event_has_recall_value(event))
                .map(|event| {
                    crate::memory::event_recall_document_with_retired(
                        event,
                        context_id,
                        event.sequence.unwrap_or_default(),
                        state.retired.contains(&event.id),
                    )
                }),
        );
        store.replace_recall_documents(context_id, &documents).await
    }

    pub(in crate::orchestrator::context) fn context_lock(
        &self,
        context_id: &str,
    ) -> Arc<Mutex<()>> {
        match self.context_locks.entry(context_id.to_string()) {
            dashmap::mapref::entry::Entry::Occupied(mut entry) => {
                if let Some(lock) = entry.get().upgrade() {
                    lock
                } else {
                    let lock = Arc::new(Mutex::new(()));
                    entry.insert(Arc::downgrade(&lock));
                    lock
                }
            }
            dashmap::mapref::entry::Entry::Vacant(entry) => {
                let lock = Arc::new(Mutex::new(()));
                entry.insert(Arc::downgrade(&lock));
                lock
            }
        }
    }

    pub(in crate::orchestrator::context) async fn lock_context(
        &self,
        context_id: &str,
    ) -> ContextLockGuard<'_> {
        let lock = self.context_lock(context_id);
        let guard = Arc::clone(&lock).lock_owned().await;
        ContextLockGuard {
            registry: &self.context_locks,
            context_id: context_id.to_string(),
            lock,
            guard: Some(guard),
        }
    }

    /// Bounded online Event read for Context Encoding. Shared Mind state is
    /// read from the Projection; only the selected Session working set and
    /// Context-wide observations are materialized here.
    pub(in crate::orchestrator::context) async fn context_encoding_events(
        &self,
        context_id: &str,
        session_ids: &[String],
    ) -> Result<Vec<Event>, DynError> {
        let mut events = if let Some(store) = &self.session_projection_store {
            store
                .query_session_projections(context_id, session_ids, true)
                .await?
        } else {
            let mut events = self
                .store
                .query(QueryFilter {
                    context_id: Some(context_id.to_string()),
                    session_ids: session_ids.to_vec(),
                    include_context_wide: true,
                    topic: Some("chat/*".into()),
                    excluded_topics: vec![
                        "chat/context_inspect".to_string(),
                        "chat/context_tx_committed".to_string(),
                    ],
                    ..Default::default()
                })
                .await?;
            events.extend(
                self.store
                    .query(QueryFilter {
                        context_id: Some(context_id.to_string()),
                        session_ids: session_ids.to_vec(),
                        include_context_wide: true,
                        topics: vec![
                            "context/projected_observation".into(),
                            "session/io_output".into(),
                            "session/io_state".into(),
                        ],
                        ..Default::default()
                    })
                    .await?,
            );
            events
        };
        events.sort_by_key(|event| event.sequence);
        events.dedup_by(|left, right| left.id == right.id);
        self.capacity_metrics.record_encoding(events.len());
        Ok(events)
    }

    /// Full Context Event read reserved for lazy Projection migration,
    /// integrity audit, seed export and explicit historical operations.
    pub(in crate::orchestrator::context) async fn context_events(
        &self,
        context_id: &str,
    ) -> Result<Vec<Event>, DynError> {
        let mut events = self
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_string()),
                topic: Some("chat/*".into()),
                // Context inspection is a diagnostic artifact containing a
                // rendered snapshot, not cognitive input. Loading it here used
                // to recursively materialize hundreds of historical prompts.
                excluded_topics: vec!["chat/context_inspect".to_string()],
                ..Default::default()
            })
            .await?;
        events.extend(
            self.store
                .query(QueryFilter {
                    context_id: Some(context_id.to_string()),
                    topic: Some("runtime/context_seeded".to_string()),
                    ..Default::default()
                })
                .await?,
        );
        events.extend(
            self.store
                .query(QueryFilter {
                    context_id: Some(context_id.to_string()),
                    topics: vec![
                        "context/projected_observation".into(),
                        "session/io_output".into(),
                        "session/io_state".into(),
                    ],
                    ..Default::default()
                })
                .await?,
        );
        events.sort_by_key(|event| event.sequence);
        if cognitive_version::writable::is_branch(context_id) {
            let seed = events
                .iter_mut()
                .find(|e| e.topic == "runtime/context_seeded")
                .ok_or("missing writable fork seed")?;
            self.versions
                .as_ref()
                .ok_or("cognitive versions unavailable")?
                .resolve_writable_seed(context_id, seed)
                .await?;
        }
        Ok(events)
    }

    pub(in crate::orchestrator::context) async fn context_sessions(
        &self,
        context_id: &str,
        events: &[Event],
    ) -> Result<Vec<SessionRecord>, DynError> {
        if let Some(store) = &self.session_store {
            return store.list_context_sessions(context_id, true).await;
        }
        let mut ids = BTreeSet::new();
        for event in events {
            if let Some(id) = event_session(event) {
                ids.insert(id.to_string());
            }
        }
        Ok(ids
            .into_iter()
            .map(|id| SessionRecord {
                context_id: context_id.to_string(),
                agent_id: "unknown".to_string(),
                parent_session_id: None,
                title: id.clone(),
                status: crate::memory::SessionStatus::Active,
                model_alias: None,
                reasoning_effort: None,
                permission_mode: None,
                sandbox_mode: None,
                default_target_id: None,
                context_sharing: crate::memory::SessionContextSharing::Shared,
                created_at: Utc::now(),
                updated_at: Utc::now(),
                last_activity_at: Utc::now(),
                attention_state: crate::memory::SessionAttentionState::Active,
                attention_revision: 0,
                attention_reason: None,
                attention_changed_at: None,
                attention_event_id: None,
                id,
            })
            .collect())
    }

    /// Only already-selected Inbox sources participate. Never fetch missing or
    /// retired Events to complete this optional metadata projection. The exact
    /// Activation batch validates immutable source ownership; it is not a new
    /// scheduler/cancellation authority or an atomic multi-row snapshot.
    #[allow(clippy::too_many_arguments)]
    pub(in crate::orchestrator::context) async fn visible_annotation_receipts(
        &self,
        context_id: &str,
        session_id: &str,
        current: Option<&ThreadActivationRecord>,
        thread: Option<&ThreadRecord>,
        events: &[Event],
        state: &MindState,
        excluded: &HashSet<String>,
        frontier: Option<(&ThreadActivationRecord, u64)>,
    ) -> HashMap<String, crate::response_annotations::AnnotationReceipt> {
        use crate::response_annotations::{
            receipt_from_authorized_event, AnnotationReceipt, ExecutionScope,
        };
        let (Some(current), Some(thread)) = (current, thread) else {
            return HashMap::new();
        };
        if thread.response_annotations.is_off()
            || thread.context_id != context_id
            || thread.session_id != session_id
            || !annotation_receipt_owner_matches(thread, current)
        {
            return HashMap::new();
        }
        let sources = events
            .iter()
            .filter(|event| {
                event.topic == "chat/assistant_call"
                    && event.event_type == crate::event::TYPE_AGENT_CALL
                    && is_observation(event)
                    && !state.retired.contains(&event.id)
                    && !excluded.contains(&event.id)
                    && event_session(event) == Some(thread.session_id.as_str())
                    && event
                        .payload
                        .get("context_id")
                        .and_then(serde_json::Value::as_str)
                        == Some(thread.context_id.as_str())
                    && event
                        .payload
                        .get("root_turn_id")
                        .and_then(serde_json::Value::as_str)
                        == Some(thread.root_turn_id.as_str())
                    && event
                        .payload
                        .get("thread_id")
                        .and_then(serde_json::Value::as_str)
                        == Some(thread.id.as_str())
                    && event
                        .payload
                        .get("thread_generation")
                        .is_none_or(|generation| generation.as_u64() == Some(thread.generation))
                    && frontier.is_none_or(|(activation, root)| {
                        event_visible_at_causal_frontier(event, activation, root)
                    })
            })
            .collect::<Vec<_>>();
        let scope = ExecutionScope {
            execution_id: thread.id.clone(),
            generation: thread.generation,
        };
        let mut receipts = HashMap::new();
        // Only exact parents of calls in this authorized view. The store page
        // bounds a single join, never the number of verifiable receipts. Drop
        // activation payloads before reading the next page.
        for batch in sources.chunks(crate::memory::product_page::MAX_ROWS) {
            let source_ids = batch
                .iter()
                .filter_map(|event| {
                    event
                        .payload
                        .get("activation_id")
                        .and_then(serde_json::Value::as_str)
                })
                .filter(|id| *id != current.id)
                .map(ToOwned::to_owned)
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>();
            let mut source_activations = HashMap::new();
            if let Some(store) = self
                .session_store
                .as_ref()
                .filter(|_| !source_ids.is_empty())
            {
                match store.list_thread_activations_by_ids(context_id, &source_ids).await {
                    Ok(rows) => {
                        source_activations.extend(rows.into_iter().map(|row| (row.id.clone(), row)));
                    }
                    Err(_) => tracing::warn!(
                        event_code = "context.annotation_receipts.owner_unverified",
                        source_count = source_ids.len(),
                        "Annotation receipt source owners could not be verified; metadata remains unknown"
                    ),
                }
            }
            for &event in batch {
                let activation_id = event
                    .payload
                    .get("activation_id")
                    .and_then(serde_json::Value::as_str);
                let source = match activation_id {
                    Some(id) if id == current.id => Some(current),
                    Some(id) => source_activations.get(id),
                    None => None,
                };
                let Some(source) = source else {
                    receipts.insert(
                        event.id.clone(),
                        AnnotationReceipt::unknown(thread.response_annotations, event, false),
                    );
                    continue;
                };
                if !annotation_receipt_owner_matches(thread, source) {
                    // A visible foreign source never becomes this Execution's metadata.
                    continue;
                }
                if !annotation_receipt_source_matches(event, thread, source) {
                    receipts.insert(
                        event.id.clone(),
                        AnnotationReceipt::unknown(thread.response_annotations, event, false),
                    );
                    continue;
                }
                let model_attempt = event
                    .payload
                    .get("model_attempt_id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap();
                if let Some(receipt) = receipt_from_authorized_event(
                    event,
                    &scope,
                    thread.response_annotations,
                    &source.id,
                    model_attempt,
                ) {
                    receipts.insert(event.id.clone(), receipt);
                }
            }
        }
        receipts
    }

    /// Provider tool receipts and Context observations share the same physical
    /// disclosure bound. Full Events remain recallable; only an explicit,
    /// already-bounded recall page is exempt. A typed tool result is not an
    /// excuse to put its complete body back into the Provider envelope.
    pub(crate) fn tool_result_preview(&self, event: &Event, text: &str) -> (String, bool) {
        if is_full_recall_chunk(event, text) {
            (text.to_owned(), false)
        } else {
            tool_budget::preview(event, text, self.config.observation_preview_chars)
        }
    }

    pub(in crate::orchestrator::context) fn to_observation(
        &self,
        event: &Event,
        state: &MindState,
        metadata: ObservationMetadata,
    ) -> ContextObservation {
        let text = super::replay_and_focus::observation_text(event);
        let total_chars = text.chars().count();
        let full_recall_chunk = is_full_recall_chunk(event, &text);
        let recalled = full_recall_chunk
            .then(|| serde_json::from_str::<serde_json::Value>(&text).ok())
            .flatten();
        let standard_chat = self
            .typed_chat
            .then(|| crate::session_io::standard_chat_event(event))
            .flatten();
        let standard_binding = standard_chat.as_ref().and_then(|message| {
            crate::session_io::Registry::default()
                .resolve(&message.format, message.content.encoding(), "registered")
                .ok()
        });
        let plain_input = event.event_type == TYPE_USER_MESSAGE && standard_chat.is_some();
        let (preview, truncated) = if plain_input
            || (event.event_type != TYPE_TOOL_OUTPUT
                && crate::session_io::event_message(event).is_some())
        {
            // The Context packs ordinary user text against the work budget.
            // Persisted typed content has a separate projection contract.
            (text.clone(), false)
        } else {
            self.tool_result_preview(event, &text)
        };
        let visible_chars = preview.chars().count();
        let representation = if full_recall_chunk {
            "recalled-chunk"
        } else if truncated {
            "preview"
        } else {
            "full"
        };
        ContextObservation {
            file_evidence: super::file_commit::Evidence::from_event(event),
            concurrent_assistant_reply: event.payload.get("concurrent_assistant_reply").cloned(),
            interrupted_assistant_reply: event.payload.get("interrupted_assistant_reply").cloned(),
            response_annotation_receipt: None,
            io_resources: if self.typed_chat {
                crate::session_io::resources::context_resources(event)
            } else {
                Vec::new()
            },
            io_page: recalled
                .as_ref()
                .and_then(|value| value.get("typed_page"))
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok()),
            io_limits: event
                .payload
                .get("io_limits")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok())
                // Only the read adapter for ordinary text has no IO contract.
                .or_else(|| {
                    (event.event_type == TYPE_USER_MESSAGE
                        && !plain_input
                        && event.payload.contains_key("io_message"))
                    .then(Default::default)
                }),
            io_message: event
                .payload
                .get("io_message")
                .or_else(|| {
                    recalled
                        .as_ref()
                        .and_then(|value| value.get("typed_message"))
                        .filter(|value| !value.is_null())
                })
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok())
                .or(standard_chat),
            io_format_binding: event
                .payload
                .get("io_format_binding")
                .or_else(|| {
                    recalled
                        .as_ref()
                        .and_then(|value| value.get("format_binding"))
                        .filter(|value| !value.is_null())
                })
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok())
                .or(standard_binding),
            session_io: event
                .payload
                .get("session_io")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok()),
            id: event.id.clone(),
            reference: self.event_reference(event),
            session_id: if event.event_type == TYPE_SESSION_SIGNAL {
                event_session(event).map(ToOwned::to_owned)
            } else {
                event
                    .payload
                    .get("source_session_id")
                    .and_then(|value| value.as_str())
                    .or_else(|| event_session(event))
                    .map(ToOwned::to_owned)
            },
            principal_id: event_principal(event).map(ToOwned::to_owned),
            dispatch_mode: crate::event::is_input_event(event)
                .then(|| event.payload.get("dispatch_mode").cloned())
                .flatten()
                .and_then(|value| serde_json::from_value(value).ok()),
            input_destination: crate::event::is_input_event(event)
                .then(|| crate::steering::destination(event).ok().flatten())
                .flatten(),
            response_disposition: crate::event::terminal_delivery_state(event)
                .or_else(|| {
                    (event.topic == "chat/progress")
                        .then(|| event.payload.get("disposition").and_then(|v| v.as_str()))
                        .flatten()
                })
                .map(ToOwned::to_owned),
            sequence: metadata.sequence,
            turn: metadata.turn,
            attempt: metadata.attempt,
            caused_by: metadata.caused_by,
            kind: event.event_type.clone(),
            topic: event.topic.clone(),
            actor: event.actor.clone(),
            timestamp: event.timestamp.to_rfc3339(),
            preview,
            truncated,
            representation: representation.to_string(),
            visible_chars,
            total_chars,
            retrievable: true,
            protected: state.protected.contains(&event.id),
            tool_name: event
                .payload
                .get("tool_name")
                .and_then(|value| value.as_str())
                .map(ToOwned::to_owned),
            tool_status: event
                .payload
                .get("tool_status")
                .and_then(|value| value.as_str())
                .map(ToOwned::to_owned),
            output_empty: event
                .payload
                .get("output_empty")
                .and_then(|value| value.as_bool()),
            resource: metadata.resource,
            freshness: metadata.freshness,
            usage: metadata.usage,
        }
    }
}

#[async_trait::async_trait]
impl ContextRecallService for ContextEngine {
    async fn search_recall(
        &self,
        request: RecallSearchRequest,
    ) -> Result<RecallSearchPage, DynError> {
        let query = request.query.trim().to_string();
        if query.is_empty() && request.start_time.is_none() && request.end_time.is_none() {
            return Err("Recall search requires a query or time range".into());
        }
        if request
            .start_time
            .zip(request.end_time)
            .is_some_and(|(start, end)| start >= end)
        {
            return Err("Recall start_time must be earlier than end_time".into());
        }
        let normalized_query = crate::memory::normalize_recall_text(&query);
        let expected_visibility_fingerprint =
            recall_context_visibility_fingerprint(&request.context_id);
        let (
            excluded_event_ids,
            excluded_frame_ids,
            visibility_fingerprint,
            mut through_sequence,
            mut through_mind_version,
            mut event_visibility_snapshot,
        ) = request
            .view_manifest
            .as_ref()
            .map(|manifest| {
                manifest.validate_for_context(&request.context_id)?;
                Ok::<_, DynError>((
                    manifest.resident_event_ids.clone(),
                    manifest.resident_frame_ids.clone(),
                    manifest.visibility_fingerprint.clone(),
                    Some(manifest.event_sequence_upper_bound),
                    Some(manifest.mind_version),
                    manifest.event_visibility_snapshot.clone(),
                ))
            })
            .transpose()?
            .unwrap_or_else(|| {
                (
                    Vec::new(),
                    Vec::new(),
                    expected_visibility_fingerprint.clone(),
                    None,
                    None,
                    None,
                )
            });
        let excluded_event_id_set = excluded_event_ids
            .iter()
            .map(String::as_str)
            .collect::<HashSet<_>>();
        let mut before_sequence = None;
        if let Some(cursor) = request.cursor.as_deref() {
            let cursor = self.decode_recall_search_cursor(cursor)?;
            if cursor.context_id != request.context_id
                || cursor.normalized_query != normalized_query
                || cursor.start_time != request.start_time
                || cursor.end_time != request.end_time
                || cursor.visibility_fingerprint != visibility_fingerprint
            {
                return Err(
                    "Recall search cursor does not match the current query parameters".into(),
                );
            }
            if let Some(manifest_sequence) = through_sequence {
                let cursor_sequence = cursor.through_sequence.ok_or(
                    "Recall search cursor predates physical View fencing; restart the search",
                )?;
                if cursor_sequence > manifest_sequence {
                    return Err(
                        "Recall search cursor belongs to a later Context View; restart the search"
                            .into(),
                    );
                }
            }
            if let Some(manifest_version) = through_mind_version {
                let cursor_version = cursor
                    .through_mind_version
                    .ok_or("Recall search cursor predates Mind View fencing; restart the search")?;
                if cursor_version > manifest_version {
                    return Err(
                        "Recall search cursor belongs to a later Mind View; restart the search"
                            .into(),
                    );
                }
            }
            if event_visibility_snapshot.is_some() && cursor.event_visibility_snapshot.is_none() {
                return Err(
                    "Recall search cursor predates transactional View fencing; restart the search"
                        .into(),
                );
            }
            through_sequence = cursor.through_sequence;
            through_mind_version = cursor.through_mind_version;
            event_visibility_snapshot = cursor.event_visibility_snapshot;
            before_sequence = Some(cursor.before_sequence);
        }
        let limit = request.limit.clamp(1, 100);
        let chronological = request.start_time.is_some()
            || request.end_time.is_some()
            || request.cursor.is_some()
            || normalized_query.is_empty();
        let mut matches = if normalized_query.is_empty() {
            let events = self
                .store
                .query(QueryFilter {
                    context_id: Some(request.context_id.clone()),
                    start_time: request.start_time,
                    end_time: request.end_time,
                    before_sequence,
                    through_sequence,
                    event_visibility_snapshot: event_visibility_snapshot.clone(),
                    excluded_event_ids: excluded_event_ids.clone(),
                    topics: vec![
                        "chat/user_message".to_string(),
                        "chat/reply".to_string(),
                        "runtime/dialogue_interrupted".to_string(),
                        "chat/tool_output".to_string(),
                        "chat/file_change".to_string(),
                        "chat/outbound_message".to_string(),
                        "chat/session_signal".to_string(),
                        "chat/context_tx_committed".to_string(),
                        "runtime/thread_result".to_string(),
                        "runtime/delegation_result".to_string(),
                    ],
                    latest_k: Some(limit),
                    ..Default::default()
                })
                .await?;
            events
                .into_iter()
                .rev()
                .filter(|event| {
                    !excluded_event_id_set.contains(event.id.as_str())
                        && crate::memory::event_has_recall_value(event)
                })
                .take(limit)
                .map(|event| {
                    let preview = event_text(&event).chars().take(500).collect();
                    RecallSearchHit {
                        document_kind: RecallDocumentKind::Event,
                        document_id: event.id,
                        revision: 0,
                        retired: false,
                        score: 1.0,
                        preview,
                        updated_sequence: event.sequence.unwrap_or_default(),
                        occurred_at: Some(event.timestamp),
                    }
                })
                .collect()
        } else if let Some(store) = &self.recall_projection_store {
            store
                .query_recall_documents(RecallDocumentSearchRequest {
                    context_id: request.context_id.clone(),
                    normalized_query: Some(normalized_query.clone()),
                    start_time: request.start_time,
                    end_time: request.end_time,
                    before_sequence,
                    through_sequence,
                    through_mind_version,
                    event_visibility_snapshot: event_visibility_snapshot.clone(),
                    excluded_event_ids: excluded_event_ids.clone(),
                    excluded_frame_ids: excluded_frame_ids.clone(),
                    limit,
                })
                .await?
        } else {
            let candidates = self
                .store
                .query(QueryFilter {
                    context_id: Some(request.context_id.clone()),
                    start_time: request.start_time,
                    end_time: request.end_time,
                    before_sequence,
                    through_sequence,
                    event_visibility_snapshot: event_visibility_snapshot.clone(),
                    excluded_event_ids: excluded_event_ids.clone(),
                    excluded_topics: vec!["chat/context_inspect".to_string()],
                    latest_k: Some(limit.saturating_mul(8).clamp(limit, 8_192)),
                    ..Default::default()
                })
                .await?;
            let mut matches = candidates
                .into_iter()
                .rev()
                .filter(|event| {
                    !excluded_event_id_set.contains(event.id.as_str())
                        && crate::memory::event_has_recall_value(event)
                        && (normalized_query.is_empty()
                            || crate::memory::normalize_recall_text(&event_text(event))
                                .contains(&normalized_query))
                })
                .take(limit)
                .map(|event| {
                    let preview = event_text(&event).chars().take(500).collect();
                    RecallSearchHit {
                        document_kind: RecallDocumentKind::Event,
                        document_id: event.id,
                        revision: 0,
                        retired: false,
                        score: 1.0,
                        preview,
                        updated_sequence: event.sequence.unwrap_or_default(),
                        occurred_at: Some(event.timestamp),
                    }
                })
                .collect::<Vec<_>>();
            matches.sort_by_key(|hit| std::cmp::Reverse(hit.updated_sequence));
            matches
        };
        let next_cursor = if chronological && matches.len() == limit {
            matches
                .last()
                .map(|hit| hit.updated_sequence)
                .filter(|sequence| *sequence > 0)
                .map(|before_sequence| {
                    self.encode_recall_search_cursor(&RecallSearchCursor {
                        context_id: request.context_id.clone(),
                        normalized_query: normalized_query.clone(),
                        start_time: request.start_time,
                        end_time: request.end_time,
                        visibility_fingerprint: visibility_fingerprint.clone(),
                        through_sequence,
                        through_mind_version,
                        event_visibility_snapshot: event_visibility_snapshot.clone(),
                        before_sequence,
                    })
                })
                .transpose()?
        } else {
            None
        };
        let event_ids = matches
            .iter()
            .filter(|hit| hit.document_kind == RecallDocumentKind::Event)
            .map(|hit| hit.document_id.clone())
            .collect::<Vec<_>>();
        let mut event_references = BTreeMap::new();
        let mut turn_replies = BTreeMap::new();
        if !event_ids.is_empty() {
            let events = self
                .store
                .query(QueryFilter {
                    context_id: Some(request.context_id.clone()),
                    top_k: Some(event_ids.len()),
                    event_ids,
                    through_sequence,
                    event_visibility_snapshot: event_visibility_snapshot.clone(),
                    ..Default::default()
                })
                .await?;
            for event in &events {
                event_references.insert(event.id.clone(), self.event_reference(event));
            }
            if !normalized_query.is_empty() {
                let (literal, _) = crate::memory::recall_phrase_request(&normalized_query);
                let roots = dialogue_hits(&mut matches, &events, literal, chronological);
                if let Some(view) = request.view_manifest.as_ref().filter(|_| !roots.is_empty()) {
                    turn_replies = self
                        .historical_replies(view, &request.context_id, &roots, &events)
                        .await;
                }
            }
        }
        Ok(RecallSearchPage {
            context_id: request.context_id,
            query,
            start_time: request.start_time,
            end_time: request.end_time,
            matches,
            event_references,
            turn_replies,
            next_cursor,
        })
    }

    async fn recall_frame(&self, request: FrameRecallRequest) -> Result<FrameRecallPage, DynError> {
        self.recall_frame_graph(request).await
    }

    async fn inspect_recall_index(&self, context_id: &str) -> Result<RecallIndexAudit, DynError> {
        ContextEngine::inspect_recall_index(self, context_id).await
    }

    async fn rebuild_recall_index(&self, context_id: &str) -> Result<RecallIndexAudit, DynError> {
        ContextEngine::rebuild_recall_index(self, context_id).await
    }
}
