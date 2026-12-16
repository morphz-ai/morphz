use super::*;

#[derive(Debug, Default)]
pub(in crate::provider) struct StreamAccumulator {
    // Set only by the live transport, not by terminal recovery or replay.
    pub(in crate::provider) chunk_at_ms: Option<i64>,
    pub(in crate::provider) content: String,
    pub(in crate::provider) tools: BTreeMap<usize, StreamingToolCall>,
    pub(in crate::provider) chat_reasoning_content: String,
    pub(in crate::provider) anthropic_blocks: BTreeMap<usize, Value>,
    pub(in crate::provider) anthropic_closed_blocks: BTreeSet<usize>,
    pub(in crate::provider) anthropic_tool_json: BTreeMap<usize, String>,
    pub(in crate::provider) anthropic_invalid_block: Option<String>,
    pub(in crate::provider) anthropic_output_limited: bool,
    pub(in crate::provider) reasoning_active: bool,
    pub(in crate::provider) chat_output_limited: bool,
    pub(in crate::provider) responses_reasoning_items: BTreeMap<usize, Value>,
    pub(in crate::provider) responses_message_items: BTreeMap<usize, Value>,
    pub(in crate::provider) responses_message_final: HashSet<usize>,
    pub(in crate::provider) responses_text_deltas: BTreeMap<(usize, usize), String>,
    pub(in crate::provider) responses_text_final: BTreeMap<(usize, usize), String>,
    pub(in crate::provider) responses_unindexed_text: bool,
    // Preserve supplied half-identities even when a compatible delta omits
    // content_index. Missing metadata must not erase a conflicting output ID.
    pub(in crate::provider) responses_unindexed_text_outputs: BTreeSet<usize>,
    pub(in crate::provider) responses_unindexed_text_final: Option<PartiallyIndexedResponsesText>,
    pub(in crate::provider) gemini_function_calls: BTreeMap<usize, GeminiFunctionCallContinuation>,
    pub(in crate::provider) gemini_native_parts: Vec<Value>,
    pub(in crate::provider) gemini_tool_index: usize,
    pub(in crate::provider) terminal: bool,
    pub(in crate::provider) responses_completed: bool,
    pub(in crate::provider) responses_incomplete_reason: Option<String>,
    pub(in crate::provider) responses_completed_output_tokens: Option<u64>,
    pub(in crate::provider) prompt_tokens: Option<u64>,
    pub(in crate::provider) usage: ModelUsage,
}

#[derive(Debug, Default)]
pub(in crate::provider) struct PartiallyIndexedResponsesText {
    // A missing coordinate never erases one the Provider did supply.
    pub(in crate::provider) text: String,
    pub(in crate::provider) output_index: Option<usize>,
    pub(in crate::provider) content_index: Option<usize>,
}

#[derive(Debug, Default)]
pub(in crate::provider) struct StreamingToolCall {
    pub(in crate::provider) id: String,
    pub(in crate::provider) name: String,
    pub(in crate::provider) arguments: String,
    pub(in crate::provider) announced: bool,
    pub(in crate::provider) completed: bool,
    // In Responses, item_id identifies the output item, while call_id
    // correlates its eventual tool result. They are not interchangeable.
    responses_item_id: Option<String>,
    responses_arguments_final: bool,
    responses_unfinished: bool,
    samples: ArgumentSamples,
}

/// Rate telemetry is independent of argument assembly and usage accounting.
/// Only the first distinct arrival is held back: a gateway can deliver the
/// whole call (even many SSE frames) in a single read, with no timing evidence.
#[derive(Debug, Default)]
struct ArgumentSamples {
    pending_at_ms: Option<i64>,
    has_interval: bool,
    hundredths: u64,
    emitted: u64,
}

impl ArgumentSamples {
    fn observe(&mut self, at_ms: i64, delta: &str, stream: &ModelStreamSender) {
        if delta.is_empty() {
            return;
        }
        if let Some(prev) = self.pending_at_ms {
            if at_ms > prev {
                self.has_interval = true;
                // Coalesce small deltas, but never across a source-second boundary.
                if at_ms / 1000 != prev / 1000 || at_ms - prev >= 120 {
                    self.flush(stream);
                }
            }
        }
        self.pending_at_ms.get_or_insert(at_ms);
        // Match the monitor's UTF-16 estimator. Round cumulative weight,
        // not each individual fragment (often a single character).
        self.hundredths += delta
            .encode_utf16()
            .map(|unit| if unit > 0x2e80 { 72u64 } else { 28 })
            .sum::<u64>();
    }

    fn flush(&mut self, stream: &ModelStreamSender) {
        let Some(sampled_at_ms) = self.pending_at_ms.take() else {
            return;
        };
        if !self.has_interval {
            return;
        }
        let total = (self.hundredths + 50) / 100;
        let estimated_tokens = total - self.emitted;
        if estimated_tokens > 0 {
            let _ = stream.send(ModelStreamEvent::ToolArgumentSample {
                estimated_tokens,
                sampled_at_ms,
            });
            self.emitted = total;
        }
    }
}

pub(in crate::provider) fn append_native_block_string(block: &mut Value, key: &str, delta: &str) {
    let current = block.get(key).and_then(Value::as_str).unwrap_or_default();
    block[key] = Value::String(format!("{current}{delta}"));
}

impl StreamAccumulator {
    pub(in crate::provider) fn begin_reasoning(&mut self, stream: &ModelStreamSender) {
        if !self.reasoning_active {
            self.reasoning_active = true;
            let _ = stream.send(ModelStreamEvent::ReasoningStarted);
        }
    }

    pub(in crate::provider) fn end_reasoning(&mut self, stream: &ModelStreamSender) {
        if self.reasoning_active {
            self.reasoning_active = false;
            let _ = stream.send(ModelStreamEvent::ReasoningCompleted);
        }
    }

    pub(in crate::provider) fn text(&mut self, text: &str, stream: &ModelStreamSender) {
        if text.is_empty() {
            return;
        }
        self.end_reasoning(stream);
        self.content.push_str(text);
        let _ = stream.send(ModelStreamEvent::TextDelta {
            text: text.to_string(),
        });
    }

    pub(in crate::provider) fn reasoning_summary(
        &mut self,
        text: &str,
        stream: &ModelStreamSender,
    ) {
        if text.is_empty() {
            return;
        }
        self.begin_reasoning(stream);
        // Reasoning summaries are deliberately not accumulated into
        // `content`: they are an optional, ephemeral UI aid rather than part
        // of the model's final assistant message.
        let _ = stream.send(ModelStreamEvent::ReasoningSummaryDelta {
            text: text.to_string(),
        });
    }

    pub(in crate::provider) fn tool(
        &mut self,
        protocol: ModelProtocol,
        index: usize,
        id: Option<&str>,
        name: Option<&str>,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        let (started, buffered_arguments) = {
            let tool = self.tools.entry(index).or_default();
            for (known, supplied) in [(&mut tool.id, id), (&mut tool.name, name)] {
                if let Some(value) = supplied.filter(|value| !value.is_empty()) {
                    if !known.is_empty() && known.as_str() != value {
                        return Err(provider_protocol_failure(
                            protocol,
                            format!("conflicting tool identity at index {index}"),
                        ));
                    }
                    if known.is_empty() {
                        known.push_str(value);
                    }
                }
            }

            // OpenAI Chat-compatible endpoints are allowed to split the tool
            // identity across deltas (commonly `id` first and `name` next).
            // Publishing an incomplete ToolCallStarted event is irreversible:
            // the normalized protocol has no later rename event. Delay the
            // announcement until the complete identity is known, and retain
            // any unusually early argument bytes until after that event.
            if !tool.announced && !tool.id.is_empty() && !tool.name.is_empty() {
                tool.announced = true;
                (
                    Some(ModelStreamEvent::ToolCallStarted {
                        index,
                        id: tool.id.clone(),
                        name: tool.name.clone(),
                    }),
                    (!tool.arguments.is_empty()).then(|| tool.arguments.clone()),
                )
            } else {
                (None, None)
            }
        };

        if let Some(started) = started {
            self.end_reasoning(stream);
            let _ = stream.send(started);
        }
        if let Some(delta) = buffered_arguments {
            let _ = stream.send(ModelStreamEvent::ToolArgumentsDelta { index, delta });
        }
        Ok(())
    }

    fn sample_arguments(&mut self, index: usize, delta: &str, stream: &ModelStreamSender) {
        if let (Some(at), Some(tool)) = (self.chunk_at_ms, self.tools.get_mut(&index)) {
            if !tool.completed {
                tool.samples.observe(at, delta, stream);
            }
        }
    }

    pub(in crate::provider) fn arguments(
        &mut self,
        index: usize,
        delta: &str,
        stream: &ModelStreamSender,
    ) {
        if delta.is_empty() {
            return;
        }
        let tool = self.tools.entry(index).or_default();
        tool.arguments.push_str(delta);
        if tool.announced {
            let _ = stream.send(ModelStreamEvent::ToolArgumentsDelta {
                index,
                delta: delta.to_string(),
            });
        }
    }

    pub(in crate::provider) fn complete_tool(&mut self, index: usize, stream: &ModelStreamSender) {
        if let Some(tool) = self.tools.get_mut(&index) {
            if tool.announced && !tool.completed {
                tool.samples.flush(stream);
                tool.completed = true;
                let _ = stream.send(ModelStreamEvent::ToolCallCompleted { index });
            }
        }
    }

    fn responses_tool_item_id(
        &mut self,
        index: usize,
        item_id: Option<&str>,
    ) -> Result<(), ProviderError> {
        if self.responses_message_items.contains_key(&index)
            || self.responses_reasoning_items.contains_key(&index)
        {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                format!("function call replaces a different output item at index {index}"),
            ));
        }
        if let Some(id) = item_id.filter(|id| !id.is_empty()) {
            let tool = self.tools.entry(index).or_default();
            let known = tool.responses_item_id.get_or_insert_with(|| id.to_owned());
            if known.as_str() != id {
                return Err(provider_protocol_failure(
                    ModelProtocol::OpenaiResponses,
                    format!("conflicting function item ID at output index {index}"),
                ));
            }
        }
        Ok(())
    }

    // A terminal may carry bytes absent from the deltas, but it cannot
    // change the published prefix or disagree with an earlier terminal.
    fn responses_tool_arguments(
        &mut self,
        index: usize,
        arguments: &str,
        authoritative: bool,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        let tool = self.tools.entry(index).or_default();
        let conflict = || {
            provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                format!("conflicting function arguments at output index {index}"),
            )
        };
        let suffix = if authoritative {
            arguments
                .strip_prefix(&tool.arguments)
                .ok_or_else(conflict)?
        } else {
            arguments
        };
        if tool.responses_arguments_final && !suffix.is_empty() {
            return Err(conflict());
        }
        tool.responses_arguments_final |= authoritative;
        // A terminal may repair a missing suffix but cannot date its generation.
        if !authoritative {
            self.sample_arguments(index, suffix, stream);
        }
        self.arguments(index, suffix, stream);
        Ok(())
    }

    pub(in crate::provider) fn apply_openai_responses_output_item(
        &mut self,
        index: usize,
        item: &Value,
        authoritative: bool,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        let kind = item.get("type").and_then(Value::as_str);
        if kind != Some("function_call") && self.tools.contains_key(&index) {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                format!("output item replaces a streamed function call at index {index}"),
            ));
        }
        match kind {
            Some("reasoning") => {
                self.responses_reasoning_items.insert(index, item.clone());
            }
            Some("message") => {
                // Responses-compatible gateways may omit text deltas and only
                // expose the complete assistant message in output_item.done or
                // response.completed. Retain the authoritative item so finish
                // can recover that text without duplicating streamed deltas.
                self.responses_message_items.insert(index, item.clone());
                if authoritative {
                    self.responses_message_final.insert(index);
                    let parts = Self::openai_responses_message_text(index, item);
                    self.validate_openai_responses_text_snapshot(&parts, Some(index))?;
                    for (part, text) in parts {
                        self.remember_openai_responses_text(part, &text)?;
                    }
                }
                let _ = stream.send(ModelStreamEvent::ProviderMessageItem {
                    index,
                    id: item.get("id").and_then(Value::as_str).map(str::to_owned),
                    phase: item.get("phase").and_then(Value::as_str).map(str::to_owned),
                    text: authoritative.then(|| {
                        Self::openai_responses_message_text(index, item)
                            .into_values()
                            .collect()
                    }),
                });
            }
            Some("function_call") => {
                self.responses_tool_item_id(index, item.get("id").and_then(Value::as_str))?;
                self.tool(
                    ModelProtocol::OpenaiResponses,
                    index,
                    item.get("call_id").and_then(Value::as_str),
                    item.get("name").and_then(Value::as_str),
                    stream,
                )?;
                if authoritative {
                    // An incomplete item can precede response.incomplete.
                    // Let that native reason win, but never execute it on
                    // an inconsistent outer response.completed.
                    if wire_codecs::responses_tool_unfinished(item) {
                        self.tools.entry(index).or_default().responses_unfinished = true;
                        return Ok(());
                    }
                    if let Some(arguments) = item.get("arguments").and_then(Value::as_str) {
                        self.responses_tool_arguments(index, arguments, true, stream)?;
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub(in crate::provider) fn openai_responses_message_text(
        index: usize,
        item: &Value,
    ) -> BTreeMap<(usize, usize), String> {
        if item.get("type").and_then(Value::as_str) != Some("message") {
            return BTreeMap::new();
        }
        item.get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(content_index, block)| {
                block
                    .get("text")
                    .and_then(Value::as_str)
                    .map(|text| ((index, content_index), text.to_string()))
            })
            .collect()
    }

    pub(in crate::provider) fn validate_openai_responses_text_snapshot(
        &self,
        parts: &BTreeMap<(usize, usize), String>,
        output_index: Option<usize>,
    ) -> Result<(), ProviderError> {
        let included = |part: &(usize, usize)| output_index.is_none_or(|index| part.0 == index);
        if self.responses_text_final.iter().any(|(part, previous)| {
            included(part) && parts.get(part).is_none_or(|text| text != previous)
        }) {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "authoritative text terminals disagree or omit an already completed output/content part",
            ));
        }
        if self.responses_text_deltas.iter().any(|(part, prefix)| {
            included(part) && parts.get(part).is_none_or(|text| !text.starts_with(prefix))
        }) {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "authoritative text rewrites, truncates or omits an already streamed output/content part",
            ));
        }
        if output_index.is_none()
            && !parts
                .values()
                .map(String::as_str)
                .collect::<String>()
                .starts_with(&self.content)
        {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "authoritative text rewrites or truncates the already streamed response",
            ));
        }
        Ok(())
    }

    pub(in crate::provider) fn remember_unindexed_openai_responses_text(
        &mut self,
        text: &str,
        output_index: Option<usize>,
        content_index: Option<usize>,
    ) -> Result<(), ProviderError> {
        if let Some(previous) = &mut self.responses_unindexed_text_final {
            if previous.text != text
                || previous
                    .output_index
                    .zip(output_index)
                    .is_some_and(|(a, b)| a != b)
                || previous
                    .content_index
                    .zip(content_index)
                    .is_some_and(|(a, b)| a != b)
            {
                return Err(provider_protocol_failure(
                    ModelProtocol::OpenaiResponses,
                    "unindexed authoritative text terminals disagree in text or index constraints",
                ));
            }
            // Repeated terminals can add evidence, never erase a supplied
            // half index when a later compatibility frame omits that field.
            previous.output_index = previous.output_index.or(output_index);
            previous.content_index = previous.content_index.or(content_index);
        } else {
            self.responses_unindexed_text_final = Some(PartiallyIndexedResponsesText {
                text: text.to_string(),
                output_index,
                content_index,
            });
        }
        Ok(())
    }

    pub(in crate::provider) fn resolve_unindexed_openai_responses_text(
        &mut self,
    ) -> Result<(), ProviderError> {
        let Some(candidate) = self.responses_unindexed_text_final.take() else {
            return Ok(());
        };
        let known_parts = self
            .responses_text_deltas
            .keys()
            .chain(self.responses_text_final.keys())
            .copied()
            .collect::<BTreeSet<_>>();
        let parts = known_parts
            .iter()
            .filter(|part| {
                candidate.output_index.is_none_or(|index| index == part.0)
                    && candidate.content_index.is_none_or(|index| index == part.1)
            })
            .copied()
            .collect::<Vec<_>>();
        if !known_parts.is_empty() && parts.is_empty() {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "authoritative text index constraints contradict all known output/content parts",
            ));
        }
        if parts.len() != 1 {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "unindexed authoritative text has no unique known output/content part; cannot infer identity",
            ));
        }
        self.remember_openai_responses_text(parts[0], &candidate.text)
    }

    pub(in crate::provider) fn remember_openai_responses_text(
        &mut self,
        part: (usize, usize),
        text: &str,
    ) -> Result<(), ProviderError> {
        if self
            .responses_text_final
            .get(&part)
            .is_some_and(|previous| previous != text)
        {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "authoritative text terminals disagree for one output/content part",
            ));
        }
        if self
            .responses_text_deltas
            .get(&part)
            .is_some_and(|prefix| !text.starts_with(prefix))
        {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "authoritative text rewrites or truncates an already streamed output/content part",
            ));
        }
        self.responses_text_final.insert(part, text.to_string());
        Ok(())
    }

    /// Complete only with bytes explicitly supplied by an authoritative
    /// Provider terminal. Never infer missing punctuation or replace a
    /// conflicting prefix after it has already been published to the caller.
    pub(in crate::provider) fn reconcile_openai_responses_text(
        &mut self,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        if self.responses_text_final.is_empty() {
            return Ok(());
        }
        let mut parts = if self.responses_unindexed_text {
            // Compatibility endpoints can omit delta indices. Their global
            // prefix still must match the terminal's actual ordered text.
            BTreeMap::new()
        } else {
            self.responses_text_deltas.clone()
        };
        parts.extend(self.responses_text_final.clone());
        let complete = parts.into_values().collect::<String>();
        let Some(suffix) = complete.strip_prefix(&self.content) else {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "authoritative text rewrites or truncates the already streamed response",
            ));
        };
        let suffix = suffix.to_string();
        self.text(&suffix, stream);
        Ok(())
    }

    pub(in crate::provider) fn backfill_openai_responses_message_text(
        &mut self,
        stream: &ModelStreamSender,
    ) {
        if !self.content.is_empty() {
            return;
        }
        let content = self
            .responses_message_items
            .values()
            .flat_map(|item| {
                item.get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
            })
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect::<String>();
        self.text(&content, stream);
    }

    /// Some Responses compatibility gateways forward every authoritative
    /// `response.output_item.done` item and then synthesize an error because
    /// the upstream connection ended before `response.completed`. When the
    /// completed output is reasoning-only, it is safe and strictly more
    /// accurate to expose that opaque item as continuation state. Treating the
    /// gateway's missing envelope as a Provider outage discards the progress
    /// and makes provider recovery evaluate the same root turn from scratch.
    ///
    /// FIXME(cliproxyapi): delete this exact error-envelope compatibility path
    /// after the proxy guarantees a native terminal following every forwarded
    /// `response.output_item.done`; retain the regression fixture until that
    /// behavior is verified against the upgraded proxy.
    pub(in crate::provider) fn accept_reasoning_only_missing_terminal(
        &mut self,
        event: &Value,
    ) -> bool {
        let code = event
            .get("code")
            .or_else(|| event.pointer("/error/code"))
            .and_then(Value::as_str);
        let message = event
            .get("message")
            .or_else(|| event.pointer("/error/message"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let missing_terminal_after_done = code == Some("internal_server_error")
            && message.contains("upstream stream closed before a terminal event")
            && message.contains("last event: response.output_item.done");
        if missing_terminal_after_done
            && self.content.trim().is_empty()
            && self.tools.is_empty()
            && !self.responses_reasoning_items.is_empty()
        {
            self.terminal = true;
            return true;
        }
        false
    }

    pub(in crate::provider) fn apply_openai_responses_usage(
        &mut self,
        usage: &Value,
        stream: &ModelStreamSender,
    ) {
        let input_tokens = usage.get("input_tokens").and_then(Value::as_u64);
        let cached_input_tokens = usage
            .pointer("/input_tokens_details/cached_tokens")
            .and_then(Value::as_u64);
        let cache_write_input_tokens = usage
            .pointer("/input_tokens_details/cache_write_tokens")
            .and_then(Value::as_u64);
        self.usage(
            ModelUsage {
                input_tokens,
                uncached_input_tokens: subtract_optional(
                    subtract_optional(input_tokens, cached_input_tokens),
                    cache_write_input_tokens,
                ),
                cached_input_tokens,
                cache_write_input_tokens,
                output_tokens: usage.get("output_tokens").and_then(Value::as_u64),
                reasoning_tokens: usage
                    .pointer("/output_tokens_details/reasoning_tokens")
                    .and_then(Value::as_u64),
                total_tokens: usage.get("total_tokens").and_then(Value::as_u64),
                raw: vec![usage.clone()],
            },
            stream,
        );
    }

    /// Absorb a standards-compliant Responses `incomplete` terminal without
    /// pretending it is either `completed` or `failed`.
    ///
    /// The terminal output and usage are still authoritative progress. Output
    /// items are deliberately not finalized as executable tool calls: an
    /// incomplete response may contain an in-progress function item, and only
    /// a later complete response may authorize its execution.
    pub(in crate::provider) fn apply_openai_responses_incomplete(
        &mut self,
        event: &Value,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        let response = event.get("response").unwrap_or(&Value::Null);
        if let Some(status) = response
            .get("status")
            .and_then(Value::as_str)
            .filter(|status| *status != "incomplete")
        {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                format!("response.incomplete carried status '{status}'"),
            ));
        }
        if let Some(error) = response.get("error").filter(|error| !error.is_null()) {
            return Err(provider_stream_error(
                ModelProtocol::OpenaiResponses,
                &error.to_string(),
            ));
        }

        let reason = response
            .pointer("/incomplete_details/reason")
            .and_then(Value::as_str)
            .unwrap_or("unspecified")
            .to_string();
        for (index, item) in response
            .get("output")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            self.apply_openai_responses_output_item(index, item, false, stream)?;
        }
        self.backfill_openai_responses_message_text(stream);
        if let Some(usage) = response.get("usage") {
            self.apply_openai_responses_usage(usage, stream);
        }
        self.responses_incomplete_reason = Some(reason);
        self.terminal = true;
        Ok(())
    }

    pub(in crate::provider) fn openai_responses_terminal_failure(
        &self,
        kind: &str,
        event: &Value,
    ) -> ProviderError {
        let response = event.get("response").unwrap_or(&Value::Null);
        if let Some(error) = response.get("error").filter(|error| !error.is_null()) {
            return provider_stream_error(ModelProtocol::OpenaiResponses, &error.to_string());
        }
        if kind == "error" {
            let error = event.get("error").unwrap_or(event);
            return provider_stream_error(ModelProtocol::OpenaiResponses, &error.to_string());
        }
        provider_protocol_failure(
            ModelProtocol::OpenaiResponses,
            format!("{kind} terminal without a Provider error object"),
        )
    }

    pub(in crate::provider) fn usage(&mut self, usage: ModelUsage, stream: &ModelStreamSender) {
        if let Some(input_tokens) = usage.input_tokens {
            self.prompt_tokens = Some(input_tokens);
        }
        if usage.has_usage() {
            self.usage.merge_from(&usage);
            let _ = stream.send(ModelStreamEvent::Usage { usage });
        }
    }

    pub(in crate::provider) fn apply(
        &mut self,
        protocol: ModelProtocol,
        event: Value,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        // A successful HTTP status does not rule out a provider error in
        // the body. Gate data-only SSE errors before a later [DONE] or
        // native terminal can promote the prefix to a successful response.
        if let Some(error) = event.get("error").filter(|error| !error.is_null()) {
            if protocol == ModelProtocol::OpenaiResponses
                && self.accept_reasoning_only_missing_terminal(&event)
            {
                return Ok(());
            }
            return Err(provider_stream_error(protocol, &error.to_string()));
        }
        match protocol {
            ModelProtocol::OpenaiChat => self.apply_openai_chat(event, stream),
            ModelProtocol::OpenaiResponses => self.apply_openai_responses(event, stream),
            ModelProtocol::AnthropicMessages => self.apply_anthropic(event, stream),
            ModelProtocol::GeminiContent => self.apply_gemini(event, stream),
        }
    }

    pub(in crate::provider) fn apply_openai_chat(
        &mut self,
        event: Value,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        if let Some(usage) = event.get("usage") {
            let input_tokens = usage.get("prompt_tokens").and_then(Value::as_u64);
            let cached_input_tokens = usage
                .pointer("/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_u64);
            self.usage(
                ModelUsage {
                    input_tokens,
                    uncached_input_tokens: subtract_optional(input_tokens, cached_input_tokens),
                    cached_input_tokens,
                    output_tokens: usage.get("completion_tokens").and_then(Value::as_u64),
                    reasoning_tokens: usage
                        .pointer("/completion_tokens_details/reasoning_tokens")
                        .and_then(Value::as_u64),
                    total_tokens: usage.get("total_tokens").and_then(Value::as_u64),
                    raw: vec![usage.clone()],
                    ..ModelUsage::default()
                },
                stream,
            );
        }
        let Some(choice) = event
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|v| v.first())
        else {
            return Ok(());
        };
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            match reason {
                "stop" | "tool_calls" | "function_call" => self.terminal = true,
                "length" => {
                    // The final chunk can carry more delta bytes, and a usage
                    // chunk may follow it. Drain both before reporting the
                    // resumable physical boundary; never complete its tools.
                    self.terminal = true;
                    self.chat_output_limited = true;
                }
                "content_filter" => {
                    return Err(provider_safety_refusal(
                        ModelProtocol::OpenaiChat,
                        "finish_reason=content_filter",
                    ));
                }
                _ => return Err(format!("OpenAI Chat stream did not complete: {reason}").into()),
            }
        }
        let delta = choice.get("delta").unwrap_or(&Value::Null);
        if let Some(reasoning_content) = delta.get("reasoning_content").and_then(Value::as_str) {
            // DeepSeek Chat continuation requires this exact Provider-authored
            // value on the assistant tool-call message. It is deliberately
            // kept out of both public text and reasoning-summary UI events.
            self.chat_reasoning_content.push_str(reasoning_content);
            if !reasoning_content.is_empty() {
                self.begin_reasoning(stream);
            }
        }
        if let Some(text) = delta.get("content").and_then(Value::as_str) {
            self.text(text, stream);
        }
        for call in delta
            .get("tool_calls")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let index = call.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
            self.tool(
                ModelProtocol::OpenaiChat,
                index,
                call.get("id").and_then(Value::as_str),
                call.pointer("/function/name").and_then(Value::as_str),
                stream,
            )?;
            if let Some(arguments) = call.pointer("/function/arguments").and_then(Value::as_str) {
                self.sample_arguments(index, arguments, stream);
                self.arguments(index, arguments, stream);
            }
        }
        Ok(())
    }

    pub(in crate::provider) fn apply_openai_responses(
        &mut self,
        event: Value,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if self.responses_completed
            && matches!(
                kind,
                "response.output_item.added"
                    | "response.output_item.done"
                    | "response.function_call_arguments.delta"
                    | "response.function_call_arguments.done"
            )
        {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "received output item or function arguments after response.completed",
            ));
        }
        match kind {
            "response.output_text.delta" => {
                if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                    if let (Some(output_index), Some(content_index)) = (
                        event.get("output_index").and_then(Value::as_u64),
                        event.get("content_index").and_then(Value::as_u64),
                    ) {
                        let part = (output_index as usize, content_index as usize);
                        let prefix = self.responses_text_deltas.entry(part).or_default();
                        prefix.push_str(delta);
                        if self
                            .responses_text_final
                            .get(&part)
                            .is_some_and(|text| !text.starts_with(prefix.as_str()))
                        {
                            return Err(provider_protocol_failure(
                                ModelProtocol::OpenaiResponses,
                                "text delta conflicts with its authoritative output/content part",
                            ));
                        }
                        let _ = stream.send(ModelStreamEvent::ProviderMessageDelta {
                            index: output_index as usize,
                            content_index: content_index as usize,
                            text: delta.to_string(),
                        });
                    } else {
                        self.responses_unindexed_text = true;
                        if let Some(index) = event.get("output_index").and_then(Value::as_u64) {
                            self.responses_unindexed_text_outputs.insert(index as usize);
                        }
                    }
                    self.text(delta, stream);
                }
            }
            "response.output_text.done" => {
                if let Some(text) = event.get("text").and_then(Value::as_str) {
                    if let (Some(output_index), Some(content_index)) = (
                        event.get("output_index").and_then(Value::as_u64),
                        event.get("content_index").and_then(Value::as_u64),
                    ) {
                        self.remember_openai_responses_text(
                            (output_index as usize, content_index as usize),
                            text,
                        )?;
                    } else {
                        self.remember_unindexed_openai_responses_text(
                            text,
                            event
                                .get("output_index")
                                .and_then(Value::as_u64)
                                .map(|index| index as usize),
                            event
                                .get("content_index")
                                .and_then(Value::as_u64)
                                .map(|index| index as usize),
                        )?;
                    }
                }
            }
            "response.reasoning_text.delta" => {
                if event
                    .get("delta")
                    .and_then(Value::as_str)
                    .is_some_and(|text| !text.is_empty())
                {
                    // Raw reasoning remains in the Provider's continuation
                    // item. Only the observed phase crosses into presentation.
                    self.begin_reasoning(stream);
                }
            }
            "response.reasoning_text.done" => self.end_reasoning(stream),
            "response.reasoning_summary_text.delta" => {
                if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                    self.reasoning_summary(delta, stream);
                }
            }
            "response.reasoning_summary_text.done" => {
                self.end_reasoning(stream);
                let _ = stream.send(ModelStreamEvent::ReasoningSummaryCompleted);
            }
            "response.output_item.added" => {
                let item = event.get("item").unwrap_or(&Value::Null);
                let index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                self.apply_openai_responses_output_item(index, item, false, stream)?;
            }
            "response.function_call_arguments.delta" | "response.function_call_arguments.done" => {
                let index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                self.responses_tool_item_id(index, event.get("item_id").and_then(Value::as_str))?;
                let done = kind == "response.function_call_arguments.done";
                let key = if done { "arguments" } else { "delta" };
                if let Some(value) = event.get(key).and_then(Value::as_str) {
                    self.responses_tool_arguments(index, value, done, stream)?;
                }
            }
            "response.output_item.done" => {
                let item = event.get("item").unwrap_or(&Value::Null);
                if item.get("type").and_then(Value::as_str) == Some("message")
                    && event.get("output_index").and_then(Value::as_u64).is_none()
                {
                    let parts = item
                        .get("content")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .enumerate()
                        .filter_map(|(index, block)| {
                            block
                                .get("text")
                                .and_then(Value::as_str)
                                .map(|text| (index, text))
                        })
                        .collect::<Vec<_>>();
                    if parts.len() != 1 {
                        return Err(provider_protocol_failure(
                            ModelProtocol::OpenaiResponses,
                            "unindexed message terminal has no unique text part; cannot infer identity",
                        ));
                    }
                    self.remember_unindexed_openai_responses_text(
                        parts[0].1,
                        None,
                        Some(parts[0].0),
                    )?;
                    return Ok(());
                }
                let index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                // The done item is authoritative and can add complete text,
                // tool arguments, or opaque reasoning fields absent from the
                // corresponding added event.
                self.apply_openai_responses_output_item(index, item, true, stream)?;
            }
            "response.completed" => {
                let response = event.get("response").unwrap_or(&Value::Null);
                if openai_responses_has_explicit_refusal(response) {
                    return Err(provider_safety_refusal(
                        ModelProtocol::OpenaiResponses,
                        "response.completed carried an explicit refusal terminal",
                    ));
                }
                if let Some(status) = response
                    .get("status")
                    .and_then(Value::as_str)
                    .filter(|status| *status != "completed")
                {
                    if let Some(error) = response.get("error").filter(|value| !value.is_null()) {
                        return Err(provider_stream_error(
                            ModelProtocol::OpenaiResponses,
                            &error.to_string(),
                        ));
                    }
                    return Err(provider_protocol_failure(
                        ModelProtocol::OpenaiResponses,
                        format!("response.completed carried non-completed status '{status}'"),
                    ));
                }
                if let Some(error) = response.get("error").filter(|value| !value.is_null()) {
                    return Err(provider_stream_error(
                        ModelProtocol::OpenaiResponses,
                        &error.to_string(),
                    ));
                }
                if let Some(details) = response
                    .get("incomplete_details")
                    .filter(|value| !value.is_null())
                {
                    return Err(provider_protocol_failure(
                        ModelProtocol::OpenaiResponses,
                        format!("response.completed carried incomplete_details: {details}"),
                    ));
                }
                if let Some(output) = event.pointer("/response/output").and_then(Value::as_array) {
                    // Consistent duplicate terminals are idempotent. They
                    // cannot introduce work absent from the first terminal.
                    if self.responses_completed
                        && output.iter().enumerate().any(|(index, item)| {
                            item.get("type").and_then(Value::as_str) == Some("function_call")
                                && !self.tools.contains_key(&index)
                        })
                    {
                        return Err(provider_protocol_failure(
                            ModelProtocol::OpenaiResponses,
                            "repeated response.completed introduces another function call",
                        ));
                    }
                    if self.tools.keys().any(|&index| {
                        output
                            .get(index)
                            .and_then(|item| item.get("type"))
                            .and_then(Value::as_str)
                            != Some("function_call")
                    }) {
                        return Err(provider_protocol_failure(
                            ModelProtocol::OpenaiResponses,
                            "completed output omits or replaces a streamed function call",
                        ));
                    }
                    let parts = output
                        .iter()
                        .enumerate()
                        .flat_map(|(index, item)| Self::openai_responses_message_text(index, item))
                        .collect::<BTreeMap<_, _>>();
                    self.validate_openai_responses_text_snapshot(&parts, None)?;
                }
                for (index, item) in event
                    .pointer("/response/output")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .enumerate()
                {
                    self.apply_openai_responses_output_item(index, item, true, stream)?;
                }
                self.resolve_unindexed_openai_responses_text()?;
                self.reconcile_openai_responses_text(stream)?;
                for tool in self.tools.values_mut() {
                    tool.responses_arguments_final = true;
                }
                self.responses_completed = true;
                self.terminal = true;
                if let Some(usage) = event.pointer("/response/usage") {
                    self.responses_completed_output_tokens =
                        usage.get("output_tokens").and_then(Value::as_u64);
                    self.apply_openai_responses_usage(usage, stream);
                }
            }
            "response.incomplete" => {
                self.apply_openai_responses_incomplete(&event, stream)?;
            }
            "error" if self.accept_reasoning_only_missing_terminal(&event) => {}
            "response.failed" | "error" => {
                return Err(self.openai_responses_terminal_failure(kind, &event));
            }
            _ => {}
        }
        Ok(())
    }

    pub(in crate::provider) fn apply_anthropic(
        &mut self,
        event: Value,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        match kind {
            "message_start" => {
                let usage = event.pointer("/message/usage").unwrap_or(&Value::Null);
                self.usage(anthropic_usage(usage), stream);
            }
            "content_block_start" => {
                let index = event.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let block = event.get("content_block").unwrap_or(&Value::Null);
                if block.is_object() {
                    self.anthropic_blocks.insert(index, block.clone());
                    self.anthropic_closed_blocks.remove(&index);
                }
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(text) = block.get("text").and_then(Value::as_str) {
                            self.text(text, stream);
                        }
                    }
                    Some("tool_use") => {
                        self.tool(
                            ModelProtocol::AnthropicMessages,
                            index,
                            block.get("id").and_then(Value::as_str),
                            block.get("name").and_then(Value::as_str),
                            stream,
                        )?;
                    }
                    Some("thinking") => {
                        if let Some(thinking) = block.get("thinking").and_then(Value::as_str) {
                            self.reasoning_summary(thinking, stream);
                        }
                    }
                    _ => {}
                }
            }
            "content_block_delta" => {
                let index = event.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let delta = event.get("delta").unwrap_or(&Value::Null);
                match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => {
                        if let Some(text) = delta.get("text").and_then(Value::as_str) {
                            if let Some(block) = self.anthropic_blocks.get_mut(&index) {
                                append_native_block_string(block, "text", text);
                            }
                            self.text(text, stream);
                        }
                    }
                    Some("input_json_delta") => {
                        if let Some(arguments) = delta.get("partial_json").and_then(Value::as_str) {
                            self.sample_arguments(index, arguments, stream);
                            let buffered = self.anthropic_tool_json.entry(index).or_default();
                            buffered.push_str(arguments);
                            if let Some(tool) = self.tools.get(&index) {
                                if !tool.arguments.is_empty() {
                                    self.arguments(index, arguments, stream);
                                } else if !arguments.trim().is_empty() {
                                    let first = buffered.clone();
                                    self.arguments(index, &first, stream);
                                }
                            }
                        }
                    }
                    Some("thinking_delta") => {
                        if let Some(thinking) = delta.get("thinking").and_then(Value::as_str) {
                            if let Some(block) = self.anthropic_blocks.get_mut(&index) {
                                append_native_block_string(block, "thinking", thinking);
                            }
                            self.reasoning_summary(thinking, stream);
                        }
                    }
                    Some("signature_delta") => {
                        if let Some(signature) = delta.get("signature").and_then(Value::as_str) {
                            if let Some(block) = self.anthropic_blocks.get_mut(&index) {
                                append_native_block_string(block, "signature", signature);
                            }
                        }
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                let index = event.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                self.close_anthropic_block(index, stream);
            }
            "message_delta" => {
                match event.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    Some("max_tokens") => self.anthropic_output_limited = true,
                    Some("refusal") => {
                        return Err(provider_safety_refusal(
                            ModelProtocol::AnthropicMessages,
                            "message_delta.stop_reason=refusal",
                        ));
                    }
                    _ => {}
                }
                let usage = event.pointer("/usage").unwrap_or(&Value::Null);
                self.usage(
                    ModelUsage {
                        output_tokens: usage.get("output_tokens").and_then(Value::as_u64),
                        raw: vec![usage.clone()],
                        ..ModelUsage::default()
                    },
                    stream,
                );
            }
            "message_stop" => self.terminal = true,
            "error" => return Err(format!("Anthropic stream failed: {event}").into()),
            _ => {}
        }
        Ok(())
    }

    pub(in crate::provider) fn close_anthropic_block(
        &mut self,
        index: usize,
        stream: &ModelStreamSender,
    ) {
        let deltas = self.anthropic_tool_json.remove(&index);
        let Some(block) = self.anthropic_blocks.get_mut(&index) else {
            return;
        };
        let kind = block.get("type").and_then(Value::as_str);
        if matches!(kind, Some("tool_use" | "server_tool_use")) {
            let arguments = deltas.as_deref().filter(|value| !value.trim().is_empty());
            let input = match arguments {
                Some(arguments) => serde_json::from_str::<Value>(arguments).ok(),
                None => Some(block.get("input").cloned().unwrap_or_else(|| json!({}))),
            };
            let Some(input) = input.filter(Value::is_object) else {
                // Fine-grained streaming can close a truncated JSON block
                // before reporting max_tokens. Never make that a valid call;
                // its terminal stop reason decides incomplete vs malformed.
                self.anthropic_invalid_block.get_or_insert_with(|| {
                    format!("tool input in content block {index} is not a complete JSON object")
                });
                return;
            };
            let initial_input =
                (kind == Some("tool_use") && arguments.is_none()).then(|| input.to_string());
            block["input"] = input;
            if let Some(initial_input) = initial_input {
                // No nonblank deltas: initial input is authoritative for both
                // the normalized tool event and the continuation block.
                self.arguments(index, &initial_input, stream);
            }
        } else if kind == Some("thinking") {
            self.end_reasoning(stream);
            let _ = stream.send(ModelStreamEvent::ReasoningSummaryCompleted);
        }
        self.anthropic_closed_blocks.insert(index);
        self.complete_tool(index, stream);
    }

    pub(in crate::provider) fn emit_anthropic_output_limit_state(
        &self,
        stream: &ModelStreamSender,
    ) {
        // Replay only the intact prefix. In particular, never replay an
        // open block, unsigned thinking, or a client/server tool call with
        // no committed result, even if that call's input was complete.
        let blocks = self
            .anthropic_blocks
            .iter()
            .take_while(|(index, block)| {
                self.anthropic_closed_blocks.contains(index)
                    && (anthropic_signed_thinking(block)
                        || block.get("type").and_then(Value::as_str) == Some("text"))
            })
            .map(|(_, block)| block.clone())
            .collect::<Vec<_>>();
        if blocks.iter().any(anthropic_signed_thinking) {
            let _ = stream.send(ModelStreamEvent::ProviderContinuation {
                continuation: ProviderContinuation::AnthropicMessages { blocks },
            });
        }
    }

    pub(in crate::provider) fn apply_gemini(
        &mut self,
        event: Value,
        stream: &ModelStreamSender,
    ) -> Result<(), ProviderError> {
        if let Some(usage) = event.get("usageMetadata") {
            self.usage(
                ModelUsage {
                    input_tokens: usage.get("promptTokenCount").and_then(Value::as_u64),
                    cached_input_tokens: usage
                        .get("cachedContentTokenCount")
                        .and_then(Value::as_u64),
                    uncached_input_tokens: subtract_optional(
                        usage.get("promptTokenCount").and_then(Value::as_u64),
                        usage.get("cachedContentTokenCount").and_then(Value::as_u64),
                    ),
                    output_tokens: usage.get("candidatesTokenCount").and_then(Value::as_u64),
                    reasoning_tokens: usage.get("thoughtsTokenCount").and_then(Value::as_u64),
                    total_tokens: usage.get("totalTokenCount").and_then(Value::as_u64),
                    raw: vec![usage.clone()],
                    ..ModelUsage::default()
                },
                stream,
            );
        }
        if let Err(error) = gemini_finish_failure(&event) {
            // Gemini can put the last visible text in the MAX_TOKENS event
            // itself. Preserve that prefix for continuation, never a partial
            // tool call, thought or blocked candidate.
            if error
                .downcast_ref::<ModelFailure>()
                .is_some_and(|failure| failure.kind == ModelFailureKind::OutputLimit)
            {
                for part in event
                    .pointer("/candidates/0/content/parts")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    if part.get("thought").and_then(Value::as_bool) != Some(true) {
                        if let Some(text) = part.get("text").and_then(Value::as_str) {
                            self.text(text, stream);
                        }
                    }
                }
            }
            return Err(error);
        }
        let Some(candidate) = event
            .get("candidates")
            .and_then(Value::as_array)
            .and_then(|v| v.first())
        else {
            return Ok(());
        };
        let finish = candidate.get("finishReason").and_then(Value::as_str);
        if finish == Some("STOP") {
            self.terminal = true;
        }
        for part in candidate
            .pointer("/content/parts")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            // Drop only empty plain deltas. A signed empty Part (including
            // a terminal one), or any Part with other metadata, is evidence.
            let empty_text_delta = part.as_object().is_some_and(|object| {
                object.get("text").and_then(Value::as_str) == Some("")
                    && object.iter().all(|(key, value)| {
                        key == "text" || (key == "thought" && value.is_boolean())
                    })
            });
            if !empty_text_delta {
                self.gemini_native_parts.push(part.clone());
            }
            // Gemini may stream internal reasoning as a normal-looking text
            // part marked with `thought: true`. It is protocol metadata, not
            // assistant-visible content, and must never reach the user-facing
            // text channel. A sibling `thoughtSignature` is intentionally not
            // interpreted as text either.
            if part.get("thought").and_then(Value::as_bool) != Some(true) {
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    self.text(text, stream);
                }
            }
            if let Some(call) = part.get("functionCall") {
                let index = self.gemini_tool_index;
                self.gemini_tool_index += 1;
                let id = call
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("gemini-call-{index}"));
                self.gemini_function_calls.insert(
                    index,
                    GeminiFunctionCallContinuation {
                        tool_call_id: id.clone(),
                        function_call: call.clone(),
                        thought_signature: part
                            .get("thoughtSignature")
                            .or_else(|| part.get("thought_signature"))
                            .and_then(Value::as_str)
                            .filter(|signature| !signature.is_empty())
                            .map(str::to_string),
                    },
                );
                self.tool(
                    ModelProtocol::GeminiContent,
                    index,
                    Some(&id),
                    call.get("name").and_then(Value::as_str),
                    stream,
                )?;
                let arguments = serde_json::to_string(call.get("args").unwrap_or(&json!({})))?;
                self.arguments(index, &arguments, stream);
                self.complete_tool(index, stream);
            }
        }
        Ok(())
    }

    pub(in crate::provider) fn finish(
        mut self,
        stream: &ModelStreamSender,
    ) -> Result<Response, ProviderError> {
        if !self.terminal {
            return Err("Provider stream disconnected before the protocol terminal event".into());
        }
        if self.anthropic_output_limited {
            self.emit_anthropic_output_limit_state(stream);
            return Err(provider_incomplete_response(
                ModelProtocol::AnthropicMessages,
                "max_tokens",
            ));
        }
        if let Some(error) = self.anthropic_invalid_block.take() {
            return Err(provider_protocol_failure(
                ModelProtocol::AnthropicMessages,
                error,
            ));
        }
        if (!self.tools.is_empty()
            || self
                .anthropic_blocks
                .values()
                .any(anthropic_signed_thinking))
            && self.anthropic_blocks.len() != self.anthropic_closed_blocks.len()
        {
            return Err(provider_protocol_failure(
                ModelProtocol::AnthropicMessages,
                "message_stop arrived before all native content blocks were closed",
            ));
        }
        if self.chat_output_limited {
            if !self.chat_reasoning_content.is_empty() {
                let _ = stream.send(ModelStreamEvent::ProviderContinuation {
                    continuation: ProviderContinuation::OpenaiChat {
                        reasoning_content: self.chat_reasoning_content,
                    },
                });
            }
            return Err(provider_incomplete_response(
                ModelProtocol::OpenaiChat,
                "length",
            ));
        }
        if let Some(reason) = self.responses_incomplete_reason.take() {
            if !self.responses_reasoning_items.is_empty() {
                let _ = stream.send(ModelStreamEvent::ProviderContinuation {
                    continuation: ProviderContinuation::OpenaiResponses {
                        reasoning_items: self.responses_reasoning_items.values().cloned().collect(),
                    },
                });
            }
            return Err(provider_incomplete_response(
                ModelProtocol::OpenaiResponses,
                &reason,
            ));
        }
        if self.responses_completed
            && self.responses_completed_output_tokens == Some(0)
            && self.content.trim().is_empty()
            && self.tools.is_empty()
            && self.responses_reasoning_items.is_empty()
        {
            return Err(provider_empty_response(
                ModelProtocol::OpenaiResponses,
                "response.completed reported output_tokens=0 without text, tool calls, or resumable reasoning state",
            ));
        }
        // Some compatible endpoints send indexed deltas/text.done but omit
        // message items. The native response terminal still closes those exact
        // indexed text parts. Preserve the last supplied phase, never infer it
        // from prose/JSON syntax; do not synthesize a native item identity.
        let mut message_parts = self.responses_text_deltas.clone();
        message_parts.extend(self.responses_text_final.clone());
        let mut messages = BTreeMap::<usize, String>::new();
        for ((index, _), text) in message_parts {
            messages.entry(index).or_default().push_str(&text);
        }
        if self.responses_completed
            && self.responses_unindexed_text
            && !self.content.is_empty()
            && messages.is_empty()
            && self.responses_message_final.is_empty()
            && !self.responses_message_items.is_empty()
        {
            // A completed response can carry one announced message followed
            // by unindexed ordinary text deltas, with no repeated output
            // array. Those exact bytes belong to the sole announced message;
            // the response terminal closes it just as it closes indexed
            // deltas below. Do not invent an index, ID, phase or punctuation,
            // and never correlate multiple messages or a conflicting hint.
            let mut items = self.responses_message_items.iter();
            let (&index, item) = items.next().expect("nonempty message inventory");
            if items.next().is_some()
                || self
                    .responses_unindexed_text_outputs
                    .iter()
                    .any(|hint| *hint != index)
            {
                return Err(provider_protocol_failure(
                    ModelProtocol::OpenaiResponses,
                    "unindexed text cannot be assigned to one authoritative announced message: ambiguous or conflicting output identities",
                ));
            }
            let announced_text = Self::openai_responses_message_text(index, item)
                .into_values()
                .collect::<String>();
            if !self.content.starts_with(&announced_text) {
                return Err(provider_protocol_failure(
                    ModelProtocol::OpenaiResponses,
                    "completed unindexed text conflicts with its announced message prefix",
                ));
            }
            messages.insert(index, self.content.clone());
        }
        for (index, text) in messages {
            if self.responses_message_final.contains(&index) {
                continue;
            }
            let item = self.responses_message_items.get(&index);
            let _ = stream.send(ModelStreamEvent::ProviderMessageItem {
                index,
                id: item
                    .and_then(|item| item.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                phase: item
                    .and_then(|item| item.get("phase"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                text: Some(text),
            });
        }
        // Keep previews immediate, but close Responses tools only after
        // the native terminal: a done item alone can still be followed by
        // response.incomplete, an error, or a contradictory snapshot.
        if self.responses_completed && self.tools.values().any(|tool| tool.responses_unfinished) {
            return Err(provider_protocol_failure(
                ModelProtocol::OpenaiResponses,
                "completed response contains an unfinished function call",
            ));
        }
        let indices = self.tools.keys().copied().collect::<Vec<_>>();
        for index in indices {
            // Some compatible endpoints provide only the item ID. Wait
            // until a later call_id is impossible before using it as such.
            if self.responses_completed && self.tools[&index].id.is_empty() {
                let id = self.tools[&index].responses_item_id.clone();
                self.tool(
                    ModelProtocol::OpenaiResponses,
                    index,
                    id.as_deref(),
                    None,
                    stream,
                )?;
            }
            self.complete_tool(index, stream);
        }
        let tool_calls: Vec<ToolCallRepr> = self
            .tools
            .into_values()
            .map(|tool| ToolCallRepr {
                id: tool.id,
                r#type: "function".to_string(),
                func_name: tool.name,
                arguments: if tool.arguments.is_empty() {
                    "{}".to_string()
                } else {
                    tool.arguments
                },
            })
            .collect();
        let provider_continuation = if !self.chat_reasoning_content.is_empty() {
            Some(ProviderContinuation::OpenaiChat {
                reasoning_content: self.chat_reasoning_content,
            })
        } else if !self.responses_reasoning_items.is_empty() {
            Some(ProviderContinuation::OpenaiResponses {
                reasoning_items: self.responses_reasoning_items.into_values().collect(),
            })
        } else if !self.anthropic_blocks.is_empty()
            && (!tool_calls.is_empty()
                || self
                    .anthropic_blocks
                    .values()
                    .any(anthropic_signed_thinking))
        {
            Some(ProviderContinuation::AnthropicMessages {
                blocks: self.anthropic_blocks.into_values().collect(),
            })
        } else if self.gemini_native_parts.iter().any(|part| {
            part.get("thoughtSignature")
                .or_else(|| part.get("thought_signature"))
                .and_then(Value::as_str)
                .is_some_and(|signature| !signature.is_empty())
        }) {
            Some(ProviderContinuation::GeminiContent {
                function_calls: self.gemini_function_calls.into_values().collect(),
                parts: self.gemini_native_parts,
            })
        } else {
            None
        };
        if let Some(continuation) = provider_continuation {
            let _ = stream.send(ModelStreamEvent::ProviderContinuation { continuation });
        }
        ensure_nonempty(Response {
            content: self.content,
            tool_calls,
        })
    }
}

pub(in crate::provider) fn take_sse_frame(bytes: &[u8]) -> Option<(Vec<u8>, usize)> {
    let lf = bytes.windows(2).position(|window| window == b"\n\n");
    let crlf = bytes.windows(4).position(|window| window == b"\r\n\r\n");
    match (lf, crlf) {
        (Some(left), Some(right)) if left <= right => Some((bytes[..left].to_vec(), left + 2)),
        (Some(_), Some(right)) => Some((bytes[..right].to_vec(), right + 4)),
        (Some(index), None) => Some((bytes[..index].to_vec(), index + 2)),
        (None, Some(index)) => Some((bytes[..index].to_vec(), index + 4)),
        (None, None) => None,
    }
}

#[cfg(test)]
pub(in crate::provider) fn sse_data(frame: &[u8]) -> Result<Option<String>, ProviderError> {
    Ok(parse_sse_frame(frame)?.data)
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::provider) struct ParsedSseFrame {
    pub(in crate::provider) event: Option<String>,
    pub(in crate::provider) data: Option<String>,
}

pub(in crate::provider) fn parse_sse_frame(frame: &[u8]) -> Result<ParsedSseFrame, ProviderError> {
    let text = std::str::from_utf8(frame)?;
    let mut event = None;
    let mut data = Vec::new();
    for line in text.lines().map(|line| line.trim_end_matches('\r')) {
        if let Some(value) = line.strip_prefix("event:") {
            let value = value.strip_prefix(' ').unwrap_or(value).trim();
            if !value.is_empty() {
                event = Some(value.to_string());
            }
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push(value.strip_prefix(' ').unwrap_or(value));
        }
    }
    Ok(ParsedSseFrame {
        event,
        data: (!data.is_empty()).then(|| data.join("\n")),
    })
}
