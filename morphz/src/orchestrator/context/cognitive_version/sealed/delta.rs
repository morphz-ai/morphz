//! A sealed fork owns a frozen, aliased projection. It never reads a parent
//! transport seed or the live transaction journal to compute an addition.
use super::*;
use crate::llm::{
    segmented_text_message, ModelTextPart, SegmentedModelText, MODEL_APPEND_DELTA_NAME,
};

impl Projection {
    pub(super) fn view(&self, original: Option<&historical::Original>) -> ResultOf<String> {
        match original {
            Some(input) => self.render(input.index, true),
            None => self.presentation(),
        }
    }
}

// Only the Mind is mutable after admission. Prove that every old row, its
// position, and the visibility of sources, edges and observations survived.
// The operation name alone cannot prove this (e.g. a mixed tool batch).
pub(super) fn extends(old: &MindState, new: &MindState) -> bool {
    old.version.checked_add(1) == Some(new.version)
        && old.retired == new.retired
        && old.retiring == new.retiring
        && old.protected == new.protected
        && new.frames.starts_with(&old.frames)
        && new.relations.starts_with(&old.relations)
}

pub(super) struct Prefix {
    // System, one closed projection and at most one addition per round.
    // The mutable last_results, round and original question never enter it.
    pub(super) messages: Vec<Message>,
    key: String,
    version: u64,
    frames: usize,
    edges: usize,
}

impl Prefix {
    pub(super) fn new(
        s: &Start,
        projection: &Projection,
        original: Option<&historical::Original>,
    ) -> ResultOf<Self> {
        let scope = digest(&(
            "sealed/v1",
            &s.owner,
            &s.command,
            &s.spec.initial_context.snapshot_id,
        ))?;
        let key = format!("morphz-delta-v1-sealed-{scope}");
        let system = format!("{SYSTEM} Apply each append_mind in order by appending its frames and relations to the private Mind. The final mind_version is current.");
        Ok(Self {
            messages: vec![
                message("system", system),
                message("user", projection.view(original)?),
            ],
            key,
            version: projection.mind.version,
            frames: projection.mind.frames.len(),
            edges: projection.mind.relations.len(),
        })
    }

    pub(super) fn advance(
        &mut self,
        projection: &Projection,
        original: Option<&historical::Original>,
        append_only: bool,
    ) -> ResultOf<()> {
        let mind = &projection.mind;
        if !append_only {
            self.messages.truncate(1);
            self.messages
                .push(message("user", projection.view(original)?));
        } else if self.version != mind.version {
            let (frames, relations) =
                projection.mind_rows(original.is_some(), self.frames, self.edges);
            let patch = json!({"append_mind":{
                "from_version":self.version,"to_version":mind.version,
                "frames":frames,"relations":relations
            }});
            self.messages.push(message("user", patch.to_string()));
        }
        self.version = mind.version;
        self.frames = mind.frames.len();
        self.edges = mind.relations.len();
        Ok(())
    }

    // Reuse the provider's route/effort/tools cohort and boundary planning. Keep
    // each addition a separate message even on Chat transports without blocks.
    pub(super) fn encode_seed(&self, messages: &mut [Message]) -> ResultOf<()> {
        let text = std::mem::take(&mut messages[1].content);
        let mut msg = segmented_text_message(
            "user",
            SegmentedModelText {
                mind_prefix: false,
                prompt_cache_key: Some(self.key.clone()),
                parts: vec![ModelTextPart {
                    text,
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: false,
                }],
            },
        )?;
        msg.name = Some(MODEL_APPEND_DELTA_NAME.into());
        messages[1] = msg;
        Ok(())
    }
}
