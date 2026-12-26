use crate::memory::*;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::Digest;
use unicode_normalization::UnicodeNormalization;

#[derive(Debug)]
pub struct PriorRecall<'a> {
    pub context: &'a str,
    pub route: &'a crate::tool::ToolCausalRoute,
    pub reference: &'a str,
    pub offset: usize,
    pub end: usize,
    pub through: u64,
    pub visibility: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RecallDocumentKind {
    Event,
    Frame,
}

impl RecallDocumentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Event => "event",
            Self::Frame => "frame",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecallDocument {
    pub context_id: String,
    pub document_kind: RecallDocumentKind,
    pub document_id: String,
    pub revision: u64,
    pub searchable_text: String,
    /// Read compatibility for projection work enqueued by the temporary
    /// chunked-index release. New documents always leave this empty and store
    /// the complete canonical text in `searchable_text`.
    #[serde(
        default,
        rename = "searchable_chunks",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub legacy_searchable_chunks: Vec<String>,
    pub preview: String,
    pub retired: bool,
    pub updated_sequence: u64,
    pub state_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecallSearchHit {
    pub document_kind: RecallDocumentKind,
    pub document_id: String,
    pub revision: u64,
    pub retired: bool,
    pub score: f64,
    pub preview: String,
    pub updated_sequence: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecallDocumentSearchRequest {
    pub context_id: String,
    /// Empty means chronological Event recall without a lexical predicate.
    pub normalized_query: Option<String>,
    pub start_time: Option<DateTime<Utc>>,
    pub end_time: Option<DateTime<Utc>>,
    /// Stable exclusive Event sequence boundary for backward pagination.
    pub before_sequence: Option<u64>,
    /// Inclusive physical Event-sequence boundary of the Context View which
    /// selected Recall. Event sequence is append identity, not causal order.
    /// This is independent from the pagination cursor: backends must reject
    /// documents beyond this sequence before ranking/LIMIT and must also
    /// enforce `event_visibility_snapshot` when the backend provides one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through_sequence: Option<u64>,
    /// Inclusive Mind revision of the physical Context View. Frame Recall
    /// documents use `updated_sequence` as a Mind-version clock, not an Event
    /// sequence, so this fence must remain separate from `through_sequence`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through_mind_version: Option<u64>,
    /// Backend-issued visibility snapshot for Events whose transaction may
    /// have reserved a sequence before the physical View but committed only
    /// afterwards. PostgreSQL uses `pg_snapshot`; SQLite leaves this empty
    /// because its single-writer commit order matches rowid order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_visibility_snapshot: Option<String>,
    /// Event documents already present in the exact model-visible Context
    /// View. Backends must apply these exclusions before LIMIT so a resident
    /// prefix cannot starve genuinely non-resident Recall candidates.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub excluded_event_ids: Vec<String>,
    /// Active Frame documents already present in the exact model-visible
    /// Mind. Retired Frames are intentionally absent from this set and remain
    /// Recall candidates.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub excluded_frame_ids: Vec<String>,
    pub limit: usize,
}

/// One physical-index candidate before Runtime-level coverage ranking.
///
/// The physical index is deliberately recall-first: an unquoted query may
/// match any query term.  Ranking and the minimum useful coverage policy live
/// above SQLite/PostgreSQL so both backends expose the same semantics.
#[derive(Debug, Clone)]
pub(crate) struct RecallSearchCandidate {
    pub hit: RecallSearchHit,
    pub searchable_text: String,
}

/// Applies backend-independent broad-recall ranking.
///
/// A multi-term query must normally cover at least two distinct terms.  If
/// that would erase every candidate, the strongest one-term candidates are
/// retained: Recall must degrade in precision, not silently become empty.
/// Fully quoted phrase queries have already been narrowed by the physical
/// index and therefore bypass this fallback policy.
pub(crate) fn rank_recall_candidates(
    mut candidates: Vec<RecallSearchCandidate>,
    query_terms: &[String],
    phrase: bool,
    exact_document_id: &str,
    limit: usize,
) -> Vec<RecallSearchHit> {
    use std::collections::{HashMap, HashSet};

    // Defensively coalesce duplicate backend candidates before applying the
    // shared ranking contract. A conforming whole-document index produces one
    // candidate here; keeping this guard makes backend mistakes non-visible to
    // callers without reintroducing physical chunk semantics.
    let mut merged = HashMap::<(String, String), RecallSearchCandidate>::new();
    for candidate in candidates.drain(..) {
        let key = (
            candidate.hit.document_kind.as_str().to_string(),
            candidate.hit.document_id.clone(),
        );
        match merged.entry(key) {
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(candidate);
            }
            std::collections::hash_map::Entry::Occupied(mut entry) => {
                let current = entry.get_mut();
                if candidate.hit.score > current.hit.score {
                    current.hit.score = candidate.hit.score;
                    current.hit.preview = candidate.hit.preview;
                }
                if !candidate.searchable_text.is_empty() {
                    if !current.searchable_text.is_empty() {
                        current.searchable_text.push(' ');
                    }
                    current.searchable_text.push_str(&candidate.searchable_text);
                }
            }
        }
    }
    candidates = merged.into_values().collect();

    let mut seen = HashSet::new();
    let terms = query_terms
        .iter()
        .filter(|term| seen.insert(term.as_str()))
        .collect::<Vec<_>>();
    let requested_terms = terms
        .iter()
        .map(|term| term.as_str())
        .collect::<HashSet<_>>();
    let total_weight = terms
        .iter()
        .map(|term| recall_term_weight(term))
        .sum::<f64>()
        .max(f64::EPSILON);

    let mut ranked = candidates
        .drain(..)
        .map(|candidate| {
            let stored_terms = candidate
                .searchable_text
                .split_whitespace()
                .collect::<Vec<_>>();
            let stored = stored_terms.iter().copied().collect::<HashSet<_>>();
            let matched = terms
                .iter()
                .filter(|term| stored.contains(term.as_str()))
                .collect::<Vec<_>>();
            let matched_count = matched.len();
            let coverage = matched
                .iter()
                .map(|term| recall_term_weight(term))
                .sum::<f64>()
                / total_weight;
            let density = stored_terms
                .iter()
                .filter(|term| requested_terms.contains(**term))
                .count() as f64
                / stored_terms.len().max(1) as f64;
            let exact = candidate.hit.document_id == exact_document_id;
            (candidate.hit, exact, matched_count, coverage, density)
        })
        .collect::<Vec<_>>();

    // Physical indexes only select candidates. Always verify at least one
    // exact canonical term in the authoritative text so a backend/index bug
    // (or the astronomically unlikely term-key collision) cannot surface a
    // false Recall result. An exact document-id lookup remains intentional.
    if !terms.is_empty() {
        ranked.retain(|(_, exact, matched, _, _)| *exact || *matched > 0);
    }

    let minimum_matches = usize::from(terms.len() > 1) + usize::from(!terms.is_empty());
    if !phrase && minimum_matches > 1 {
        let useful = ranked
            .iter()
            .filter(|(_, exact, matched, coverage, _)| {
                *exact || (*matched >= minimum_matches && *coverage >= 0.25)
            })
            .count();
        if useful > 0 {
            ranked.retain(|(_, exact, matched, coverage, _)| {
                *exact || (*matched >= minimum_matches && *coverage >= 0.25)
            });
        }
    }

    ranked.sort_by(|left, right| {
        right
            .1
            .cmp(&left.1)
            .then_with(|| right.3.total_cmp(&left.3))
            .then_with(|| right.2.cmp(&left.2))
            .then_with(|| right.4.total_cmp(&left.4))
            .then_with(|| right.0.score.total_cmp(&left.0.score))
            .then_with(|| right.0.updated_sequence.cmp(&left.0.updated_sequence))
            .then_with(|| left.0.document_id.cmp(&right.0.document_id))
    });
    ranked
        .into_iter()
        .take(limit.clamp(1, 100))
        .map(|(mut hit, exact, _, coverage, _)| {
            // The public score now has one backend-independent interpretation:
            // exact id first, otherwise distinct query-term coverage.
            hit.score = if exact { 1_000_000.0 } else { coverage };
            hit
        })
        .collect()
}

pub(crate) fn recall_match_preview(
    searchable_text: &str,
    query_terms: &[String],
    fallback: &str,
) -> String {
    const WIDTH: usize = RECALL_PREVIEW_MAX_CHARS;
    let normalized = normalize_recall_text(searchable_text);
    let first = query_terms
        .iter()
        .filter_map(|term| normalized.find(term).map(|offset| (offset, term)))
        .min_by_key(|(offset, _)| *offset);
    let Some((byte_offset, _)) = first else {
        return fallback.chars().take(WIDTH).collect();
    };
    let char_offset = normalized[..byte_offset].chars().count();
    let chars = searchable_text.chars().collect::<Vec<_>>();
    // A normalized prefix can expand (e.g. ligatures). The excerpt is
    // sliced from the original, potentially much shorter, message.
    let start = char_offset
        .saturating_sub(WIDTH / 3)
        .min(chars.len().saturating_sub(WIDTH));
    let end = (start + WIDTH).min(chars.len());
    let mut preview = chars[start..end].iter().collect::<String>();
    if start > 0 {
        preview.insert(0, '…');
    }
    if end < chars.len() {
        preview.push('…');
    }
    preview
}

fn recall_term_weight(term: &str) -> f64 {
    // A single CJK character is useful evidence but far less discriminating
    // than a complete word. Longer words receive a small, bounded advantage.
    match term.chars().count() {
        0 => 0.0,
        1 => 0.35,
        count => (count.min(6) as f64).sqrt(),
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LexicalSearchMode {
    /// Terms are segmented by the Runtime and indexed whole, so a query only
    /// matches on the same word boundaries the Projection was written with.
    SqliteFts5Segmented,
    /// PostgreSQL GIN over the complete Runtime-segmented term array. This
    /// needs no extension and avoids imposing `tsvector`'s value-size ceiling
    /// on an otherwise valid long Recall document.
    PostgresGinSegmented,
    /// Full-text acceleration is unavailable. The Runtime may still resolve an
    /// exact Recall document id, but must not silently scan every document
    /// with a substring `LIKE` query.
    ExactDocumentOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecallIndexCapability {
    pub mode: LexicalSearchMode,
    pub indexed: bool,
    pub unicode_normalization: String,
    /// Identifies the word segmenter that produced the stored terms. Changing
    /// it changes tokenization, so a Projection is only comparable against a
    /// query segmented by the same value and must otherwise be rebuilt.
    pub segmenter: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecallIndexAudit {
    pub context_id: String,
    pub capability: RecallIndexCapability,
    pub event_documents: u64,
    pub frame_documents: u64,
}

/// Result of one bounded, rebuildable Recall Projection outbox pass.
/// Events and Mind commits only enqueue work; this result describes the
/// independent projection work and is never part of domain correctness.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecallProjectionBatch {
    pub claimed: usize,
    pub projected: usize,
    pub skipped: usize,
    pub failed: usize,
}

/// Runtime-owned read model for an operator's acknowledgement of one derived
/// attention fact. The immutable source Event remains persisted.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AttentionAcknowledgementRecord {
    pub event_id: String,
    /// Immutable Event sequence that advanced this projection key. A zero
    /// value is used only by the synchronous command response before the
    /// committed projection is read back.
    #[serde(default)]
    pub event_sequence: u64,
    pub context_id: String,
    pub key: String,
    pub source_kind: String,
    pub source_id: String,
    pub source_revision: u64,
    pub acknowledged_by: String,
    pub rationale: Option<String>,
    pub acknowledged_at: DateTime<Utc>,
}

pub const RECALL_PREVIEW_MAX_CHARS: usize = 500;

/// Runtime diagnostics and transient scheduler protocol are deliberately not
/// lexical memory. Keeping this allow-list small prevents internal duplicate
/// events and large inspection payloads from dominating Recall.
pub fn event_has_recall_value(event: &crate::event::Event) -> bool {
    crate::event::assistant_call_has_tool_history(event)
        || (event.topic == "context/projected_observation"
            && event.actor == "System-ContextProjection"
            && matches!(
                event.payload.get("projection").and_then(|v| v.as_str()),
                Some("cognitive_rewind_v1" | "cognitive_normal_v1")
            ))
        || matches!(
            event.topic.as_str(),
            "chat/user_message"
                | "chat/steering"
                | "chat/reply"
                | "session/io_output"
                | "chat/tool_output"
                | "chat/file_change"
                | "chat/outbound_message"
                | "chat/session_signal"
                | "chat/context_tx_committed"
                | "runtime/thread_result"
                | "runtime/delegation_result"
        )
        || (event.topic == "runtime/dialogue_interrupted"
            && event
                .payload
                .get("text")
                .and_then(|v| v.as_str())
                .is_some_and(|t| !t.trim().is_empty()))
}

/// Deterministic lexical normalization shared by indexing and querying.
/// NFKC resolves common full-width/half-width variants while lowercase keeps
/// mixed Latin/Chinese lookup stable without inventing business synonyms.
pub fn normalize_recall_text(value: &str) -> String {
    value.nfkc().flat_map(char::to_lowercase).collect()
}

/// Content hash of a document's indexed form.
///
/// The Projection rebuild migration re-derives stored text under the current
/// segmenter, so it must produce the hash exactly the way the write path does.
pub fn recall_state_hash(searchable_text: &str, retired: bool) -> String {
    format!(
        "{:x}",
        sha2::Sha256::digest(format!("{searchable_text}\0{retired}").as_bytes())
    )
}

fn push_recall_text(output: &mut String, value: &str) {
    output.push_str(value);
}

fn collect_recall_scalars(value: &serde_json::Value, output: &mut String) {
    match value {
        serde_json::Value::String(value) => {
            push_recall_text(output, " ");
            push_recall_text(output, value);
        }
        serde_json::Value::Number(value) => {
            push_recall_text(output, " ");
            push_recall_text(output, &value.to_string());
        }
        serde_json::Value::Bool(value) => {
            push_recall_text(output, " ");
            push_recall_text(output, if *value { "true" } else { "false" });
        }
        serde_json::Value::Array(values) => {
            for value in values {
                collect_recall_scalars(value, output);
            }
        }
        serde_json::Value::Object(values) => {
            for value in values.values() {
                collect_recall_scalars(value, output);
            }
        }
        serde_json::Value::Null => {}
    }
}

/// By-ID reads and the assistant-call index must expose the same evidence.
/// Never fall back to an entire inference envelope (Seed, provider continuation,
/// view manifest, or audit data), even for legacy or empty calls.
pub(crate) fn recall_event_text(event: &crate::event::Event) -> String {
    if event.topic == "chat/assistant_call" {
        let text = event
            .payload
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return match event
            .payload
            .get("tool_calls")
            .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
        {
            Some(calls) if text.is_empty() => calls.to_string(),
            Some(calls) => format!("{text}\n{calls}"),
            None => text.to_owned(),
        };
    }
    if let Some(message) = crate::session_io::event_message(event) {
        return message.wire_data().json();
    }
    event
        .payload
        .get("text")
        .or_else(|| event.payload.get("delegation"))
        .and_then(|value| value.as_str())
        .filter(|text| !text.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| event.payload.get("tool_calls").map(ToString::to_string))
        .unwrap_or_else(|| serde_json::Value::Object(event.payload.clone()).to_string())
}

pub fn event_recall_document(
    event: &crate::event::Event,
    context_id: &str,
    sequence: u64,
) -> RecallDocument {
    event_recall_document_with_retired(event, context_id, sequence, false)
}

pub fn event_recall_document_with_retired(
    event: &crate::event::Event,
    context_id: &str,
    sequence: u64,
    retired: bool,
) -> RecallDocument {
    let mut readable = String::new();
    push_recall_text(
        &mut readable,
        &format!("{} {} {}", event.id, event.actor, event.topic),
    );
    if event.topic == "chat/assistant_call" {
        readable.push(' ');
        readable.push_str(&recall_event_text(event));
    } else {
        for value in event.payload.values() {
            collect_recall_scalars(value, &mut readable);
        }
    }
    let searchable_text = segment_recall_text(&readable);
    let preview = readable
        .chars()
        .take(RECALL_PREVIEW_MAX_CHARS)
        .collect::<String>();
    let state_hash = recall_state_hash(&searchable_text, retired);
    RecallDocument {
        context_id: context_id.to_string(),
        document_kind: RecallDocumentKind::Event,
        document_id: event.id.clone(),
        revision: 0,
        searchable_text,
        legacy_searchable_chunks: Vec::new(),
        preview,
        retired,
        updated_sequence: sequence,
        state_hash,
    }
}

/// Canonicalizes a Recall document prepared outside the Event projection.
///
/// `legacy_searchable_chunks` is consumed only when replaying work serialized by the
/// temporary chunked-index release. The resulting physical document always
/// contains the complete normalized text in one field.
pub fn canonicalize_recall_document(mut document: RecallDocument) -> RecallDocument {
    document.searchable_text = if document.legacy_searchable_chunks.is_empty() {
        segment_recall_text(&document.searchable_text)
    } else {
        lexical::merge_legacy_recall_chunks(&document.legacy_searchable_chunks)
    };
    document.legacy_searchable_chunks.clear();
    document.preview = document
        .preview
        .chars()
        .take(RECALL_PREVIEW_MAX_CHARS)
        .collect();
    document.state_hash = recall_state_hash(&document.searchable_text, document.retired);
    document
}
