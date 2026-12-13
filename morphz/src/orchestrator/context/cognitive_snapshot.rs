//! Historical Mind resolution for a pinned cognitive snapshot. This is not
//! an alternative source of authority for live Context reads.
use super::*;
use crate::context_store::ContextStateHead;

impl ContextEngine {
    pub(super) async fn resolve_captured_mind(
        &self,
        head: &ContextStateHead,
        watermark: u64,
    ) -> Result<MindState, DynError> {
        let store = self
            .context_store
            .as_deref()
            .ok_or("ContextStore required")?;
        let ctx = &head.context_id;
        let anchor = store
            .get_context_snapshot_at_or_before(ctx, head.revision)
            .await?;
        let (mut state, mut sequence, mut last) = match anchor {
            Some(snapshot) => {
                let (state, sequence) = self.decode_mind_anchor(ctx, &snapshot).await?;
                (state, sequence, Some(snapshot.head_event_id))
            }
            None => (MindState::default(), 0, None),
        };
        if sequence > watermark
            || head
                .revision
                .checked_sub(state.version)
                .is_none_or(|gap| gap >= 64)
        {
            return Err("Missing or out-of-bounds cognitive snapshot anchor".into());
        }
        while state.version < head.revision {
            let event = store
                .next_mind_transaction(ctx, sequence, watermark)
                .await?
                .ok_or("Missing cognitive snapshot transaction")?;
            let next = event
                .sequence
                .ok_or("Missing cognitive snapshot sequence")?;
            if next <= sequence
                || next > watermark
                || event.payload.get("context_id").and_then(|v| v.as_str()) != Some(ctx)
                || event.payload.get("before_version").and_then(|v| v.as_u64())
                    != Some(state.version)
                || event.payload.get("after_version").and_then(|v| v.as_u64())
                    != Some(state.version + 1)
            {
                return Err("Discontinuous cognitive snapshot history".into());
            }
            let candidate = self.replay_mind_step(ctx, &state, &event).await?;
            if candidate.version != state.version + 1 {
                return Err("Cognitive snapshot replay did not advance one revision".into());
            }
            state = candidate;
            sequence = next;
            last = Some(event.id);
        }
        if last != head.head_event_id || mind_state_hash(&state)? != head.state_hash {
            return Err("Cognitive snapshot does not match its pinned head".into());
        }
        Ok(state)
    }
}

use crate::memory::cognitive_snapshot::{Capture, Member, Prepared, Receipt, Scope, MAX_MEMBERS};

impl ContextEngine {
    pub(crate) fn snapshot_store(&self) -> Result<&dyn ContextStore, DynError> {
        self.context_store
            .as_deref()
            .ok_or_else(|| "ContextStore required".into())
    }

    /// Engine callers supply the authenticated Session route and the View
    /// which produced this command. Neither may come from tool arguments.
    pub async fn capture_cognitive_snapshot(
        &self,
        scope: &Scope,
        view: &ContextViewManifest,
        command: &str,
    ) -> Result<Receipt, DynError> {
        self.capture_at_invocation(scope, view, command, None).await
    }

    pub(crate) async fn capture_at_invocation(
        &self,
        scope: &Scope,
        view: &ContextViewManifest,
        command: &str,
        invoking_event: Option<String>,
    ) -> Result<Receipt, DynError> {
        view.validate_for_context(&scope.context_id)?;
        let store = self
            .context_store
            .as_deref()
            .ok_or("ContextStore required")?;
        let capture = Capture {
            scope: scope.clone(),
            expected_mind_version: view.mind_version,
            through: view.event_sequence_upper_bound,
            event_visibility: view.event_visibility_snapshot.clone(),
            visibility_fingerprint: view.visibility_fingerprint.clone(),
            command: command.to_owned(),
            invoking_event,
        };
        if let Some(existing) = store.existing_cognitive_capture(&capture).await? {
            return Ok(existing);
        }
        let head = store.cognitive_capture_head(scope).await?;
        if head.revision != view.mind_version {
            return Err("VIEW_CHANGED".into());
        }
        let state = self.resolve_captured_mind(&head, capture.through).await?;
        if state.frames.len() + state.relations.len() > MAX_MEMBERS {
            return Err("Cognitive snapshot exceeds member budget".into());
        }
        let (frames, relations) = Self::describe_mind(&state);
        let ids = state
            .frames
            .iter()
            .map(|f| f.id.as_str())
            .collect::<std::collections::HashSet<_>>();
        let mut sources = Vec::new();
        for f in &state.frames {
            for id in &f.sources {
                if sources.len() >= MAX_MEMBERS {
                    return Err("Snapshot exceeds source mapping budget".into());
                }
                sources.push(Member::Source {
                    frame: f.id.clone(),
                    source: id.clone(),
                    source_kind: if ids.contains(id.as_str()) {
                        crate::memory::cognitive_snapshot::Collection::Mind
                    } else {
                        crate::memory::cognitive_snapshot::Collection::Inbox
                    },
                });
            }
        }
        let prepared = Prepared {
            sources,
            capture,
            head,
            frames,
            relations,
            protected: state.protected,
        };
        Ok(store.commit_cognitive_snapshot(&prepared).await?.receipt)
    }

    pub(super) fn describe_mind(state: &MindState) -> (Vec<Member>, Vec<Member>) {
        let frames = state
            .frames
            .iter()
            .map(|f| Member::Frame {
                id: f.id.clone(),
                revision: f.revision,
                retired: state.retired.contains(&f.id),
                retiring: state.retiring.contains_key(&f.id),
                protected: state.protected.contains(&f.id),
            })
            .collect();
        let relations = state
            .relations
            .iter()
            .map(|r| Member::Relation {
                from: r.subject.clone(),
                relation: r.relation.clone(),
                to: r.object.clone(),
                revision: r.created_version,
            })
            .collect();
        (frames, relations)
    }
}
