//! Shared lexical pages only cover inherited observations and current frames.
//! All other Events still use the native outbox. A fixed-size directory
//! routes a query to immutable postings; no live parent index is consulted.
use super::writable::{Manifest, Pack, Root};
use super::*;
use crate::memory::{
    recall_match_preview, RecallDocumentKind, RecallSearchCandidate, RecallSearchHit,
};
pub(super) type Entries = BTreeMap<String, Vec<String>>;
const MAX_DOCS: usize = 4096 + 768;
const MAX_TERMS: usize = 65536;
const MAX_INDEX: usize = 16 * 1024 * 1024;
const SHARDS: usize = 16;
#[derive(Serialize, Deserialize)]
pub(super) struct Directory {
    pub(super) shards: BTreeMap<usize, Manifest>,
    pub(super) docs: BTreeMap<usize, Manifest>,
    pub(super) count: usize,
    // Event material never changes. The writable Mind, including rollbacks,
    // owns the retirement status of local inherited observation slots.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub(super) retired_inbox: BTreeSet<u16>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Indexed {
    pub(super) id: String,
    pub(super) revision: u64,
    pub(super) retired: bool,
    pub(super) sequence: u64,
    pub(super) text: Manifest,
    pub(super) slot: usize,
}
pub(super) fn bucket(term: &str) -> usize {
    Sha256::digest(term.as_bytes())[0] as usize % SHARDS
}
pub(crate) fn inherited_event(ctx: &str, id: &str) -> bool {
    ctx.strip_prefix("delegate-context-cow_")
        .zip(id.strip_prefix("fork_event_cow_"))
        .is_some_and(|(scope, key)| {
            key.strip_prefix(scope)
                .and_then(|s| s.strip_prefix('_'))
                .is_some_and(|n| n.parse::<usize>().is_ok())
        })
}
pub(crate) fn shared_doc(d: &RecallDocument) -> bool {
    writable::is_branch(&d.context_id)
        && (d.document_kind == RecallDocumentKind::Frame
            || inherited_event(&d.context_id, &d.document_id))
}

pub(super) struct Built {
    pub(super) pack: Pack,
    pub(super) pointer: Root,
}
impl Built {
    pub(super) fn create(
        scope: &str,
        ctx: &str,
        kind: &str,
        docs: &[RecallDocument],
    ) -> ResultOf<Self> {
        Self::build(scope, ctx, kind, docs, BTreeSet::new())
    }
    pub(super) fn frames(scope: &str, ctx: &str, state: &MindState) -> ResultOf<Self> {
        let mut retired = BTreeSet::new();
        for id in &state.retired {
            if inherited_event(ctx, id) {
                let n = id
                    .rsplit('_')
                    .next()
                    .ok_or("missing local slot")?
                    .parse::<u16>()?;
                if n >= 768 {
                    return Err("invalid inherited observation slot".into());
                }
                retired.insert(n);
            }
        }
        Self::build(
            scope,
            ctx,
            "frame",
            &all_frame_recall_documents(ctx, state),
            retired,
        )
    }
    fn build(
        scope: &str,
        ctx: &str,
        kind: &str,
        docs: &[RecallDocument],
        retired_inbox: BTreeSet<u16>,
    ) -> ResultOf<Self> {
        let domain = rewind::digest(&("fork/index/v1", scope, kind))?;
        let scope = domain.as_str();
        if docs.len() > MAX_DOCS {
            return Err("fork lexical document budget".into());
        }
        let mut remaining = MAX_INDEX;
        let mut pack = Pack::default();
        let mut shards = BTreeMap::<usize, Entries>::new();
        let mut batches = BTreeMap::<usize, Vec<_>>::new();
        let mut terms = 0;
        for d in docs {
            let canonical = crate::memory::canonicalize_recall_document(d.clone());
            // A projected observation has a public, branch-local identity.
            // Never persist the private pointer in a lexical document.
            let id = if kind == "event" {
                d.document_id
                    .rsplit_once('_')
                    .ok_or("missing local observation slot")?
                    .1
                    .to_owned()
            } else {
                d.document_id.clone()
            };
            let rendered = canonical.searchable_text;
            if id.len() > 512 {
                return Err("fork lexical key too long".into());
            }
            remaining = remaining
                .checked_sub(rendered.len())
                .ok_or("fork index byte limit")?;
            let mut seen = HashSet::new();
            for term in rendered.split_whitespace() {
                if !seen.insert(term) {
                    continue;
                }
                let h = term_key(term);
                let postings = shards
                    .entry(bucket(term))
                    .or_default()
                    .entry(h)
                    .or_default();
                if postings.is_empty() {
                    terms += 1;
                    if terms > MAX_TERMS {
                        return Err("fork index term budget".into());
                    }
                }
                remaining = remaining
                    .checked_sub(id.len() + 4)
                    .ok_or("fork posting budget")?;
                postings.push(id.clone());
            }
            batches.entry(bucket(&id)).or_default().push((
                id,
                d.revision,
                d.retired,
                d.updated_sequence,
                rendered,
                canonical.preview,
            ));
        }
        let mut entries = BTreeMap::new();
        for (shard, mut items) in batches {
            items.sort_unstable_by(|a, b| a.0.cmp(&b.0));
            let mut list = Vec::with_capacity(items.len());
            let mut rest = items.as_slice();
            while !rest.is_empty() {
                let mut bytes = 0;
                let count = rest
                    .iter()
                    .take(32)
                    .take_while(|(_, _, _, _, text, preview)| {
                        bytes += text.len() + preview.len() + 8;
                        bytes <= 48 * 1024
                    })
                    .count()
                    .max(1);
                let (group, tail) = rest.split_at(count);
                let text = pack.value(
                    scope,
                    &group
                        .iter()
                        .map(|(_, _, _, _, text, preview)| (text, preview))
                        .collect::<Vec<_>>(),
                )?;
                for (slot, (id, revision, retired, sequence, _, _)) in group.iter().enumerate() {
                    list.push(Indexed {
                        id: id.clone(),
                        revision: *revision,
                        retired: *retired,
                        sequence: *sequence,
                        slot,
                        text: text.clone(),
                    });
                }
                rest = tail;
            }
            entries.insert(shard, list);
        }
        let shards = shards
            .into_iter()
            .map(|(k, v)| Ok((k, pack.value(scope, &v)?)))
            .collect::<ResultOf<_>>()?;
        let directory = entries
            .into_iter()
            .map(|(k, v)| Ok((k, pack.value(scope, &v)?)))
            .collect::<ResultOf<_>>()?;
        let m = pack.value(
            scope,
            &Directory {
                shards,
                docs: directory,
                count: docs.len(),
                retired_inbox,
            },
        )?;
        let pointer = Root::bind(ctx, kind, m)?;
        Ok(Self { pack, pointer })
    }
}
pub(super) fn term_key(term: &str) -> String {
    format!("{:x}", Sha256::digest(term.as_bytes()))
}
pub(super) fn candidate(
    doc: &Indexed,
    event: Option<&Event>,
    text: (String, String),
    terms: &[String],
    phrase: bool,
    query: &str,
) -> Option<RecallSearchCandidate> {
    let (searchable_text, preview) = text;
    let id = event.map_or_else(|| doc.id.clone(), |e| e.id.clone());
    if !terms.is_empty()
        && phrase
        && !format!(" {searchable_text} ").contains(&format!(" {} ", terms.join(" ")))
    {
        return None;
    }
    let preview = recall_match_preview(&searchable_text, terms, &preview);
    Some(RecallSearchCandidate {
        searchable_text,
        hit: RecallSearchHit {
            document_kind: if event.is_some() {
                RecallDocumentKind::Event
            } else {
                RecallDocumentKind::Frame
            },
            revision: doc.revision,
            retired: doc.retired,
            occurred_at: event.map(|e| e.timestamp),
            score: if id == query { 1000000.0 } else { 1.0 },
            updated_sequence: event.and_then(|e| e.sequence).unwrap_or(doc.sequence),
            document_id: id,
            preview,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cognitive_fork_empty_indices_have_independent_pins() -> ResultOf<()> {
        let ctx = format!("delegate-context-cow_{}", "1".repeat(64));
        let frame = Built::create("source", &ctx, "frame", &[])?;
        let event = Built::create("source", &ctx, "event", &[])?;
        let sibling = Built::create("source", &ctx.replace('1', "2"), "frame", &[])?;
        assert_eq!(frame.pointer.data, sibling.pointer.data);
        assert_ne!(frame.pointer.seal, sibling.pointer.seal);
        assert!(!event
            .pack
            .blocks
            .keys()
            .any(|k| frame.pack.blocks.contains_key(k)));
        Ok(())
    }
}
