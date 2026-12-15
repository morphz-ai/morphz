//! Native images belong to the thread that explicitly read them. Derive the
//! selection from this activation's authorized snapshot, not a session cache.
use super::*;
use crate::model_input::{
    attachment_message_from_metadata, inspect_model_input_messages, validate_model_input_usage,
};

pub(super) fn fresh_hashes(
    context: &ContextView,
    media: &HashMap<String, (usize, usize)>,
) -> HashSet<String> {
    context
        .thread_read_images
        .iter()
        .filter(|(id, _)| media.contains_key(id))
        .filter_map(|(_, item)| item["sha256"].as_str().map(str::to_owned))
        .collect()
}

impl Orchestrator {
    pub(super) async fn retained_read_images(
        &self,
        context: &ContextView,
        current: &ToolContinuationEnvelope,
        mut seen: HashSet<String>,
    ) -> Result<Vec<Message>, DynError> {
        if context.thread_read_images.is_empty() {
            return Ok(Vec::new());
        }
        let limits = self.model_input_config.request_limits();
        let mut used = inspect_model_input_messages(&current.messages)?;
        let mut selected = Vec::new();
        // The current batch has priority. For older evidence prefer recent
        // distinct pixels, then restore chronological order on the wire.
        for (id, item) in context.thread_read_images.iter().rev() {
            if current.delivered_output_ids.contains(id) || context.state.retired.contains(id) {
                continue;
            }
            let (Some(sha), Some(size)) = (
                item["sha256"].as_str(),
                item["size_bytes"]
                    .as_u64()
                    .and_then(|v| usize::try_from(v).ok()),
            ) else {
                continue;
            };
            if seen.contains(sha) {
                continue;
            }
            let mut next = used;
            if next.add(size).is_err()
                || validate_model_input_usage(next, limits, "retained images").is_err()
            {
                continue;
            }
            // A missing or damaged old artifact must not prevent a fresh
            // result from being seen. Never reopen the original workspace path.
            match attachment_message_from_metadata(
                &self.message_attachment_root,
                std::slice::from_ref(item),
                limits,
            )
            .await
            {
                Ok(Some(message)) => {
                    selected.push(message);
                    seen.insert(sha.to_owned());
                    used = next;
                }
                _ => tracing::warn!(event_code = "orchestrator.retained_image.unavailable",
                    observation = %id, "Prior image unavailable in artifact store"),
            }
        }
        selected.reverse();
        Ok(selected)
    }
}
