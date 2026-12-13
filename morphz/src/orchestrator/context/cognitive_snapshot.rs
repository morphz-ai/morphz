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
