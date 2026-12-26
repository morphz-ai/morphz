use crate::event::Event;
use crate::llm::ToolDefinition;
use crate::memory::ExecutionRetrySafety;
use crate::orchestrator::context::{
    context_tx_parameter_description, context_tx_tool_description, ContextEngine,
    ContextRecallService, ContextTransactionAttribution, FrameRecallDirection, FrameRecallRequest,
    ModelTransactionScope, RecallSearchRequest,
};
use crate::tool::{
    Tool, ToolExecutionClass, CURRENT_CAUSAL_ROUTE, CURRENT_CONTEXT_ID,
    CURRENT_CONTEXT_VIEW_MANIFEST, CURRENT_PRINCIPAL_ID, CURRENT_SESSION_ID,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use std::collections::BTreeSet;
use std::sync::Arc;

pub struct ContextTxTool {
    context_engine: Arc<ContextEngine>,
}

impl ContextTxTool {
    pub fn new(context_engine: Arc<ContextEngine>) -> Self {
        Self { context_engine }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ContextTxArgs {
    transaction: String,
}

#[async_trait::async_trait]
impl Tool for ContextTxTool {
    fn name(&self) -> &str {
        "context_tx"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "context_tx".to_string(),
            description: context_tx_tool_description(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "transaction": {
                        "type": "string",
                        "description": context_tx_parameter_description()
                    }
                },
                "required": ["transaction"],
                "additionalProperties": false
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: ContextTxArgs = serde_json::from_str(arguments)?;
        let session_id = CURRENT_SESSION_ID
            .try_with(Clone::clone)
            .map_err(|_| "context_tx is missing the Runtime-injected active session")?;
        let context_id = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .map_err(|_| "context_tx is missing the Runtime-injected cognitive context")?;
        // Embedded callers may execute directly, outside the Runtime's tool
        // scope. A scoped model call must never recover with an empty View.
        let view_manifest = match CURRENT_CONTEXT_VIEW_MANIFEST.try_with(Clone::clone) {
            Ok(Some(manifest)) => {
                manifest.validate_for_context(&context_id)?;
                Some(manifest)
            }
            Ok(None) => {
                return Err("context_tx has no Runtime-injected Context View manifest".into())
            }
            Err(_) => None,
        };
        let causal_route = CURRENT_CAUSAL_ROUTE.try_with(Clone::clone).ok().flatten();
        let delivery_protected = causal_route
            .as_ref()
            .map(|route| route.root_turn_id.clone())
            .filter(|id| !id.is_empty())
            .into_iter()
            .collect::<BTreeSet<_>>();
        let principal_id = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();
        let model_attempt_id = causal_route
            .as_ref()
            .and_then(|route| route.model_attempt_id.clone());
        let model_binding = match model_attempt_id.as_deref() {
            Some(model_attempt_id) => self
                .context_engine
                .find_event(&context_id, &format!("model_usage_{model_attempt_id}"))
                .await?
                .and_then(|event| event.payload.get("model_binding").cloned())
                .and_then(|value| serde_json::from_value(value).ok()),
            None => None,
        };
        // The physical request remains authoritative across maintenance
        // rebinds and recovery, even when a later commit is safely rebased.
        let context_snapshot_version = if let Some(manifest) = view_manifest.as_ref() {
            Some(manifest.mind_version)
        } else {
            match (self.context_engine.session_store(), causal_route.as_ref()) {
                (Some(session_store), Some(route)) => session_store
                    .get_thread_activation(&route.activation_id)
                    .await?
                    .and_then(|activation| activation.context_snapshot_version),
                _ => None,
            }
        };
        let attribution = ContextTransactionAttribution {
            model_attempt_id,
            model_binding,
            thread_id: causal_route.as_ref().map(|route| route.thread_id.clone()),
            activation_id: causal_route
                .as_ref()
                .map(|route| route.activation_id.clone()),
            root_turn_id: causal_route
                .as_ref()
                .map(|route| route.root_turn_id.clone()),
            trigger_event_id: causal_route
                .as_ref()
                .map(|route| route.trigger_event_id.clone()),
            trigger_sequence: causal_route.as_ref().map(|route| route.trigger_sequence),
            context_snapshot_version,
        };
        let commit = self
            .context_engine
            .apply_model_context_transaction(
                &context_id,
                &session_id,
                principal_id.as_deref(),
                &args.transaction,
                &delivery_protected,
                ModelTransactionScope {
                    attribution: &attribution,
                    view_manifest: view_manifest.as_deref(),
                },
            )
            .await?;
        Ok(serde_json::to_string_pretty(&serde_json::json!({
            "status": "committed",
            "transaction_id": commit.transaction_id,
            "before_version": commit.before_version,
            "after_version": commit.after_version,
            "reason": commit.reason,
            "token_effect": commit.token_effect,
            "changes": commit.changes,
        }))?)
    }
}

pub struct RecallTool {
    context_engine: Arc<ContextEngine>,
}

impl RecallTool {
    pub fn new(context_engine: Arc<ContextEngine>) -> Self {
        Self { context_engine }
    }
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RecallArgs {
    event_id: Option<String>,
    json_pointer: Option<String>,
    frame_id: Option<String>,
    query: Option<String>,
    start_time: Option<String>,
    end_time: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
    depth: Option<usize>,
    direction: Option<FrameRecallDirection>,
    include_bodies: Option<bool>,
    include_events: Option<bool>,
    max_nodes: Option<usize>,
    cursor: Option<String>,
}

#[async_trait::async_trait]
impl Tool for RecallTool {
    fn name(&self) -> &str {
        "recall"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn definition(&self) -> ToolDefinition {
        let max_chunk_chars = self.context_engine.recall_chunk_chars();
        ToolDefinition {
            name: "recall".to_string(),
            description: format!("Read persisted Events and retired Frames (enters inbox only, max {max_chunk_chars} chars/call). Use exact @eN ref or full Event ID; event_id+query searches within Event; json_pointer selects a typed subtree (no query); query/start_time/end_time search Context. Keep filters unchanged when passing next_offset/next_cursor."),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "event_id": { "type": "string", "description": "@eN or Event ID" },
                    "json_pointer": { "type": "string", "description": "Subtree pointer (\"\"=root)" },
                    "frame_id": { "type": "string", "description": "Active/retired Frame ID" },
                    "query": { "type": "string", "description": "Substring (event_id) or Context search" },
                    "start_time": { "type": "string", "format": "date-time", "description": "Inclusive RFC3339+offset" },
                    "end_time": { "type": "string", "format": "date-time", "description": "Exclusive RFC3339+offset" },
                    "offset": { "type": "integer", "minimum": 0, "description": "Pass next_offset" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": max_chunk_chars, "description": format!("Max chars ({max_chunk_chars}) or hits (50)") },
                    "depth": { "type": "integer", "minimum": 0, "maximum": 4, "description": "0=target only" },
                    "direction": { "type": "string", "enum": ["ancestors", "descendants", "both"] },
                    "include_bodies": { "type": "boolean", "description": "Default true" },
                    "include_events": { "type": "boolean" },
                    "max_nodes": { "type": "integer", "minimum": 1, "maximum": 128, "description": "Default 32" },
                    "cursor": { "type": "string", "description": "Pass next_cursor" }
                }
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let mut args: RecallArgs = serde_json::from_str(arguments)?;
        args.event_id = non_empty(args.event_id);
        args.frame_id = non_empty(args.frame_id);
        args.query = non_empty(args.query);
        args.start_time = non_empty(args.start_time);
        args.end_time = non_empty(args.end_time);
        args.cursor = non_empty(args.cursor);
        let context_id = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .map_err(|_| "recall is missing the Runtime-injected cognitive context")?;
        let view_manifest = CURRENT_CONTEXT_VIEW_MANIFEST
            .try_with(|manifest| manifest.as_ref().map(|manifest| (**manifest).clone()))
            .map_err(|_| "recall is missing the Runtime-injected Context View manifest")?
            .ok_or("recall has no Runtime-injected Context View manifest")?;
        view_manifest.validate_for_context(&context_id)?;
        let search_selected = args.event_id.is_none()
            && (args.query.is_some()
                || args.start_time.is_some()
                || args.end_time.is_some()
                || (args.cursor.is_some() && args.frame_id.is_none()));
        let selected = usize::from(args.event_id.is_some())
            + usize::from(args.frame_id.is_some())
            + usize::from(search_selected);
        if selected != 1 {
            return Err(
                "recall must select one mode: {\"event_id\":\"@e27\"}, {\"event_id\":\"@e27\",\"query\":\"keyword\"}, {\"frame_id\":\"frame-id\"}, or Context search {\"query\":\"keyword\"} with optional start_time/end_time/cursor".into(),
            );
        }
        let frame_options = args.depth.is_some()
            || args.direction.is_some()
            || args.include_bodies.is_some()
            || args.include_events.is_some()
            || args.max_nodes.is_some();
        if args.event_id.is_some()
            && (args.start_time.is_some()
                || args.end_time.is_some()
                || args.cursor.is_some()
                || frame_options)
        {
            return Err("recall event_id mode does not accept time filters, cursor or Frame options; use {\"event_id\":\"@e27\",\"query\":\"keyword\",\"offset\":0,\"limit\":1000} for within-event search, or omit event_id for Context query/time search".into());
        }
        if args.event_id.is_some() && args.query.is_some() && args.json_pointer.is_some() {
            return Err("recall query searches the Event text, not a typed subtree; use {\"event_id\":\"@e27\",\"query\":\"keyword\"} or {\"event_id\":\"@e27\",\"json_pointer\":\"/path\"}, separately".into());
        }
        if args.frame_id.is_some()
            && (args.json_pointer.is_some() || args.offset.is_some() || args.limit.is_some())
        {
            return Err("recall Frame paging uses max_nodes/cursor, not json_pointer/offset/limit; use {\"frame_id\":\"frame-id\",\"max_nodes\":32}".into());
        }
        if search_selected
            && (args.json_pointer.is_some() || args.offset.is_some() || frame_options)
        {
            return Err("recall Context search uses query/time range/limit/cursor, not json_pointer/offset or Frame options; use {\"query\":\"keyword\",\"limit\":10}".into());
        }

        if let Some(frame_id) = args.frame_id {
            let page = self
                .context_engine
                .recall_frame(FrameRecallRequest {
                    context_id,
                    frame_id,
                    depth: args.depth.unwrap_or(0),
                    direction: args.direction.unwrap_or_default(),
                    include_bodies: args.include_bodies.unwrap_or(true),
                    include_events: args.include_events.unwrap_or(false),
                    frames_only: false,
                    max_nodes: args.max_nodes.unwrap_or(32),
                    cursor: non_empty(args.cursor),
                    view_manifest: Some(view_manifest),
                })
                .await?;
            return Ok(serde_json::to_string_pretty(&page)?);
        }

        if let Some(event_id) = args.event_id {
            let event = self
                .context_engine
                .find_event_in_view(&context_id, &event_id, &view_manifest)
                .await?;
            let event = event.ok_or_else(|| {
                format!(
                    "event '{}' does not exist or is outside the current Context",
                    event_id
                )
            })?;
            let event_reference = self.context_engine.event_reference(&event);
            if let Some(query) = args.query {
                return event_search(
                    event,
                    event_reference,
                    &query,
                    args.offset.unwrap_or(0),
                    args.limit.unwrap_or(4_000),
                    self.context_engine.recall_chunk_chars(),
                );
            }
            if let Some(path) = args.json_pointer {
                let message = crate::session_io::event_message(&event)
                    .or_else(|| crate::session_io::standard_chat_event(&event))
                    .ok_or("This Event has no typed message")?;
                let page = crate::session_io::projection::page(
                    &message,
                    &event_reference,
                    &path,
                    args.offset.unwrap_or(0),
                    args.limit.unwrap_or(64),
                    self.context_engine.recall_chunk_chars(),
                )?;
                return Ok(serde_json::json!({"context_delivery":"full-event-chunk","event_id":event_reference,"typed_page":page}).to_string());
            }
            let mut page = event_chunk(
                event,
                event_reference.clone(),
                args.offset.unwrap_or(0),
                args.limit.unwrap_or(4_000),
                self.context_engine.recall_chunk_chars(),
            );
            if let Some(route) = CURRENT_CAUSAL_ROUTE.try_with(Clone::clone).ok().flatten() {
                let offset = page["offset"].as_u64().unwrap_or_default() as usize;
                let end = offset + page["text"].as_str().unwrap_or_default().chars().count();
                if end > offset {
                    let read = crate::memory::PriorRecall {
                        context: &context_id,
                        route: &route,
                        reference: &event_reference,
                        offset,
                        end,
                        through: view_manifest.event_sequence_upper_bound,
                        visibility: view_manifest.event_visibility_snapshot.as_deref(),
                    };
                    if let Some(covered) = self.context_engine.prior_recall_end(&read).await {
                        page["previously_returned"] = serde_json::json!({
                            "through_offset_exclusive":covered,
                            "note":"This page was returned earlier in this task. Reuse verified findings unless rechecking. For new evidence use an unread range or the original source. An Event may be a file excerpt."
                        });
                    }
                }
            }
            return Ok(serde_json::to_string_pretty(&page)?);
        }

        let query = args.query.unwrap_or_default();
        let start_time = parse_recall_time("start_time", args.start_time)?;
        let end_time = parse_recall_time("end_time", args.end_time)?;
        let limit = args.limit.unwrap_or(10).clamp(1, 50);
        let page = self
            .context_engine
            .search_recall(RecallSearchRequest {
                context_id,
                query: query.clone(),
                start_time,
                end_time,
                limit,
                cursor: non_empty(args.cursor),
                view_manifest: Some(view_manifest),
            })
            .await?;
        let max_chunk_chars = self.context_engine.recall_chunk_chars();
        let page_start_time = page.start_time;
        let page_end_time = page.end_time;
        let next_cursor = page.next_cursor.clone();
        let paging_instruction = next_cursor.as_ref().map(|cursor| {
            format!("keep query/start_time/end_time unchanged and pass cursor={cursor} on the next request")
        });
        let matches = page
            .matches
            .into_iter()
            .map(|hit| {
                let kind = hit.document_kind.as_str();
                let event_reference = (kind == "event")
                    .then(|| page.event_references.get(&hit.document_id).cloned())
                    .flatten();
                let suggested_recall = match kind {
                    "event" => event_reference.as_ref().map(|event_id| {
                        serde_json::json!({
                            "event_id": event_id,
                            "offset": 0,
                            "limit": max_chunk_chars,
                        })
                    }),
                    "frame" => Some(serde_json::json!({
                        "frame_id": hit.document_id.clone(),
                    })),
                    _ => None,
                };
                let mut item = serde_json::json!({
                    "kind": kind,
                    "document_id": hit.document_id.clone(),
                    "event_id": event_reference,
                    "frame_id": (kind == "frame").then_some(&hit.document_id),
                    "revision": hit.revision,
                    "retired": hit.retired,
                    "score": hit.score,
                    "timestamp": hit.occurred_at.map(crate::local_time::format_utc_for_local),
                    "preview": hit.preview,
                    "suggested_recall": suggested_recall,
                });
                if kind == "event" {
                    if let Some((reference, text)) = page.turn_replies.get(&hit.document_id) {
                        item["historical_reply"] =
                            serde_json::json!({"event_id":reference,"text":text});
                    }
                }
                item
            })
            .collect::<Vec<_>>();
        Ok(serde_json::to_string_pretty(&serde_json::json!({
            "query": query,
            "start_time": page_start_time.map(crate::local_time::format_utc_for_local),
            "end_time": page_end_time.map(crate::local_time::format_utc_for_local),
            "matches": matches,
            "next_cursor": next_cursor,
            "paging_instruction": paging_instruction,
        }))?)
    }
}

fn parse_recall_time(
    name: &str,
    value: Option<String>,
) -> Result<Option<DateTime<Utc>>, Box<dyn std::error::Error + Send + Sync>> {
    value
        .map(|value| {
            DateTime::parse_from_rfc3339(&value)
                .map(|time| time.with_timezone(&Utc))
                .map_err(|_| format!("recall {name} must be an RFC 3339 timestamp").into())
        })
        .transpose()
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let trimmed = value.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

/// Only a successful raw page can contribute coverage. Keyword hits and
/// typed subtree pages are different projections of the immutable source.
pub(crate) fn recall_page_span(output: &str) -> Option<serde_json::Value> {
    let page: serde_json::Value = serde_json::from_str(output).ok()?;
    if page["context_delivery"] != "full-event-chunk" {
        return None;
    }
    let id = page["event_id"].as_str()?;
    let start = page["offset"].as_u64()?;
    let end = start.checked_add(page["text"].as_str()?.chars().count() as u64)?;
    (end > start && end <= page["total_chars"].as_u64()?)
        .then(|| serde_json::json!({"id":id,"start":start,"end":end}))
}

fn event_chunk(
    event: Event,
    event_reference: String,
    requested_offset: usize,
    requested_limit: usize,
    max_visible_chars: usize,
) -> serde_json::Value {
    let text = crate::memory::recall_event_text(&event);
    let total_chars = text.chars().count();
    let offset = requested_offset.min(total_chars);
    let limit = requested_limit
        .clamp(1, 20_000)
        .min(max_visible_chars.max(1));
    let chunk = text.chars().skip(offset).take(limit).collect::<String>();
    let next_offset =
        (offset + chunk.chars().count() < total_chars).then_some(offset + chunk.chars().count());
    let typed_message =
        crate::session_io::event_message(&event).filter(|_| offset == 0 && next_offset.is_none());
    let format_binding = event.payload.get("io_format_binding").or_else(|| {
        event
            .payload
            .get("session_io")
            .and_then(|io| io.get("binding"))
            .and_then(|binding| binding.get("input"))
    });
    serde_json::json!({
        "context_delivery": "full-event-chunk",
        "event_id": event_reference,
        "kind": event.event_type,
        "topic": event.topic,
        "actor": event.actor,
        "timestamp": crate::local_time::format_utc_for_local(event.timestamp),
        "offset": offset,
        "total_chars": total_chars,
        "next_offset": next_offset,
        "paging_instruction": next_offset.map(|next| format!("use offset={next} with the same event_id on the next request")),
        "text": chunk,
        "typed_message": typed_message,
        "format_binding": typed_message.as_ref().and(format_binding),
    })
}

/// Search only the already-authorized immutable Event. Offsets refer to the
/// exact same Unicode text as event_chunk; no recall-index or history read.
fn event_search(
    event: Event,
    event_reference: String,
    query: &str,
    requested_offset: usize,
    requested_limit: usize,
    max_visible_chars: usize,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let text = crate::memory::recall_event_text(&event);
    let total_chars = text.chars().count();
    let offset = requested_offset.min(total_chars);
    let start_byte = text
        .char_indices()
        .nth(offset)
        .map_or(text.len(), |(i, _)| i);
    let query_chars = query.chars().count();
    let mut remaining = requested_limit
        .clamp(1, 20_000)
        .min(max_visible_chars.max(1));
    let mut matches = Vec::new();
    let mut next_offset = None;
    let mut previous_byte = start_byte;
    let mut match_offset = offset;
    for (relative_byte, _) in text[start_byte..].match_indices(query) {
        let byte = start_byte + relative_byte;
        match_offset += text[previous_byte..byte].chars().count();
        previous_byte = byte;
        if matches.len() == 50 || remaining == 0 {
            next_offset = Some(match_offset);
            break;
        }
        let width = remaining.min(320);
        let before = match_offset.min(width / 4);
        let preview_byte = if before == 0 {
            byte
        } else {
            text[..byte].char_indices().rev().nth(before - 1).unwrap().0
        };
        let end_byte = text[preview_byte..]
            .char_indices()
            .nth(width)
            .map_or(text.len(), |(i, _)| preview_byte + i);
        let preview = &text[preview_byte..end_byte];
        let preview_chars = preview.chars().count();
        remaining -= preview_chars;
        matches.push(serde_json::json!({
            "offset": match_offset,
            "end_offset": match_offset + query_chars,
            "preview_offset": match_offset - before,
            "preview": preview,
            "suggested_recall": {"event_id": event_reference, "offset": match_offset - before, "limit": preview_chars},
        }));
    }
    Ok(serde_json::to_string_pretty(&serde_json::json!({
        "context_delivery": "event-search",
        "event_id": event_reference,
        "document_id": event.id,
        "kind": event.event_type,
        "topic": event.topic,
        "actor": event.actor,
        "timestamp": crate::local_time::format_utc_for_local(event.timestamp),
        "query": query,
        "match_mode": "case-sensitive literal substring; non-overlapping matches; Unicode character offsets into event_id read text",
        "offset": offset,
        "total_chars": total_chars,
        "returned": matches.len(),
        "matches": matches,
        "next_offset": next_offset,
        "paging_instruction": next_offset.map(|next| format!("keep event_id/query unchanged and use offset={next} on the next request")),
    }))?)
}

#[cfg(test)]
fn query_preview(text: &str, query: &str, width: usize) -> (String, Option<usize>) {
    let chars = text.chars().collect::<Vec<_>>();
    let query_chars = query.chars().collect::<Vec<_>>();
    if query_chars.is_empty() || query_chars.len() > chars.len() {
        return (chars.into_iter().take(width).collect(), None);
    }
    let match_offset = chars
        .windows(query_chars.len())
        .position(|window| window == query_chars.as_slice());
    let Some(match_offset) = match_offset else {
        return (chars.into_iter().take(width).collect(), None);
    };
    let start = match_offset.saturating_sub(width / 2);
    let end = (start + width).min(chars.len());
    (chars[start..end].iter().collect(), Some(match_offset))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::OrchestratorConfig;
    use crate::memory::sqlite::SqliteStore;
    use crate::memory::{EventStore, RecallProjectionStore};
    use crate::orchestrator::context::ContextViewManifest;
    use tempfile::TempDir;

    fn model_view(
        context_id: &str,
        event_sequence_upper_bound: u64,
    ) -> Option<Arc<ContextViewManifest>> {
        Some(Arc::new(ContextViewManifest::context_wide(
            context_id,
            0,
            event_sequence_upper_bound,
            Vec::<String>::new(),
            Vec::<String>::new(),
        )))
    }

    async fn execute_model_recall(
        tool: &RecallTool,
        context_id: &str,
        event_sequence_upper_bound: u64,
        arguments: serde_json::Value,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let arguments = arguments.to_string();
        CURRENT_CONTEXT_VIEW_MANIFEST
            .scope(
                model_view(context_id, event_sequence_upper_bound),
                CURRENT_CONTEXT_ID.scope(context_id.to_string(), tool.execute(&arguments)),
            )
            .await
    }

    async fn execute_model_transaction(
        tool: &ContextTxTool,
        manifest: ContextViewManifest,
        transaction: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let arguments = serde_json::json!({ "transaction": transaction }).to_string();
        CURRENT_CONTEXT_VIEW_MANIFEST
            .scope(
                Some(Arc::new(manifest)),
                CURRENT_CONTEXT_ID.scope(
                    "shared".to_owned(),
                    CURRENT_SESSION_ID.scope("active".to_owned(), tool.execute(&arguments)),
                ),
            )
            .await
    }

    #[tokio::test]
    async fn context_tx_replay_requires_the_original_model_command_and_view() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().join("model-command.db").to_str().unwrap())
                .await
                .unwrap(),
        );
        let engine = Arc::new(ContextEngine::new(store, OrchestratorConfig::default()));
        let tool = ContextTxTool::new(engine.clone());
        let route = crate::tool::ToolCausalRoute {
            thread_id: "thread".into(),
            activation_id: "activation".into(),
            model_attempt_id: Some("attempt".into()),
            root_turn_id: "root".into(),
            trigger_event_id: "trigger".into(),
            trigger_sequence: 1,
        };
        let view = ContextViewManifest::context_wide("shared", 0, 1, [], []);
        let execute = |route, manifest, transaction| {
            CURRENT_CAUSAL_ROUTE.scope(
                Some(route),
                execute_model_transaction(&tool, manifest, transaction),
            )
        };
        let original = "(context-tx (base-version 0) (create first (fact one)))";
        let other = "(context-tx (base-version 0) (create second (fact two)))";
        let receipt = execute(route.clone(), view.clone(), original)
            .await
            .unwrap();
        execute(route.clone(), view.clone(), other)
            .await
            .expect_err("disjoint content must not get another commit under the same request");
        let mut crossed = route.clone();
        crossed.thread_id = "other".into();
        execute(crossed, view.clone(), original)
            .await
            .expect_err("the same attempt ID is not authority over another Thread");
        let mut changed = view.clone();
        changed.event_sequence_upper_bound += 1;
        execute(route.clone(), changed, original)
            .await
            .expect_err("a broader View cannot claim a narrower View's receipt");
        CURRENT_PRINCIPAL_ID
            .scope(
                Some("other".into()),
                execute(route.clone(), view.clone(), original),
            )
            .await
            .expect_err("a different Principal cannot claim a previous commit");
        assert_eq!(engine.mind_version("shared").await.unwrap(), 1);

        // A later physical request in the same Activation has its own
        // command. Replaying either request returns the exact original
        // receipt, including any automatic rebase, without advancing Mind.
        let mut retry = route.clone();
        retry.model_attempt_id = Some("attempt_response_retry_1".into());
        let second = execute(retry.clone(), view.clone(), other).await.unwrap();
        assert_eq!(execute(retry, view.clone(), other).await.unwrap(), second);
        assert_eq!(execute(route, view, original).await.unwrap(), receipt);
        assert_eq!(engine.mind_version("shared").await.unwrap(), 2);
    }

    #[tokio::test]
    async fn context_tx_tool_fences_unrouted_observations_at_the_physical_view() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().join("view-events.db").to_str().unwrap())
                .await
                .unwrap(),
        );
        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        let tool = ContextTxTool::new(Arc::clone(&engine));
        for id in ["event:prior", "event:future", "event:routed"] {
            store
                .append(Event::new(
                    id.to_owned(),
                    "User".to_owned(),
                    crate::event::TYPE_USER_MESSAGE.to_owned(),
                    "chat/user_message".to_owned(),
                    serde_json::from_value(serde_json::json!({
                        "context_id": "shared", "session_id": "other-session",
                        "principal_id": "other-principal", "text": id,
                    }))
                    .unwrap(),
                ))
                .await
                .unwrap();
        }
        let manifest =
            ContextViewManifest::context_wide("shared", 0, 1, ["event:routed".to_owned()], []);
        let claimed = "(context-tx (base-version 0) (protect @e1))";
        execute_model_transaction(
            &tool,
            ContextViewManifest::context_wide("different", 0, 1, [], []),
            claimed,
        )
        .await
        .expect_err("a manifest from another Context cannot authorize a write");
        let arguments = serde_json::json!({ "transaction": claimed }).to_string();
        CURRENT_CONTEXT_VIEW_MANIFEST
            .scope(
                None,
                CURRENT_CONTEXT_ID.scope(
                    "shared".to_owned(),
                    CURRENT_SESSION_ID.scope("active".to_owned(), tool.execute(&arguments)),
                ),
            )
            .await
            .expect_err("a recovered call cannot silently lose its View");
        for operation in [
            "(retire @e2)",
            "(derive forged (from event:future) (result unseen))",
            "(relate event:prior supersedes @e2)",
            "(create event:future (fact collision))",
        ] {
            execute_model_transaction(
                &tool,
                manifest.clone(),
                &format!("(context-tx (base-version 0) (reason test) (protect @e1) {operation})"),
            )
            .await
            .expect_err("a model cannot mutate or cite an observation outside its physical View");
            assert_eq!(engine.mind_version("shared").await.unwrap(), 0);
        }
        execute_model_transaction(
            &tool,
            manifest,
            "(context-tx (base-version 0) (derive visible (from @e1 @e3) (result known)))",
        )
        .await
        .unwrap();
        let frame = engine
            .find_frame("shared", "visible")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame.sources, ["event:prior", "event:routed"]);
        assert_eq!(frame.provenance.source_principal_ids, ["other-principal"]);
    }

    #[tokio::test]
    async fn context_tx_tool_cannot_claim_a_newer_mind_than_its_physical_view() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().join("view-mind.db").to_str().unwrap())
                .await
                .unwrap(),
        );
        let engine = Arc::new(ContextEngine::new(store, OrchestratorConfig::default()));
        let tool = ContextTxTool::new(Arc::clone(&engine));
        let manifest = ContextViewManifest::context_wide("shared", 0, 0, [], []);
        engine
            .apply_context_transaction(
                "shared",
                "other",
                "(context-tx (base-version 0) (create concurrent (fact new)))",
            )
            .await
            .unwrap();
        execute_model_transaction(
            &tool,
            manifest.clone(),
            "(context-tx (base-version 1) (revise concurrent (fact overwritten)))",
        )
        .await
        .expect_err("claiming a guessed revision must not bypass MVCC");
        let disjoint = execute_model_transaction(
            &tool,
            manifest,
            "(context-tx (base-version 0) (create disjoint (fact ok)))",
        )
        .await
        .unwrap();
        let receipt: serde_json::Value = serde_json::from_str(&disjoint).unwrap();
        let committed = engine
            .find_event("shared", receipt["transaction_id"].as_str().unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(committed.payload["before_version"], 1);
        assert_eq!(
            committed.payload.get("context_snapshot_version"),
            Some(&serde_json::json!(0))
        );
        assert_eq!(engine.mind_version("shared").await.unwrap(), 2);
        let frame = engine
            .find_frame("shared", "concurrent")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame.body, "(fact new)");
    }

    #[tokio::test]
    async fn context_tx_tool_commits_versioned_frame() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("context-tool.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        let tool = ContextTxTool::new(Arc::clone(&engine));
        let definition = tool.definition();
        assert!(definition.parameters["properties"]["final_reply"].is_null());
        assert_eq!(
            definition.parameters["required"],
            serde_json::json!(["transaction"])
        );
        let result = CURRENT_CONTEXT_ID
            .scope(
                "context_test".to_string(),
                CURRENT_SESSION_ID.scope(
                    "session_test".to_string(),
                    tool.execute(
                        &serde_json::json!({
                            "transaction": "(context-tx (base-version 0) (create objective (goal \"test\")))"
                        })
                        .to_string(),
                    ),
                ),
            )
            .await
            .unwrap();

        assert!(result.contains("committed"));
        let view = engine
            .build_context_encoding("context_test", "session_test", &Default::default())
            .await
            .unwrap();
        assert_eq!(view.state.version, 1);
        assert_eq!(view.state.frames[0].id, "objective");
    }

    #[tokio::test]
    async fn context_tx_tool_persists_direct_model_and_causal_attribution() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("context-tool-attribution.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        let model_binding = serde_json::json!({
            "requested_alias": "requested-model",
            "route_id": "route-actual",
            "route_revision": "revision-7",
            "provider_instance_id": "provider-actual",
            "auth_account_id": "account-actual",
            "physical_model": "physical-model-actual",
            "protocol": "openai-responses",
            "provider_adapter": "protocol-compatible",
            "provider_adapter_version": "1",
            "endpoint": "https://provider.invalid/v1",
            "capabilities": []
        });
        store
            .append(Event::new(
                "model_usage_provider-attempt-1".to_string(),
                "Model-Provider".to_string(),
                "runtime_control".to_string(),
                "runtime/model_usage".to_string(),
                vec![
                    ("context_id".to_string(), serde_json::json!("context_test")),
                    ("session_id".to_string(), serde_json::json!("session_test")),
                    (
                        "attempt_id".to_string(),
                        serde_json::json!("provider-attempt-1"),
                    ),
                    ("model_binding".to_string(), model_binding.clone()),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        let tool = ContextTxTool::new(Arc::clone(&engine));
        let route = crate::tool::ToolCausalRoute {
            thread_id: "thread-attributed".to_string(),
            activation_id: "activation-attributed".to_string(),
            model_attempt_id: Some("provider-attempt-1".to_string()),
            root_turn_id: "root-attributed".to_string(),
            trigger_event_id: "trigger-attributed".to_string(),
            trigger_sequence: 42,
        };
        let result = CURRENT_CONTEXT_ID
            .scope(
                "context_test".to_string(),
                CURRENT_SESSION_ID.scope(
                    "session_test".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(
                        Some(route),
                        tool.execute(
                            &serde_json::json!({
                                "transaction": "(context-tx (base-version 0) (create attributed (status verified)))"
                            })
                            .to_string(),
                        ),
                    ),
                ),
            )
            .await
            .unwrap();

        let result: serde_json::Value = serde_json::from_str(&result).unwrap();
        let transaction_id = result["transaction_id"].as_str().unwrap();
        let committed = engine
            .find_event("context_test", transaction_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(committed.payload["attribution_schema_version"], 1);
        assert_eq!(committed.payload["model_attempt_id"], "provider-attempt-1");
        assert_eq!(
            committed.payload["model_binding"], model_binding,
            "the immutable physical binding must be copied from model_usage"
        );
        assert_eq!(committed.payload["model"], "physical-model-actual");
        assert_eq!(committed.payload["requested_model"], "requested-model");
        assert_eq!(committed.payload["model_route_id"], "route-actual");
        assert_eq!(committed.payload["thread_id"], "thread-attributed");
        assert_eq!(committed.payload["activation_id"], "activation-attributed");
        assert_eq!(committed.payload["root_turn_id"], "root-attributed");
        assert_eq!(committed.payload["trigger_event_id"], "trigger-attributed");
        assert_eq!(committed.payload["trigger_sequence"], 42);
    }

    #[tokio::test]
    async fn context_tx_tool_rejects_retiring_the_active_root_request() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("context-causal-fence.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        store
            .append(Event::new(
                "event:active-user-request".to_string(),
                "User".to_string(),
                crate::event::TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                vec![
                    ("context_id".to_string(), serde_json::json!("context_test")),
                    ("session_id".to_string(), serde_json::json!("session_test")),
                    ("text".to_string(), serde_json::json!("please continue")),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
        store
            .append(Event::new(
                "event:delivery-trigger".to_string(),
                "Tool".to_string(),
                crate::event::TYPE_TOOL_OUTPUT.to_string(),
                "chat/tool_output".to_string(),
                vec![
                    ("context_id".to_string(), serde_json::json!("context_test")),
                    ("session_id".to_string(), serde_json::json!("session_test")),
                    ("text".to_string(), serde_json::json!("ready to deliver")),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        let tool = ContextTxTool::new(Arc::clone(&engine));
        let route = crate::tool::ToolCausalRoute {
            thread_id: "thread-a".to_string(),
            activation_id: "activation-a".to_string(),
            model_attempt_id: None,
            root_turn_id: "event:active-user-request".to_string(),
            trigger_event_id: "event:delivery-trigger".to_string(),
            trigger_sequence: 2,
        };
        let result = CURRENT_CONTEXT_ID
            .scope(
                "context_test".to_string(),
                CURRENT_SESSION_ID.scope(
                    "session_test".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(
                        Some(route),
                        tool.execute(
                            &serde_json::json!({
                                "transaction": "(context-tx (base-version 0) (reason active-request) (retire event:active-user-request))"
                            })
                            .to_string(),
                        ),
                    ),
                ),
            )
            .await;

        let error = result.unwrap_err().to_string();
        assert!(error.contains("causally protected"), "{error}");
        let view = engine
            .build_context_encoding("context_test", "session_test", &Default::default())
            .await
            .unwrap();
        assert_eq!(view.state.version, 0);
        assert!(view
            .observations
            .iter()
            .any(|observation| observation.id == "event:active-user-request"));
    }

    #[tokio::test]
    async fn context_tx_tool_allows_revising_a_frame_and_retiring_the_distinct_trigger() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("context-trigger-retirement.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        for (id, actor, event_type, topic, text) in [
            (
                "event:active-user-request",
                "User",
                crate::event::TYPE_USER_MESSAGE,
                "chat/user_message",
                "please continue",
            ),
            (
                "event:fresh-tool-output",
                "Tool",
                crate::event::TYPE_TOOL_OUTPUT,
                "chat/tool_output",
                "the requested work completed",
            ),
        ] {
            store
                .append(Event::new(
                    id.to_string(),
                    actor.to_string(),
                    event_type.to_string(),
                    topic.to_string(),
                    vec![
                        ("context_id".to_string(), serde_json::json!("context_test")),
                        ("session_id".to_string(), serde_json::json!("session_test")),
                        ("text".to_string(), serde_json::json!(text)),
                    ]
                    .into_iter()
                    .collect(),
                ))
                .await
                .unwrap();
        }
        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        engine
            .apply_context_transaction(
                "context_test",
                "session_test",
                "(context-tx (base-version 0) (create progress (status pending)))",
            )
            .await
            .unwrap();
        let tool = ContextTxTool::new(Arc::clone(&engine));
        let route = crate::tool::ToolCausalRoute {
            thread_id: "thread-a".to_string(),
            activation_id: "activation-tool-output".to_string(),
            model_attempt_id: None,
            root_turn_id: "event:active-user-request".to_string(),
            trigger_event_id: "event:fresh-tool-output".to_string(),
            trigger_sequence: 2,
        };
        let result = CURRENT_CONTEXT_ID
            .scope(
                "context_test".to_string(),
                CURRENT_SESSION_ID.scope(
                    "session_test".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(
                        Some(route),
                        tool.execute(
                            &serde_json::json!({
                                "transaction": "(context-tx (base-version 1) (reason absorbed-trigger) (revise progress (status summarized)) (retire event:fresh-tool-output))"
                            })
                            .to_string(),
                        ),
                    ),
                ),
            )
            .await
            .unwrap();

        assert!(result.contains("committed"));
        let view = engine
            .build_context_encoding("context_test", "session_test", &Default::default())
            .await
            .unwrap();
        assert_eq!(view.state.version, 2);
        assert_eq!(view.state.frames[0].id, "progress");
        assert!(view.state.frames[0].body.contains("summarized"));
        assert!(view.state.retired.contains("event:fresh-tool-output"));
        assert!(view
            .observations
            .iter()
            .any(|observation| observation.id == "event:active-user-request"));
        assert!(view
            .observations
            .iter()
            .all(|observation| observation.id != "event:fresh-tool-output"));
    }

    #[tokio::test]
    async fn model_recall_requires_runtime_context_view_manifest() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("recall-missing-manifest.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        let tool = RecallTool::new(engine);
        let arguments = serde_json::json!({ "query": "evidence" }).to_string();

        let missing_scope = CURRENT_CONTEXT_ID
            .scope(
                "recall-missing-manifest".to_string(),
                tool.execute(&arguments),
            )
            .await
            .unwrap_err();
        assert!(missing_scope
            .to_string()
            .contains("missing the Runtime-injected Context View manifest"));

        let explicit_none = CURRENT_CONTEXT_VIEW_MANIFEST
            .scope(
                None,
                CURRENT_CONTEXT_ID.scope(
                    "recall-missing-manifest".to_string(),
                    tool.execute(&arguments),
                ),
            )
            .await
            .unwrap_err();
        assert!(explicit_none
            .to_string()
            .contains("has no Runtime-injected Context View manifest"));
    }

    #[tokio::test]
    async fn recall_reads_exact_event_in_unicode_safe_chunks() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("recall-tool.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        store
            .append(Event::new(
                "event:unicode".to_string(),
                "User".to_string(),
                crate::event::TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                vec![
                    (
                        "session_id".to_string(),
                        serde_json::json!("recall-session"),
                    ),
                    ("text".to_string(), serde_json::json!("甲乙丙丁戊己")),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        let tool = RecallTool::new(engine);
        let result = execute_model_recall(
            &tool,
            "recall-session",
            1,
            serde_json::json!({
                "event_id": "event:unicode",
                "offset": 2,
                "limit": 3
            }),
        )
        .await
        .unwrap();
        let result: serde_json::Value = serde_json::from_str(&result).unwrap();
        assert_eq!(result["text"], "丙丁戊");
        assert_eq!(result["event_id"], "@e1");
        assert_eq!(result["next_offset"], 5);
        assert_eq!(result["total_chars"], 6);

        let aliased = execute_model_recall(
            &tool,
            "recall-session",
            1,
            serde_json::json!({
                "event_id": "@e1",
                "offset": 0,
                "limit": 2
            }),
        )
        .await
        .unwrap();
        let aliased: serde_json::Value = serde_json::from_str(&aliased).unwrap();
        assert_eq!(aliased["text"], "甲乙");
        assert_eq!(aliased["event_id"], "@e1");
    }

    #[tokio::test]
    async fn recall_event_query_pages_unicode_matches_without_searching_other_events() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().join("event-search.db").to_str().unwrap())
                .await
                .unwrap(),
        );
        let text = format!(
            "{}货架 Shelf{}货架 末尾🧠",
            "前🧠".repeat(28_000),
            "间".repeat(1_000)
        );
        for (id, body) in [
            ("event:source", text.as_str()),
            ("event:other", "货架 不得混入其他事件"),
        ] {
            store
                .append(Event::new(
                    id.into(),
                    "Tool".into(),
                    crate::event::TYPE_TOOL_OUTPUT.into(),
                    "chat/tool_output".into(),
                    serde_json::json!({"session_id":"event-search", "text":body})
                        .as_object()
                        .unwrap()
                        .clone(),
                ))
                .await
                .unwrap();
        }
        let tool = RecallTool::new(Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )));
        let mut offsets = vec![];
        let mut offset = 0;
        loop {
            let page = execute_model_recall(
                &tool,
                "event-search",
                2,
                serde_json::json!({"event_id":"@e1","query":"货架","offset":offset,"limit":128}),
            )
            .await
            .unwrap();
            let page: serde_json::Value = serde_json::from_str(&page).unwrap();
            assert_eq!(page["event_id"], "@e1");
            assert_eq!(page["document_id"], "event:source");
            assert_eq!(page["total_chars"], text.chars().count());
            let hits = page["matches"].as_array().unwrap();
            assert_eq!(hits.len(), 1, "one preview consumes this page's budget");
            for hit in hits {
                let start = hit["offset"].as_u64().unwrap() as usize;
                let end = hit["end_offset"].as_u64().unwrap() as usize;
                assert_eq!(
                    text.chars()
                        .skip(start)
                        .take(end - start)
                        .collect::<String>(),
                    "货架"
                );
                offsets.push(start);
                assert!(!hit["preview"].as_str().unwrap().contains("不得混入"));
                assert!(hit["preview"].as_str().unwrap().chars().count() <= 128);
                let read =
                    execute_model_recall(&tool, "event-search", 2, hit["suggested_recall"].clone())
                        .await
                        .unwrap();
                let read: serde_json::Value = serde_json::from_str(&read).unwrap();
                assert_eq!(
                    read["text"], hit["preview"],
                    "suggested exact read must reproduce the source excerpt"
                );
            }
            match page["next_offset"].as_u64() {
                Some(next) => {
                    assert!(next as usize > offset);
                    offset = next as usize;
                }
                None => break,
            }
        }
        assert_eq!(offsets, vec![56_000, 57_008]);
        for query in ["不存在", "shelf", "货架.*"] {
            let page = execute_model_recall(
                &tool,
                "event-search",
                2,
                serde_json::json!({"event_id":"event:source","query":query}),
            )
            .await
            .unwrap();
            let page: serde_json::Value = serde_json::from_str(&page).unwrap();
            assert_eq!(page["returned"], 0);
            assert!(page["next_offset"].is_null());
        }
        let beyond = execute_model_recall(
            &tool,
            "event-search",
            2,
            serde_json::json!({"event_id":"event:source","query":"货架","offset":usize::MAX}),
        )
        .await
        .unwrap();
        let beyond: serde_json::Value = serde_json::from_str(&beyond).unwrap();
        assert_eq!(beyond["offset"], text.chars().count());
        assert_eq!(beyond["returned"], 0);
    }

    #[test]
    fn event_query_has_bounded_preview_and_hit_counts_even_for_dense_matches() {
        let event = Event::new(
            "dense".into(),
            "Tool".into(),
            crate::event::TYPE_TOOL_OUTPUT.into(),
            "chat/tool_output".into(),
            serde_json::json!({"text":"🧠货架".repeat(1_000)})
                .as_object()
                .unwrap()
                .clone(),
        );
        for (budget, expected) in [(1, 1), (20_000, 50)] {
            let page =
                event_search(event.clone(), "@e1".into(), "货架", 0, usize::MAX, budget).unwrap();
            let page: serde_json::Value = serde_json::from_str(&page).unwrap();
            let hits = page["matches"].as_array().unwrap();
            assert_eq!(hits.len(), expected);
            assert!(
                hits.iter()
                    .map(|h| h["preview"].as_str().unwrap().chars().count())
                    .sum::<usize>()
                    <= budget
            );
            assert_eq!(page["next_offset"], 1 + expected * 3);
        }
    }

    #[tokio::test]
    async fn recall_event_query_keeps_the_existing_view_and_context_fences() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().join("event-query-fences.db").to_str().unwrap())
                .await
                .unwrap(),
        );
        for (id, context, topic) in [
            ("visible", "query-fences", "chat/user_message"),
            ("foreign", "other-context", "chat/user_message"),
            ("future", "query-fences", "chat/user_message"),
            ("control", "query-fences", "runtime/control"),
        ] {
            store
                .append(Event::new(
                    id.into(),
                    "User".into(),
                    if topic.starts_with("chat/") {
                        crate::event::TYPE_USER_MESSAGE.into()
                    } else {
                        "runtime_control".into()
                    },
                    topic.into(),
                    serde_json::json!({"context_id":context,"session_id":context,"text":"货架"})
                        .as_object()
                        .unwrap()
                        .clone(),
                ))
                .await
                .unwrap();
        }
        let tool = RecallTool::new(Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )));
        for event_id in ["foreign", "future", "@e3", "missing"] {
            let error = execute_model_recall(
                &tool,
                "query-fences",
                1,
                serde_json::json!({"event_id":event_id,"query":"货架"}),
            )
            .await
            .unwrap_err()
            .to_string();
            assert!(
                error.contains("outside the current Context"),
                "{event_id}: {error}"
            );
        }
        let error = execute_model_recall(
            &tool,
            "query-fences",
            4,
            serde_json::json!({"event_id":"@e4","query":"货架"}),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(
            error.contains("does not identify a visible observation"),
            "{error}"
        );
        for invalid in ["other-context", "unsupported-policy"] {
            let mut manifest = ContextViewManifest::context_wide("query-fences", 0, 4, [], []);
            if invalid == "other-context" {
                manifest.context_id = invalid.into()
            } else {
                manifest.visibility_fingerprint = invalid.into()
            }
            let error = CURRENT_CONTEXT_VIEW_MANIFEST
                .scope(
                    Some(Arc::new(manifest)),
                    CURRENT_CONTEXT_ID.scope(
                        "query-fences".into(),
                        tool.execute(r#"{"event_id":"visible","query":"货架"}"#),
                    ),
                )
                .await
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("another Context")
                    || error.contains("unsupported visibility policy"),
                "{error}"
            );
        }
        let resident =
            ContextViewManifest::context_wide("query-fences", 0, 1, ["future".into()], []);
        let page = CURRENT_CONTEXT_VIEW_MANIFEST
            .scope(
                Some(Arc::new(resident)),
                CURRENT_CONTEXT_ID.scope(
                    "query-fences".into(),
                    tool.execute(r#"{"event_id":"@e3","query":"货架"}"#),
                ),
            )
            .await
            .unwrap();
        let page: serde_json::Value = serde_json::from_str(&page).unwrap();
        assert_eq!(page["document_id"], "future");
        assert_eq!(page["returned"], 1);
    }

    #[tokio::test]
    async fn recall_rejects_mixed_mode_fields_with_legal_examples() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().join("recall-mixed-modes.db").to_str().unwrap())
                .await
                .unwrap(),
        );
        let tool = RecallTool::new(Arc::new(ContextEngine::new(
            store as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )));
        for args in [
            serde_json::json!({"event_id":"@e27","query":"货架","start_time":"2026-11-01T00:00:00Z"}),
            serde_json::json!({"event_id":"@e27","query":"货架","cursor":"cursor"}),
            serde_json::json!({"event_id":"@e27","query":"货架","json_pointer":"/path"}),
            serde_json::json!({"frame_id":"frame","query":"货架"}),
            serde_json::json!({"frame_id":"frame","offset":1}),
            serde_json::json!({"query":"货架","depth":1}),
            serde_json::json!({"query":"货架","offset":1}),
        ] {
            let error = execute_model_recall(&tool, "mixed", 0, args.clone())
                .await
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("{\""),
                "error needs a legal invocation example: {args}: {error}"
            );
        }
    }

    #[tokio::test]
    async fn recall_pairs_only_eligible_literal_hits_with_their_own_short_answer() {
        use crate::tool::CURRENT_PRINCIPAL_ID;
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("pairs.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        store
            .create_test_context(crate::memory::NewCognitiveContext {
                id: "ctx".into(),
                agent_id: "agent".into(),
                title: "Dialogue".into(),
            })
            .await
            .unwrap();
        let input = serde_json::json!({
            "context_id":"ctx","session_id":"a","principal_id":"p","root_turn_id":"q",
            "format_hash":"x".repeat(900),
            "text":format!("{} 采购单 ORBIT-042 原始材料 {}", "无关".repeat(800),"原文".repeat(800)),
        });
        let reply = serde_json::json!({
            "context_id":"ctx","session_id":"a","principal_id":"p","root_turn_id":"q",
            "text":"数量 87","delivery_kind":"turn_reply","model_output_visibility":"public",
            "disposition":"deliver","thread_kind":"dialogue_turn",
        });
        for (id, actor, ty, topic, payload) in [
            (
                "q",
                "User",
                crate::event::TYPE_USER_MESSAGE,
                "chat/user_message",
                input,
            ),
            (
                "ans",
                "Agent-Morphz",
                crate::event::TYPE_AGENT_CALL,
                "chat/reply",
                reply,
            ),
        ] {
            store
                .append(Event::new(
                    id.into(),
                    actor.into(),
                    ty.into(),
                    topic.into(),
                    payload.as_object().unwrap().clone(),
                ))
                .await
                .unwrap();
        }
        while store
            .project_recall_outbox_batch("paired-recall", 16)
            .await
            .unwrap()
            .claimed
            != 0
        {}
        let engine = ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )
        .with_recall_projection_store(store as Arc<dyn RecallProjectionStore>);
        let tool = RecallTool::new(Arc::new(engine));
        for (session, principal, through, resident, paired) in [
            ("a", "p", 2, vec![], true),
            ("b", "p", 2, vec![], false),
            ("a", "p2", 2, vec![], false),
            ("a", "p", 1, vec![], false),
            ("a", "p", 2, vec!["ans".to_string()], false),
        ] {
            let manifest = ContextViewManifest::context_wide("ctx", 0, through, resident, []);
            let output = CURRENT_SESSION_ID
                .scope(
                    session.into(),
                    CURRENT_PRINCIPAL_ID.scope(
                        Some(principal.into()),
                        CURRENT_CONTEXT_VIEW_MANIFEST.scope(
                            Some(Arc::new(manifest)),
                            CURRENT_CONTEXT_ID
                                .scope("ctx".into(), tool.execute(r#"{"query":"orbit-042"}"#)),
                        ),
                    ),
                )
                .await
                .unwrap();
            let page: serde_json::Value = serde_json::from_str(&output).unwrap();
            let hit = &page["matches"][0];
            assert_eq!(hit["event_id"], "@e1");
            assert!(hit["preview"]
                .as_str()
                .unwrap()
                .contains("采购单 ORBIT-042 原始材料"));
            assert_eq!(hit.get("historical_reply").is_some(), paired, "{output}");
            if paired {
                assert_eq!(
                    hit["historical_reply"],
                    serde_json::json!({"event_id":"@e2","text":"数量 87"})
                );
            }
        }
    }

    #[tokio::test]
    async fn recall_search_recommends_short_refs_only_for_observations() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("recall-reference-kinds.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        let mut observation = Event::new(
            "event:user-evidence".to_string(),
            "User".to_string(),
            crate::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": "recall-reference-context",
                "session_id": "recall-reference-session",
                "text": "visible evidence",
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        observation.timestamp = DateTime::parse_from_rfc3339("2026-08-16T09:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        store.append(observation).await.unwrap();

        let mut control_receipt = Event::new(
            "event:context-receipt".to_string(),
            "System-Executor".to_string(),
            crate::event::TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            serde_json::json!({
                "context_id": "recall-reference-context",
                "session_id": "recall-reference-session",
                "tool_name": "context_tx",
                "tool_status": "success",
                "text": "{\"status\":\"committed\"}",
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        control_receipt.timestamp = DateTime::parse_from_rfc3339("2026-08-16T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        store.append(control_receipt).await.unwrap();

        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        let tool = RecallTool::new(engine);
        let search = execute_model_recall(
            &tool,
            "recall-reference-context",
            2,
            serde_json::json!({
                "start_time": "2026-08-16T08:00:00Z",
                "end_time": "2026-08-16T11:00:00Z",
                "limit": 10,
            }),
        )
        .await
        .unwrap();
        let search: serde_json::Value = serde_json::from_str(&search).unwrap();
        let matches = search["matches"].as_array().unwrap();
        let observation = matches
            .iter()
            .find(|hit| hit["document_id"] == "event:user-evidence")
            .unwrap();
        let control_receipt = matches
            .iter()
            .find(|hit| hit["document_id"] == "event:context-receipt")
            .unwrap();
        assert_eq!(observation["event_id"], "@e1");
        assert_eq!(control_receipt["event_id"], "event:context-receipt");

        for hit in [observation, control_receipt] {
            let suggested = hit["suggested_recall"].clone();
            let recalled = execute_model_recall(&tool, "recall-reference-context", 2, suggested)
                .await
                .unwrap();
            let recalled: serde_json::Value = serde_json::from_str(&recalled).unwrap();
            assert_eq!(recalled["event_id"], hit["event_id"]);
        }

        let forged = execute_model_recall(
            &tool,
            "recall-reference-context",
            2,
            serde_json::json!({ "event_id": "@e2" }),
        )
        .await
        .unwrap_err();
        assert!(forged
            .to_string()
            .contains("does not identify a visible observation"));
    }

    #[tokio::test]
    async fn recall_ignores_empty_optional_selector_fields_from_compatible_proxies() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("recall-empty-fields.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        store
            .append(Event::new(
                "event:source".to_string(),
                "Tool".to_string(),
                crate::event::TYPE_TOOL_OUTPUT.to_string(),
                "chat/tool_output".to_string(),
                vec![
                    (
                        "session_id".to_string(),
                        serde_json::json!("recall-session"),
                    ),
                    ("text".to_string(), serde_json::json!("evidence")),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        let tool = RecallTool::new(engine);
        let result = execute_model_recall(
            &tool,
            "recall-session",
            1,
            serde_json::json!({
                "event_id": "event:source",
                "frame_id": "",
                "query": "",
                "offset": 0,
                "limit": 100
            }),
        )
        .await
        .unwrap();
        assert!(result.contains("evidence"));
    }

    #[tokio::test]
    async fn recall_time_range_can_page_without_guessing_keywords() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("recall-time-range.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        store
            .create_test_context(crate::memory::NewCognitiveContext {
                id: "recall-time-context".to_string(),
                agent_id: "recall-agent".to_string(),
                title: "Recall time".to_string(),
            })
            .await
            .unwrap();
        for (index, timestamp) in [
            "2026-08-04T09:00:00Z",
            "2026-08-04T10:00:00Z",
            "2026-08-04T11:00:00Z",
        ]
        .into_iter()
        .enumerate()
        {
            let mut event = Event::new(
                format!("event:time-{index}"),
                "User".to_string(),
                crate::event::TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                serde_json::json!({
                    "context_id": "recall-time-context",
                    "session_id": "recall-time-session",
                    "text": format!("时间事件 {index}"),
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            event.timestamp = chrono::DateTime::parse_from_rfc3339(timestamp)
                .unwrap()
                .with_timezone(&chrono::Utc);
            store.append(event).await.unwrap();
        }
        let engine = Arc::new(
            ContextEngine::new(
                Arc::clone(&store) as Arc<dyn EventStore>,
                OrchestratorConfig::default(),
            )
            .with_recall_projection_store(
                Arc::clone(&store) as Arc<dyn crate::memory::RecallProjectionStore>
            ),
        );
        let tool = RecallTool::new(engine);
        let first = execute_model_recall(
            &tool,
            "recall-time-context",
            3,
            serde_json::json!({
                "start_time": "2026-08-04T09:30:00Z",
                "end_time": "2026-08-04T12:00:00Z",
                "limit": 1
            }),
        )
        .await
        .unwrap();
        let first: serde_json::Value = serde_json::from_str(&first).unwrap();
        assert_eq!(first["matches"][0]["document_id"], "event:time-2");
        for timestamp in [
            first["start_time"].as_str().unwrap(),
            first["end_time"].as_str().unwrap(),
            first["matches"][0]["timestamp"].as_str().unwrap(),
        ] {
            assert!(chrono::DateTime::parse_from_rfc3339(timestamp).is_ok());
            assert!(!timestamp.ends_with('Z'), "model-facing time: {timestamp}");
        }
        let cursor = first["next_cursor"].as_str().unwrap();

        let second = execute_model_recall(
            &tool,
            "recall-time-context",
            3,
            serde_json::json!({
                "start_time": "2026-08-04T09:30:00Z",
                "end_time": "2026-08-04T12:00:00Z",
                "limit": 1,
                "cursor": cursor
            }),
        )
        .await
        .unwrap();
        let second: serde_json::Value = serde_json::from_str(&second).unwrap();
        assert_eq!(second["matches"][0]["document_id"], "event:time-1");
    }

    #[tokio::test]
    async fn model_recall_search_excludes_resident_content_without_principal_isolation() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("recall-residency.db");
        let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
        store
            .create_test_context(crate::memory::NewCognitiveContext {
                id: "recall-residency-context".to_string(),
                agent_id: "recall-residency-agent".to_string(),
                title: "Recall residency".to_string(),
            })
            .await
            .unwrap();
        for (id, principal_id, text) in [
            (
                "event:resident",
                "principal-a",
                "VISIBILITY-ORBIT already resident",
            ),
            (
                "event:preview",
                "principal-a",
                "VISIBILITY-ORBIT preview remains retrievable",
            ),
            (
                "event:swapped",
                "principal-b",
                "VISIBILITY-ORBIT another principal and swapped session",
            ),
        ] {
            store
                .append(Event::new(
                    id.to_string(),
                    "User".to_string(),
                    crate::event::TYPE_USER_MESSAGE.to_string(),
                    "chat/user_message".to_string(),
                    serde_json::json!({
                        "context_id": "recall-residency-context",
                        "session_id": if id == "event:swapped" {
                            "session-swapped"
                        } else {
                            "session-active"
                        },
                        "principal_id": principal_id,
                        "text": text,
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                ))
                .await
                .unwrap();
        }
        loop {
            let batch = store
                .project_recall_outbox_batch("recall-residency-worker", 16)
                .await
                .unwrap();
            if batch.claimed == 0 {
                break;
            }
        }
        let engine = Arc::new(
            ContextEngine::new(
                Arc::clone(&store) as Arc<dyn EventStore>,
                OrchestratorConfig::default(),
            )
            .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>),
        );
        let tool = RecallTool::new(engine);
        let manifest = ContextViewManifest::context_wide(
            "recall-residency-context",
            0,
            3,
            vec!["event:resident".to_string()],
            Vec::<String>::new(),
        );
        let search = CURRENT_CONTEXT_VIEW_MANIFEST
            .scope(
                Some(Arc::new(manifest)),
                CURRENT_CONTEXT_ID.scope(
                    "recall-residency-context".to_string(),
                    tool.execute(
                        &serde_json::json!({
                            "query": "VISIBILITY-ORBIT",
                            "limit": 10,
                        })
                        .to_string(),
                    ),
                ),
            )
            .await
            .unwrap();
        let search: serde_json::Value = serde_json::from_str(&search).unwrap();
        let ids = search["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hit| hit["document_id"].as_str().unwrap())
            .collect::<BTreeSet<_>>();
        assert!(!ids.contains("event:resident"));
        assert!(ids.contains("event:preview"));
        assert!(
            ids.contains("event:swapped"),
            "Principal identity and Session residency must not become an implicit Recall isolation boundary"
        );

        let exact = CURRENT_CONTEXT_VIEW_MANIFEST
            .scope(
                Some(Arc::new(ContextViewManifest::context_wide(
                    "recall-residency-context",
                    0,
                    3,
                    vec!["event:resident".to_string()],
                    Vec::<String>::new(),
                ))),
                CURRENT_CONTEXT_ID.scope(
                    "recall-residency-context".to_string(),
                    tool.execute(&serde_json::json!({ "event_id": "event:resident" }).to_string()),
                ),
            )
            .await
            .unwrap();
        assert!(exact.contains("already resident"));

        store
            .append(Event::new(
                "event:future".to_string(),
                "User".to_string(),
                crate::event::TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                serde_json::json!({
                    "context_id": "recall-residency-context",
                    "session_id": "session-future",
                    "principal_id": "principal-b",
                    "text": "VISIBILITY-ORBIT committed after the physical request",
                })
                .as_object()
                .unwrap()
                .clone(),
            ))
            .await
            .unwrap();
        let future = CURRENT_CONTEXT_VIEW_MANIFEST
            .scope(
                Some(Arc::new(ContextViewManifest::context_wide(
                    "recall-residency-context",
                    0,
                    3,
                    Vec::<String>::new(),
                    Vec::<String>::new(),
                ))),
                CURRENT_CONTEXT_ID.scope(
                    "recall-residency-context".to_string(),
                    tool.execute(&serde_json::json!({ "event_id": "event:future" }).to_string()),
                ),
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(future.contains("does not exist or is outside the current Context"));

        let routed_future = CURRENT_CONTEXT_VIEW_MANIFEST
            .scope(
                Some(Arc::new(ContextViewManifest::context_wide(
                    "recall-residency-context",
                    0,
                    3,
                    vec!["event:future".to_string()],
                    Vec::<String>::new(),
                ))),
                CURRENT_CONTEXT_ID.scope(
                    "recall-residency-context".to_string(),
                    tool.execute(&serde_json::json!({ "event_id": "event:future" }).to_string()),
                ),
            )
            .await
            .unwrap();
        assert!(
            routed_future.contains("committed after the physical request"),
            "an exact Event already routed into the physical request remains readable without broadening search beyond its frontier"
        );
    }

    #[test]
    fn query_preview_is_centered_on_the_match_and_reports_character_offset() {
        let text = format!("{}LANTERN-731{}", "前".repeat(800), "后".repeat(800));
        let (preview, offset) = query_preview(&text, "LANTERN-731", 500);
        assert_eq!(offset, Some(800));
        assert!(preview.contains("LANTERN-731"));
        assert_eq!(preview.chars().count(), 500);
    }

    #[tokio::test]
    async fn recall_is_logical_inline_and_excludes_target_schema_injection() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().join("recall-class.sqlite").to_str().unwrap())
                .await
                .unwrap(),
        );
        let engine = Arc::new(ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        ));
        let tool = Arc::new(RecallTool::new(engine));
        assert_eq!(tool.execution_class(), ToolExecutionClass::LogicalInline);

        let registry = crate::tool::Registry::new();
        registry.register(tool);
        assert!(registry.physical_tool_names().is_empty());
        let def = registry
            .definitions()
            .into_iter()
            .find(|entry| entry.name == "recall")
            .unwrap();
        assert!(
            def.parameters["properties"].get("target").is_none(),
            "LogicalInline recall must not receive physical target routing schema"
        );
    }
}
