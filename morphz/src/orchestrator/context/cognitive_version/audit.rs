//! Parent-only audit. An immutable directory + a selection bitmap replace
//! repeated ID lists. Never request the task, output, or patch text to render
//! an audit page. The directory belongs to the snapshot, not the branch.
use super::rewind::digest;
use super::snapshot::{with_native, Owner, SnapshotPage, BLOCK};
use super::*;
use serde_json::Value;
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForkAuditCollection {
    Summary,
    Mind,
    Inbox,
    PrunedEdges,
    Patch,
    Rounds,
    Sources,
}
impl ForkAuditCollection {
    fn slot(self) -> usize {
        match self {
            Self::Summary => 0,
            Self::Mind => 1,
            Self::Inbox => 2,
            Self::PrunedEdges => 3,
            Self::Patch => 4,
            Self::Rounds => 5,
            Self::Sources => 6,
        }
    }
    fn page(self, id: &str, pos: usize) -> String {
        format!("fork_{id}_audit_{}", self.slot() * 4096 + pos / BLOCK)
    }
}
const METADATA: u32 = 65000;
pub(super) fn metadata(id: &str) -> String {
    format!("fork_{id}_audit_{METADATA}")
}
pub(super) fn round_id(id: &str, n: u32) -> String {
    format!("fork_{id}_audit_{}", METADATA + n)
}
pub(super) fn redact(change: &CognitivePatch) -> ResultOf<Value> {
    let mut v = json!(change);
    for key in ["body", "text"] {
        if let Some(raw) = v.as_object_mut().unwrap().remove(key) {
            v["content_digest"] = json!(digest(&raw)?);
        }
    }
    Ok(v)
}
// 4,096 ordered members => at most 8 KiB per bitmap in readable JSON.
// The source lists below are bounded by the snapshot member limit.
pub(super) fn bitmap<'a>(
    selection: &CognitiveSelection,
    ids: impl Iterator<Item = &'a str> + Clone,
) -> ResultOf<String> {
    let picked = selection.select(ids.clone())?;
    Ok(ids
        .map(|id| if picked.contains(id) { '1' } else { '0' })
        .collect())
}
pub(super) struct Manifest {
    pub meta: Value,
    pub patch: Vec<Value>,
    pub pruned: Vec<String>,
}
impl Manifest {
    pub(super) fn pages(&self, id: &str) -> Vec<(String, Value)> {
        use ForkAuditCollection::*;
        let mut out = vec![(metadata(id), self.meta.clone())];
        out.extend(
            self.patch
                .chunks(BLOCK)
                .enumerate()
                .map(|(n, v)| (Patch.page(id, n * BLOCK), json!(v))),
        );
        out.extend(
            self.pruned
                .chunks(BLOCK)
                .enumerate()
                .map(|(n, v)| (PrunedEdges.page(id, n * BLOCK), json!(v))),
        );
        out
    }
}
impl Versions {
    pub(crate) async fn audit(
        &self,
        o: &Owner,
        id: &str,
        collection: ForkAuditCollection,
        cursor: Option<&str>,
        limit: usize,
    ) -> ResultOf<SnapshotPage> {
        use ForkAuditCollection::*;
        validated_id(id)?;
        if !id.starts_with("delegation_") || !(1..=50).contains(&limit) {
            return Err("invalid audit page".into());
        }
        with_native!(self, k, db, {
            let mut tx = k::begin_read(db).await?;
            let m = k::private(&self.workspace, &mut tx, o, &metadata(id))
                .await?
                .ok_or("audit unavailable")?;
            let snapshot = m["snapshot_id"].as_str().ok_or("invalid audit")?;
            let f = k::snapshot(
                &self.workspace,
                &mut tx,
                o,
                snapshot,
                &self.generation,
                true,
            )
            .await?;
            if m["version"] != f.info.manifest_digest {
                return Err("audit snapshot mismatch".into());
            }
            let state = k::fork_status(&mut tx, o, id).await?;
            let count = |key: &str| {
                m[key]
                    .as_u64()
                    .ok_or("invalid audit count")
                    .map(|x| x as usize)
            };
            let total = match collection {
                Summary => 1,
                Mind => f.counts[0],
                Inbox => f.counts[1],
                Sources => f.counts[3],
                Patch => count("patch_count")?,
                PrunedEdges => count("pruned_count")?,
                Rounds => count("max_rounds")?,
            };
            let token = |i: usize| {
                digest(&(
                    "fork-audit/v1",
                    id,
                    o,
                    &m["projection_digest"],
                    collection,
                    i,
                ))
            };
            let start = if let Some(c) = cursor {
                let (n, tag) = c.split_once(':').ok_or("invalid audit cursor")?;
                let pos = n.parse::<usize>()?;
                if pos >= total || token(pos)? != tag {
                    return Err("invalid audit cursor".into());
                }
                pos
            } else {
                0
            };
            let mut next = start;
            let mut items = Vec::new();
            let mut bytes = 0;
            let mut more = true;
            let mut blocks = 0;
            'pages: while next < total && items.len() < limit && blocks < 5 {
                blocks += 1;
                let (rows, skip) = match collection {
                    Summary => {
                        let mut row = m.clone();
                        row.as_object_mut()
                            .unwrap()
                            .retain(|k, _| k != "mind" && k != "inbox");
                        row["status"] = json!(state.0);
                        row["result_event_id"] = json!(state.1);
                        (vec![row], 0)
                    }
                    Rounds => {
                        let Some(row) =
                            k::private(&self.workspace, &mut tx, o, &round_id(id, next as u32 + 1))
                                .await?
                        else {
                            more = false;
                            break;
                        };
                        (vec![row], 0)
                    }
                    _ => {
                        let key = match collection {
                            Mind => SnapshotCollection::Mind.page(snapshot, next),
                            Inbox => SnapshotCollection::Inbox.page(snapshot, next),
                            Sources => SnapshotCollection::Sources.page(snapshot, next),
                            _ => collection.page(id, next),
                        };
                        let page = k::private(&self.workspace, &mut tx, o, &key)
                            .await?
                            .ok_or("missing audit page")?;
                        let rows = page.as_array().ok_or("invalid audit page")?;
                        if rows.len() != BLOCK.min(total - (next / BLOCK) * BLOCK) {
                            return Err("incomplete audit".into());
                        }
                        (rows.clone(), next % BLOCK)
                    }
                };
                for mut row in rows.into_iter().skip(skip) {
                    if matches!(collection, Mind | Inbox | Sources) {
                        let (set, i) = match collection {
                            Inbox => ("inbox", next),
                            Sources => (
                                "mind",
                                row["ordinal"].as_u64().ok_or("invalid source position")? as usize,
                            ),
                            _ => ("mind", next),
                        };
                        let mask = m[set].as_str().ok_or("bad selection")?;
                        if mask.as_bytes().get(i) == Some(&b'0') {
                            next += 1;
                            continue;
                        }
                        if mask.as_bytes().get(i) != Some(&b'1') {
                            return Err("missing selection".into());
                        }
                        if matches!(collection, Inbox) {
                            row["local_id"] = json!(fork::local_observation(
                                mask.as_bytes()[..i].iter().filter(|x| **x == b'1').count()
                            ));
                        }
                    }
                    bytes += serde_json::to_vec(&row)?.len() + 1;
                    if items.len() == limit || bytes > 32 * 1024 {
                        if items.is_empty() {
                            return Err("oversized audit metadata".into());
                        }
                        break 'pages;
                    }
                    items.push(row);
                    next += 1;
                }
            }
            tx.commit().await?;
            let mut fresh = db.acquire().await?;
            k::authorize(&self.workspace, &mut fresh, o, &f, &self.generation).await?;
            k::check_sources(&self.workspace, &mut fresh, &f.sources, &self.generation).await?;
            let next_cursor = if more && next < total {
                Some(format!("{next}:{}", token(next)?))
            } else {
                None
            };
            Ok(SnapshotPage { items, next_cursor })
        })
    }
}
