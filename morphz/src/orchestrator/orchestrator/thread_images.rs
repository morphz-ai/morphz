//! Native images belong to the thread that explicitly read them. Derive the
//! selection from this activation's authorized snapshot, not a session cache.
use super::*;
use crate::model_input::{
    attachment_message_from_metadata, inspect_model_input_messages, validate_model_input_usage,
};

pub(super) fn fresh_hashes(
    context: &ContextView,
    media: &HashMap<String, DeltaMedia>,
) -> HashSet<String> {
    context
        .thread_read_images
        .iter()
        .filter(|(id, _)| media.contains_key(id))
        .filter_map(|(_, item)| item["sha256"].as_str().map(str::to_owned))
        .collect()
}

/// If the exact same image is read twice, keep its first *still visible*
/// position. The newer observation and its permissions stay independent.
pub(super) fn repeated_reads(context: &ContextView) -> HashMap<String, String> {
    let mut first = HashMap::new();
    let mut repeats = HashMap::new();
    for group in context.thread_read_images.chunk_by(|a, b| a.0 == b.0) {
        let [(id, item)] = group else {
            continue;
        };
        let Some(hash) = item["sha256"].as_str() else {
            continue;
        };
        let prior = first.entry(hash).or_insert(id);
        if *prior != id {
            repeats.insert(id.clone(), (*prior).clone());
        }
    }
    repeats
}

impl Orchestrator {
    pub(super) async fn retained_read_images(
        &self,
        context: &ContextView,
        current: &ToolContinuationEnvelope,
        mut seen: HashSet<String>,
    ) -> Result<Vec<(String, Message)>, DynError> {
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
                    selected.push((id.clone(), message));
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

/// The logical request stays intact for permission checks, rebinding and
/// retries. Split only the outgoing copy after verifying the final return
/// binding. No bytes or placement hints are added to a shared seed.
pub(super) struct PhysicalRequest {
    pub messages: Vec<Message>,
    pub retained: Vec<usize>,
}

impl PhysicalRequest {
    /// Interleaving splits one verified append envelope around its images.
    /// Only these typed fragments can extend it. A late evaluation, retry
    /// suffix or fallback must keep its own status and authority.
    pub fn has_final_step(&self) -> bool {
        let [_, first, tail @ ..] = self.messages.as_slice() else {
            return false;
        };
        first.role == "user"
            && first.name.as_deref() == Some(crate::llm::MODEL_APPEND_DELTA_NAME)
            && tail.iter().all(|m| {
                m.role == "user"
                    && matches!(
                        m.name.as_deref(),
                        Some(
                            crate::llm::MODEL_APPEND_DELTA_NAME
                                | crate::llm::MODEL_ATTACHMENT_MESSAGE_NAME
                        )
                    )
            })
    }

    pub fn plain(logical: &[Message], history: &[(String, Message)]) -> Self {
        let end = 2 + history.len();
        let retained = if !history.is_empty()
            && logical
                .get(2..end)
                .is_some_and(|items| items.iter().eq(history.iter().map(|(_, m)| m)))
        {
            (2..end).collect()
        } else {
            Vec::new()
        };
        Self {
            messages: logical.to_vec(),
            retained,
        }
    }

    pub fn interleave(
        &mut self,
        history: &[(String, Message)],
        continuation: &ToolContinuationEnvelope,
        repeats: &HashMap<String, String>,
        encoded_len: usize,
    ) -> Result<(), DynError> {
        if encoded_len <= 2 || !crate::llm::is_delta_envelope(&self.messages[1]) {
            return Ok(());
        }
        let text = segmented_model_text(&self.messages[1]).ok_or("Missing Delta text")?;
        let seed = text
            .parts
            .iter()
            .take_while(|p| p.cache_boundary_after && !p.cache_boundary_candidate_after)
            .count();
        // The wire encoder removes historical TurnEntry blocks and keeps
        // exactly one stable part per remaining fact. Resolve by event ID,
        // never by filename, visible text or an observation's display alias.
        let mut positions = HashMap::new();
        let mut fresh = Vec::new();
        let mut end = seed;
        for fact in &continuation.structured_deltas {
            if fact.kind == PromptCacheDeltaKind::TurnEntry {
                continue;
            }
            end += 1;
            positions.insert(fact.observation_id.as_str(), end);
            if continuation.media.contains_key(&fact.observation_id) {
                fresh.push(&fact.observation_id);
            }
        }
        if seed == 0
            || end > text.parts.len()
            || text.parts[seed..end]
                .iter()
                .any(|p| !p.cache_boundary_candidate_after)
            || text.parts[end..]
                .iter()
                .any(|p| p.cache_boundary_candidate_after)
            || history.len() != self.retained.len()
            || encoded_len != 2 + history.len() + fresh.len()
            || self.messages.get(2..encoded_len).is_none_or(|tail| {
                tail.iter()
                    .any(|m| m.name.as_deref() != Some(crate::llm::MODEL_ATTACHMENT_MESSAGE_NAME))
            })
        {
            return Err("Inconsistent Delta media bindings".into());
        }
        // A retained observation can already be inside a rebased Seed.
        // Put its pixels at the end of that Seed, before all later deltas.
        let suffix = self.messages.split_off(encoded_len);
        let mut media = std::collections::BTreeMap::new();
        let sources = history.iter().map(|(id, _)| id).chain(fresh);
        for (ordinal, (source, image)) in sources.zip(self.messages.drain(2..)).enumerate() {
            let first = repeats.get(source).unwrap_or(source);
            let after = positions.get(first.as_str()).copied().unwrap_or(seed);
            media
                .entry(after)
                .or_insert_with(Vec::new)
                .push((ordinal, image));
        }
        let template = self.messages.pop().expect("checked Delta envelope");
        let mut group = Vec::new();
        let mut mind_prefix = text.mind_prefix;
        for (index, part) in text.parts.into_iter().enumerate() {
            group.push(part);
            let Some(images) = media.remove(&(index + 1)) else {
                continue;
            };
            self.messages.push(fragment(
                &template,
                std::mem::take(&mut group),
                text.prompt_cache_key.clone(),
                std::mem::take(&mut mind_prefix),
            )?);
            for (ordinal, image) in images {
                if let Some(slot) = self.retained.get_mut(ordinal) {
                    *slot = self.messages.len();
                }
                self.messages.push(image);
            }
        }
        if !group.is_empty() {
            self.messages.push(fragment(
                &template,
                group,
                text.prompt_cache_key,
                mind_prefix,
            )?);
        }
        self.messages.extend(suffix);
        Ok(())
    }
}

fn fragment(
    template: &Message,
    parts: Vec<ModelTextPart>,
    prompt_cache_key: Option<String>,
    mind_prefix: bool,
) -> Result<Message, DynError> {
    let mut m = segmented_text_message(
        &template.role,
        SegmentedModelText {
            mind_prefix,
            parts,
            prompt_cache_key,
        },
    )?;
    m.name.clone_from(&template.name);
    Ok(m)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::{
        MODEL_APPEND_DELTA_NAME, MODEL_ATTACHMENT_MESSAGE_NAME, MODEL_DELTA_TAIL_NAME,
    };

    #[test]
    fn final_step_requires_an_unbroken_admitted_projection() {
        let msg = |name: Option<&str>| Message {
            role: "user".into(),
            content: "(tool-step @e7)".into(),
            name: name.map(str::to_owned),
            tool_calls: None,
            tool_call_id: None,
        };
        let mut system = msg(None);
        system.role = "system".into();
        let step = msg(Some(MODEL_APPEND_DELTA_NAME));
        let image = msg(Some(MODEL_ATTACHMENT_MESSAGE_NAME));
        let request = |body: &[Message]| {
            let mut messages = vec![system.clone()];
            messages.extend_from_slice(body);
            PhysicalRequest::plain(&messages, &[]).has_final_step()
        };
        assert!(request(std::slice::from_ref(&step)));
        assert!(request(&[step.clone(), image.clone()]));
        assert!(request(&[step.clone(), image.clone(), step.clone()]));
        assert!(!request(std::slice::from_ref(&image)));
        for suffix in [msg(None), msg(Some(MODEL_DELTA_TAIL_NAME))] {
            assert!(!request(&[step.clone(), image.clone(), suffix.clone()]));
            assert!(!request(&[suffix, image.clone(), step.clone()]));
        }
    }
}
