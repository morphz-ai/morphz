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
    format!("fork_{id}_audit_{}", u64::from(METADATA) + u64::from(n))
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
                Rounds => k::latest_private_ordinal(
                    &self.workspace,
                    &mut tx,
                    o,
                    id,
                    "audit",
                    i64::from(METADATA) + 1,
                    LAST_ROUND_ORDINAL,
                )
                .await?
                .map_or(0, |n| (n - i64::from(METADATA)) as usize),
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

pub const SEALED_RESULT_PREVIEW_MAX_BYTES: usize = 24 * 1024;
const SEALED_ROUND_SCAN_CAP: u32 = 64;
const LAST_ROUND_ORDINAL: i64 = METADATA as i64 + u32::MAX as i64;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedForkSummary {
    pub model: Option<String>,
    pub requested_model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub max_rounds: u32,
    pub completed_rounds: u32,
    pub active_round: Option<u32>,
    pub frames: u32,
    pub observations: u32,
    pub historical: bool,
    pub execution_profile: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedForkRoundUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedForkAction {
    pub tool: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ok: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedForkRound {
    pub round: u32,
    pub model: Option<String>,
    pub status: String,
    pub elapsed_ms: u64,
    #[serde(default)]
    pub actions: Vec<SealedForkAction>,
    #[serde(default)]
    pub action_count: usize,
    #[serde(default)]
    pub repeated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<SealedForkRoundUsage>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedForkDetail {
    pub delegation_id: String,
    pub status: String,
    pub available: bool,
    pub historical: bool,
    pub model: Option<String>,
    pub requested_model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub max_rounds: u32,
    pub completed_rounds: u32,
    pub active_round: Option<u32>,
    pub frames: u32,
    pub observations: u32,
    pub execution_profile: Option<String>,
    pub rounds: Vec<SealedForkRound>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_preview: Option<String>,
    pub result_truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_chars: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
}

impl SealedForkDetail {
    pub fn unavailable(delegation: &crate::memory::DelegationRecord) -> Self {
        Self {
            delegation_id: delegation.id.clone(),
            status: delegation.status.as_str().to_string(),
            available: false,
            historical: delegation.task == historical::ORIGINAL,
            model: None,
            requested_model: None,
            reasoning_effort: None,
            max_rounds: 0,
            completed_rounds: 0,
            active_round: None,
            frames: 0,
            observations: 0,
            execution_profile: None,
            rounds: Vec::new(),
            result_preview: None,
            result_truncated: false,
            result_chars: None,
            failure_reason: None,
        }
    }
}

fn non_empty_str(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn u32_field(v: &Value, key: &str) -> u32 {
    v.get(key)
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(0)
}

fn parse_round_audit(ordinal: i64, row: &Value) -> SealedForkRound {
    let round = row
        .get("round")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or_else(|| (ordinal - i64::from(METADATA)).max(0) as u32);
    let usage = row
        .get("usage")
        .and_then(Value::as_object)
        .map(|u| SealedForkRoundUsage {
            input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
            output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
            reasoning_tokens: u
                .get("reasoning_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            total_tokens: u.get("total_tokens").and_then(Value::as_u64).unwrap_or(0),
        });
    SealedForkRound {
        round,
        model: non_empty_str(row, "model"),
        status: non_empty_str(row, "status").unwrap_or_else(|| "completed".to_string()),
        elapsed_ms: row.get("elapsed_ms").and_then(Value::as_u64).unwrap_or(0),
        actions: vec![],
        action_count: row["requested_tools"].as_u64().unwrap_or_default() as usize,
        repeated: false,
        usage,
    }
}

// Project committed steps only. Arguments, recalled text, paths outside the
// admitted file list, and free-form errors never become operator metadata.
fn project_step(round: &mut SealedForkRound, step: &Value, pins: &HashSet<&str>) {
    let Some(calls) = step["calls"].as_array() else {
        return;
    };
    round.action_count = calls.len();
    // Bound display metadata independently of execution, reporting the total.
    for (i, call) in calls.iter().take(32).enumerate() {
        let Some(tool @ ("read" | "recall" | "context_tx")) = call["func_name"].as_str() else {
            continue;
        };
        let mut action = SealedForkAction {
            tool: tool.to_string(),
            file: None,
            offset: None,
            page: None,
            ok: step["ok"][i].as_bool(),
        };
        if tool == "read" {
            if let Some(req) = call["arguments"]
                .as_str()
                .and_then(|a| crate::tool::resource_read::ReadRequest::parse(a).ok())
            {
                let reference = req.reference();
                if reference.source == "file" && pins.contains(reference.id.as_str()) {
                    action.file = reference
                        .id
                        .rsplit('/')
                        .next()
                        .map(|s| s.chars().take(160).collect());
                }
                action.offset = req.select.offset.or(req.offset);
                action.page = req.select.page;
            }
        }
        round.actions.push(action);
    }
}

fn truncate_preview(raw: &str, max_bytes: usize) -> (String, bool, usize) {
    let total_chars = raw.chars().count();
    if raw.len() <= max_bytes {
        return (raw.to_string(), false, total_chars);
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    (raw[..end].to_string(), true, total_chars)
}

#[test]
fn cognitive_fork_preview_preserves_short_and_bounds_long_unicode_answers() {
    let limit = SEALED_RESULT_PREVIEW_MAX_BYTES;
    let short = "未截断";
    assert_eq!(truncate_preview(short, limit), (short.to_owned(), false, 3));
    let raw = format!("x{}", "界".repeat(limit / 3 + 1));
    let (preview, truncated, total) = truncate_preview(&raw, limit);
    assert!(truncated && raw.starts_with(&preview));
    assert!(preview.len() <= limit && preview.len() + 3 > limit);
    assert_eq!(total, raw.chars().count());
}

impl Versions {
    pub(crate) async fn sealed_fork_summary(
        &self,
        delegation: &crate::memory::DelegationRecord,
    ) -> ResultOf<Option<SealedForkSummary>> {
        if delegation.context_scope != "cognitive_sealed" {
            return Ok(None);
        }
        let Some(principal) = delegation.initiating_principal_id.as_deref() else {
            return Ok(None);
        };
        if validated_id(&delegation.id).is_err() {
            return Ok(None);
        }
        let o = Owner {
            context: delegation.parent_context_id.clone(),
            session: delegation.parent_session_id.clone(),
            principal: principal.to_string(),
        };
        with_native!(self, k, db, {
            let mut tx = k::begin_read(db).await?;
            let Some(meta) =
                k::private(&self.workspace, &mut tx, &o, &metadata(&delegation.id)).await?
            else {
                return Ok(None);
            };
            if meta.get("delegation_id").and_then(Value::as_str) != Some(delegation.id.as_str()) {
                return Ok(None);
            }
            let max_rounds = u32_field(&meta, "max_rounds");
            let completed_rounds = {
                k::latest_private_ordinal(
                    &self.workspace,
                    &mut tx,
                    &o,
                    &delegation.id,
                    "audit",
                    i64::from(METADATA + 1),
                    LAST_ROUND_ORDINAL,
                )
                .await?
                .map(|ord| (ord - i64::from(METADATA)).max(0) as u32)
                .unwrap_or(0)
            };
            let active_round = if delegation.status == crate::memory::DelegationStatus::Running {
                k::latest_private_ordinal(
                    &self.workspace,
                    &mut tx,
                    &o,
                    &delegation.id,
                    "request",
                    1,
                    i64::from(u32::MAX),
                )
                .await?
                .and_then(|ord| u32::try_from(ord).ok())
                .filter(|req| *req > completed_rounds)
            } else {
                None
            };
            tx.commit().await?;
            Ok(Some(SealedForkSummary {
                model: non_empty_str(&meta, "model"),
                requested_model: non_empty_str(&meta, "requested_model"),
                reasoning_effort: non_empty_str(&meta, "reasoning_effort"),
                max_rounds,
                completed_rounds,
                active_round,
                frames: u32_field(&meta, "frames"),
                observations: u32_field(&meta, "observations"),
                historical: meta.get("evaluation").is_some_and(Value::is_object)
                    || delegation.task == historical::ORIGINAL,
                execution_profile: non_empty_str(&meta, "execution"),
            }))
        })
    }

    pub(crate) async fn sealed_fork_detail(
        &self,
        delegation: &crate::memory::DelegationRecord,
        include_result: bool,
    ) -> ResultOf<SealedForkDetail> {
        let Some(principal) = delegation.initiating_principal_id.as_deref() else {
            return Ok(SealedForkDetail::unavailable(delegation));
        };
        if delegation.context_scope != "cognitive_sealed" || validated_id(&delegation.id).is_err() {
            return Ok(SealedForkDetail::unavailable(delegation));
        }
        let o = Owner {
            context: delegation.parent_context_id.clone(),
            session: delegation.parent_session_id.clone(),
            principal: principal.to_string(),
        };
        with_native!(self, k, db, {
            let mut tx = k::begin_read(db).await?;
            let Some(meta) =
                k::private(&self.workspace, &mut tx, &o, &metadata(&delegation.id)).await?
            else {
                return Ok(SealedForkDetail::unavailable(delegation));
            };
            if meta.get("delegation_id").and_then(Value::as_str) != Some(delegation.id.as_str()) {
                return Ok(SealedForkDetail::unavailable(delegation));
            }
            let max_rounds = u32_field(&meta, "max_rounds");
            let completed_rounds = k::latest_private_ordinal(
                &self.workspace,
                &mut tx,
                &o,
                &delegation.id,
                "audit",
                i64::from(METADATA) + 1,
                LAST_ROUND_ORDINAL,
            )
            .await?
            .map_or(0, |n| (n - i64::from(METADATA)) as u32);
            let mut rounds = if completed_rounds > 0 {
                k::list_private_range(
                    &self.workspace,
                    &mut tx,
                    &o,
                    &delegation.id,
                    "audit",
                    i64::from(METADATA)
                        + i64::from(completed_rounds.saturating_sub(SEALED_ROUND_SCAN_CAP))
                        + 1,
                    i64::from(METADATA) + i64::from(completed_rounds),
                    i64::from(SEALED_ROUND_SCAN_CAP),
                )
                .await?
                .into_iter()
                .map(|(ord, row)| parse_round_audit(ord, &row))
                .collect::<Vec<_>>()
            } else {
                Vec::new()
            };
            if rounds.iter().any(|r| r.status == "continued") {
                let steps = k::list_private_range(
                    &self.workspace,
                    &mut tx,
                    &o,
                    &delegation.id,
                    "step",
                    i64::from(completed_rounds.saturating_sub(SEALED_ROUND_SCAN_CAP)) + 1,
                    i64::from(completed_rounds),
                    i64::from(SEALED_ROUND_SCAN_CAP),
                )
                .await?;
                let start = if steps.iter().any(|(_, step)| {
                    step["calls"]
                        .as_array()
                        .is_some_and(|cc| cc.iter().any(|c| c["func_name"] == "read"))
                }) {
                    k::private(
                        &self.workspace,
                        &mut tx,
                        &o,
                        &format!("fork_{}_start_0", delegation.id),
                    )
                    .await?
                } else {
                    None
                };
                let pins = start
                    .as_ref()
                    .and_then(|v| v["start"]["spec"]["execution"]["files"].as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(|p| p["path"].as_str())
                    .collect::<HashSet<_>>();
                let mut seen = HashSet::new();
                for (ordinal, step) in &steps {
                    if let Ok(i) = rounds.binary_search_by_key(ordinal, |r| i64::from(r.round)) {
                        project_step(&mut rounds[i], step, &pins);
                        rounds[i].repeated = step["after"]
                            .as_str()
                            .is_some_and(|hash| !seen.insert(hash));
                    }
                }
            }
            rounds.reverse();
            let active_round = if delegation.status == crate::memory::DelegationStatus::Running {
                k::latest_private_ordinal(
                    &self.workspace,
                    &mut tx,
                    &o,
                    &delegation.id,
                    "request",
                    1,
                    i64::from(u32::MAX),
                )
                .await?
                .and_then(|ord| u32::try_from(ord).ok())
                .filter(|req| *req > completed_rounds)
            } else {
                None
            };
            let mut result_preview = None;
            let mut result_truncated = false;
            let mut result_chars = None;
            if include_result && delegation.status == crate::memory::DelegationStatus::Completed {
                if let Some(done) = k::private(
                    &self.workspace,
                    &mut tx,
                    &o,
                    &format!("fork_{}_result_0", delegation.id),
                )
                .await?
                {
                    if done.get("delegation_id").and_then(Value::as_str)
                        == Some(delegation.id.as_str())
                        && done.get("projection_digest") == meta.get("projection_digest")
                        && done.get("version_digest") == meta.get("version")
                    {
                        if let Some(raw) = done.get("result").and_then(Value::as_str) {
                            let (preview, truncated, chars) =
                                truncate_preview(raw, SEALED_RESULT_PREVIEW_MAX_BYTES);
                            result_preview = Some(preview);
                            result_truncated = truncated;
                            result_chars = Some(chars);
                        }
                    }
                }
            }
            let failure_reason = if delegation.status == crate::memory::DelegationStatus::Failed {
                k::private(
                    &self.workspace,
                    &mut tx,
                    &o,
                    &format!("fork_{}_result_1", delegation.id),
                )
                .await?
                .and_then(|failure| non_empty_str(&failure, "reason"))
            } else {
                None
            };
            tx.commit().await?;
            Ok(SealedForkDetail {
                delegation_id: delegation.id.clone(),
                status: delegation.status.as_str().to_string(),
                available: true,
                historical: meta.get("evaluation").is_some_and(Value::is_object)
                    || delegation.task == historical::ORIGINAL,
                model: non_empty_str(&meta, "model"),
                requested_model: non_empty_str(&meta, "requested_model"),
                reasoning_effort: non_empty_str(&meta, "reasoning_effort"),
                max_rounds,
                completed_rounds,
                active_round,
                frames: u32_field(&meta, "frames"),
                observations: u32_field(&meta, "observations"),
                execution_profile: non_empty_str(&meta, "execution"),
                rounds,
                result_preview,
                result_truncated,
                result_chars,
                failure_reason,
            })
        })
    }
}
