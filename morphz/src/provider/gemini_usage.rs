//! Gemini reports cumulative snapshots, sometimes split across streaming
//! events. Candidate generation excludes thoughts; Morphz output includes them.
use crate::llm::ModelUsage;
use serde_json::Value;

#[derive(Debug, Default)]
pub(crate) struct GeminiUsage {
    input: Option<u64>,
    cached: Option<u64>,
    candidates: Option<u64>,
    thoughts: Option<u64>,
    total: Option<u64>,
}

impl GeminiUsage {
    fn observe(&mut self, meta: &Value) {
        for (field, current) in [
            ("promptTokenCount", &mut self.input),
            ("cachedContentTokenCount", &mut self.cached),
            ("candidatesTokenCount", &mut self.candidates),
            ("thoughtsTokenCount", &mut self.thoughts),
            ("totalTokenCount", &mut self.total),
        ] {
            if let Some(n) = meta.get(field).and_then(Value::as_u64) {
                *current = Some(n);
            }
        }
    }

    fn project(&self, usage: &mut ModelUsage) {
        usage.input_tokens = self.input;
        usage.cached_input_tokens = self.cached;
        usage.uncached_input_tokens = self
            .input
            .zip(self.cached)
            .and_then(|(i, c)| i.checked_sub(c));
        usage.reasoning_tokens = self.thoughts;
        usage.output_tokens = match (self.candidates, self.thoughts) {
            (None, None) => None,
            (a, b) => Some(a.unwrap_or(0).saturating_add(b.unwrap_or(0))),
        };
        usage.total_tokens = self.total.or_else(|| {
            self.input
                .zip(usage.output_tokens)
                .map(|(i, o)| i.saturating_add(o))
        });
    }

    pub(super) fn update(&mut self, meta: &Value) -> ModelUsage {
        self.observe(meta);
        let mut usage = ModelUsage::default();
        self.project(&mut usage);
        usage.raw.push(meta.clone());
        usage
    }

    // Re-project only provider counters from this one event. No history
    // rewrite, repricing of recorded charges or second addition of thoughts.
    pub(crate) fn project_record(usage: &mut ModelUsage) {
        let mut counters = Self::default();
        for meta in &usage.raw {
            counters.observe(meta);
        }
        if counters.input.is_some() || counters.candidates.is_some() || counters.thoughts.is_some()
        {
            counters.project(usage);
        }
    }
}
