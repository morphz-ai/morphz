//! Native, atomic delegation handoff. A branch is never runnable until
//! the scheduler signal, its commitment, authority and initialized Context
//! have all committed. Reads authorize against the original binding epoch.
use crate::context_state::MindState;
use crate::event::Event;
use crate::memory::cognitive_snapshot::{hash, Snapshot};
use crate::orchestrator::context::cognitive_fork::{Execution, InitialContext};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::Row;
type Error = Box<dyn std::error::Error + Send + Sync>;

pub(crate) const SCHEMA:&[&str]=&[
    "CREATE TABLE IF NOT EXISTS cognitive_payloads(digest TEXT PRIMARY KEY,body TEXT NOT NULL,bytes BIGINT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS cognitive_projection_refs(
        event_id TEXT PRIMARY KEY,context_id TEXT NOT NULL,digest TEXT NOT NULL REFERENCES cognitive_payloads(digest))",
    "CREATE INDEX IF NOT EXISTS idx_projection_reference_gc ON cognitive_projection_refs(digest,event_id)",
    "CREATE TABLE IF NOT EXISTS cognitive_branches (
        context_id TEXT PRIMARY KEY REFERENCES cognitive_contexts(id),
        session_id TEXT NOT NULL UNIQUE, delegation_id TEXT NOT NULL UNIQUE,
        source_id TEXT NOT NULL REFERENCES cognitive_snapshots(id), request_hash TEXT NOT NULL,
        execution TEXT NOT NULL, receipt TEXT NOT NULL,start_event_id TEXT NOT NULL UNIQUE)",
    "CREATE INDEX IF NOT EXISTS idx_cognitive_branches_source ON cognitive_branches(source_id,context_id)",
    "CREATE TABLE IF NOT EXISTS cognitive_retention (
        context_id TEXT PRIMARY KEY REFERENCES cognitive_branches(context_id),
        digest TEXT NOT NULL,done BIGINT NOT NULL CHECK(done IN (0,1)))",
    "CREATE TABLE IF NOT EXISTS cognitive_branch_audit (
        context_id TEXT PRIMARY KEY REFERENCES cognitive_branches(context_id),
        mind_all BIGINT NOT NULL,inbox_all BIGINT NOT NULL,execution_count BIGINT NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS cognitive_branch_changes (
        context_id TEXT NOT NULL REFERENCES cognitive_branch_audit(context_id),collection BIGINT NOT NULL,
        identity TEXT NOT NULL,ordinal BIGINT NOT NULL,descriptor TEXT NOT NULL,PRIMARY KEY(context_id,collection,identity))",
    "CREATE INDEX IF NOT EXISTS idx_branch_changes_ordinal ON cognitive_branch_changes(context_id,collection,ordinal)",
    "CREATE TABLE IF NOT EXISTS cognitive_dispatches (
        context_id TEXT NOT NULL REFERENCES cognitive_branches(context_id),
        activation_id TEXT NOT NULL, attempt_id TEXT NOT NULL, PRIMARY KEY(context_id,activation_id))",
    "CREATE TABLE IF NOT EXISTS cognitive_material (
        digest TEXT PRIMARY KEY, body TEXT NOT NULL, bytes BIGINT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS cognitive_material_terms (
        digest TEXT NOT NULL REFERENCES cognitive_material(digest), term TEXT NOT NULL, PRIMARY KEY(digest,term))",
    "CREATE TABLE IF NOT EXISTS cognitive_observations (
        context_id TEXT NOT NULL REFERENCES cognitive_branches(context_id),ordinal BIGINT NOT NULL,
        digest TEXT NOT NULL REFERENCES cognitive_material(digest), event_id TEXT NOT NULL UNIQUE,
        PRIMARY KEY(context_id,ordinal))",
    "CREATE INDEX IF NOT EXISTS idx_cognitive_material_gc ON cognitive_observations(digest,context_id,ordinal)",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Material {
    pub(crate) text: String,
    pub(crate) constructed: bool,
}

#[derive(Debug, Clone)]
pub struct DelegationSeed {
    pub(crate) delegation_id: String,
    pub(crate) source: String,
    pub(crate) target: String,
    pub(crate) source_version: u64,
    pub(crate) source_hash: String,
    pub(crate) base: MindState,
    pub(crate) extra_protected: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct ParentFence {
    pub root: String,
    pub thread: String,
    pub activation: String,
}

#[derive(Debug, Clone)]
pub struct Commission {
    pub(crate) pinned: Snapshot,
    pub(crate) base: MindState,
    pub(crate) state: MindState,
    pub(crate) observations: Vec<Material>,
    pub(crate) plan: InitialContext,
    pub(crate) execution: Execution,
    pub(crate) pruned_edges: Vec<String>,
    pub(crate) constructed: Vec<String>,
    pub(crate) constructed_edges: Vec<String>,
    pub(crate) task: String,
    pub(crate) success_when: Option<String>,
    pub(crate) model: Option<String>,
    pub(crate) reasoning_effort: Option<String>,
    pub(crate) mode: String,
    pub(crate) command: String,
    pub(crate) active_limit: usize,
    pub(crate) parent_route: ParentFence,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AuditKind {
    Mind,
    Inbox,
    Relations,
    Patch,
    Execution,
    Sources,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuditRequest {
    pub delegation_id: String,
    pub collection: AuditKind,
    pub limit: usize,
    pub cursor: Option<String>,
}

// Retention is a privileged Host decision, never a model tool. It has its
// own CAS and durable continuation; a cancelled/archived Session alone
// never authorizes a collection.
#[derive(Clone, Debug)]
pub struct EndRetention {
    pub owner: crate::memory::cognitive_snapshot::Scope,
    pub delegation_id: String,
    pub expected_initial_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetentionReceipt {
    pub context_id: String,
    pub complete: bool,
    pub rows_reclaimed: u64,
}

// Stable branch ordering: visible inherited frames, private frames,
// selected observations, then branch event history. The continuation
// never serializes the parent's ordinal or digest.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct BranchSeek {
    pub layer: u8,
    pub after: String,
    pub version: u64,
    pub through: Option<u64>,
    pub visibility: Option<String>,
    pub binding: String,
}
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct BranchMatches {
    pub hits: Vec<crate::memory::RecallSearchHit>,
    pub next: Option<BranchSeek>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditPage {
    pub reconstructible: bool,
    pub receipt: BranchReceipt,
    pub status: String,
    pub result_event_id: Option<String>,
    pub items: Vec<serde_json::Value>,
    pub next_cursor: Option<String>,
}

fn audit_cursor(
    scope: &crate::memory::cognitive_snapshot::Scope,
    page: &AuditRequest,
    receipt: &BranchReceipt,
    n: i64,
) -> Result<String, Error> {
    Ok(format!(
        "{n}.{}",
        hash(b"fork-audit-v1", &(scope, page.collection, receipt, n))?
    ))
}
type AuditItem = (i64, String, i64, String);

fn audit_changes(request: &Commission) -> Result<(i64, i64, Vec<AuditItem>), Error> {
    use crate::orchestrator::context::cognitive_fork::Selection;
    let mut items = Vec::new();
    let mut selection = |kind, s: &Selection| {
        let (default, ids) = match s {
            Selection::All { exclude } => (1, exclude),
            Selection::Only { include } => (0, include),
        };
        items.extend(ids.iter().map(|id| (kind, id.clone(), 0, "{}".to_owned())));
        default
    };
    let mind = selection(0, &request.plan.mind);
    let inbox = selection(2, &request.plan.inbox);
    // Only edits change the initial source relation independently of
    // visibility. Mark those endpoints, not every inherited source pair.
    let mut changed = std::collections::BTreeSet::new();
    for step in &request.plan.patch {
        use crate::orchestrator::context::cognitive_fork::Patch;
        match step {
            Patch::RemoveFrame { id } => {
                changed.insert((6, id.clone()));
            }
            Patch::ReplaceFrame { id, .. } => {
                changed.insert((5, id.clone()));
            }
            _ => {}
        }
    }
    items.extend(
        changed
            .into_iter()
            .map(|(kind, id)| (kind, id, 0, "{}".into())),
    );
    items.extend(
        request
            .pruned_edges
            .iter()
            .map(|id| (1, id.clone(), 0, "{}".to_owned())),
    );
    for (i, op) in request.plan.patch.iter().enumerate() {
        let mut descriptor = serde_json::to_value(op)?;
        for field in ["body", "text"] {
            if let Some(content) = descriptor.get_mut(field) {
                *content = serde_json::json!({"digest":hash(b"fork-patch-v1",content)?});
            }
        }
        items.push((3, i.to_string(), i as i64, descriptor.to_string()));
    }
    Ok((mind, inbox, items))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BranchReceipt {
    pub delegation_id: String,
    pub context_id: String,
    pub session_id: String,
    pub snapshot_id: String,
    pub manifest_digest: String,
    pub initial_digest: String,
    pub task_digest: String,
    pub selected_mind: usize,
    pub selected_inbox: usize,
    pub specification_digest: String,
    /// Commit to the selected policy and immutable project, never a host path.
    pub environment_digest: String,
    pub pruned_relations: usize,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub profile: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BranchPolicy {
    pub(crate) context_id: String,
    pub(crate) session_id: String,
    pub(crate) start_event_id: String,
    pub(crate) execution: Execution,
    pub(crate) principal_id: String,
}

#[derive(Debug, Clone)]
pub struct Handoff {
    pub audit: Option<Event>,
    pub receipt: BranchReceipt,
    pub start: Option<Event>,
}

impl BranchPolicy {
    pub(crate) fn allows_tool(&self, name: &str) -> bool {
        match &self.execution {
            Execution::Normal {} => name != "fork_workspace",
            Execution::Sealed {} => matches!(name, "context_tx" | "recall" | "no_reply"),
            Execution::Independent { .. } => matches!(
                name,
                "context_tx" | "recall" | "no_reply" | "fork_workspace"
            ),
        }
    }
}

impl Execution {
    pub(crate) fn profile(&self) -> &'static str {
        match self {
            Self::Normal { .. } => "normal",
            Self::Sealed { .. } => "sealed",
            Self::Independent { .. } => "independent",
        }
    }
}
pub(crate) fn reject_external(ids: &[&str]) -> Result<(), Error> {
    if ids.iter().any(|id| restricted(id)) {
        return Err("Isolated branch rejects external input".into());
    }
    Ok(())
}

pub(crate) fn restricted(id: &str) -> bool {
    (id.starts_with("fork-ctx-") && !id.starts_with("fork-ctx-normal-"))
        || (id.starts_with("fork-session-") && !id.starts_with("fork-session-normal-"))
}

pub(crate) fn ids(command: &str, execution: &Execution) -> (String, String) {
    let prefix = if matches!(execution, Execution::Normal {}) {
        "normal-"
    } else {
        ""
    };
    (
        format!("fork-ctx-{prefix}{command}"),
        format!("fork-session-{prefix}{command}"),
    )
}

impl Commission {
    fn receipt(&self) -> Result<BranchReceipt, Error> {
        if self.command.len() != 64
            || !self.command.bytes().all(|v| v.is_ascii_hexdigit())
            || self.plan.snapshot_id != self.pinned.receipt.snapshot_id
            || self.state.version != 0
            || self.task.trim().is_empty()
            || self.active_limit == 0
            || !matches!(self.mode.as_str(), "attached" | "detached")
        {
            return Err("Invalid branch commission".into());
        }
        Ok(BranchReceipt {
            delegation_id: format!("delegation_{}", self.command),
            context_id: ids(&self.command, &self.execution).0,
            session_id: ids(&self.command, &self.execution).1,
            snapshot_id: self.plan.snapshot_id.clone(),
            manifest_digest: self.pinned.receipt.manifest_digest.clone(),
            initial_digest: hash(
                b"branch-projection-v1",
                &(
                    &self.state,
                    &self.observations,
                    &self.constructed,
                    &self.constructed_edges,
                ),
            )?,
            task_digest: hash(b"branch-task-v1", &self.task)?,
            environment_digest: hash(b"branch-environment-v1", &self.execution)?,
            specification_digest: hash(
                b"branch-spec-v1",
                &(&self.plan, &self.execution, &self.mode, &self.success_when),
            )?,
            selected_mind: self.state.frames.len(),
            pruned_relations: self.pruned_edges.len(),
            selected_inbox: self.observations.len(),
            model: self.model.clone(),
            reasoning_effort: self.reasoning_effort.clone(),
            profile: self.execution.profile().into(),
        })
    }
}
const POLICY:&str="SELECT f.context_id,f.session_id,f.execution,f.start_event_id,s.principal_id,
    CASE WHEN a.status='active' AND c.status='active' AND origin.status='active'
    AND b.unbound_at IS NULL AND b.bound_at=s.bound_at
    AND child.status='active' AND child.context_id=f.context_id AND child.agent_id=s.agent_id
    AND child_binding.bound_at=d.created_at AND child_binding.unbound_at IS NULL
    AND d.child_context_id=f.context_id AND d.child_session_id=f.session_id
    AND NOT EXISTS (SELECT 1 FROM cognitive_retention r WHERE r.context_id=f.context_id)
    THEN 1 ELSE 0 END AS allowed
 FROM cognitive_branches f
 LEFT JOIN cognitive_snapshots s ON s.id=f.source_id
 LEFT JOIN sessions origin ON origin.id=s.session_id AND origin.context_id=s.context_id
 LEFT JOIN cognitive_contexts c ON c.id=s.context_id AND c.agent_id=s.agent_id
 LEFT JOIN agents a ON a.id=s.agent_id
 LEFT JOIN session_principal_bindings b ON b.session_id=s.session_id AND b.principal_id=s.principal_id
 LEFT JOIN sessions child ON child.id=f.session_id
 LEFT JOIN session_principal_bindings child_binding ON child_binding.session_id=f.session_id AND child_binding.principal_id=s.principal_id
 LEFT JOIN delegations d ON d.id=f.delegation_id
 WHERE f.context_id=$1";
const SQLITE_SESSION:&str="INSERT INTO sessions(id,agent_id,context_id,title,status,created_at,updated_at,last_activity_at,
    model_alias,reasoning_effort,permission_mode,sandbox_mode,default_target_id)
    SELECT $1,agent_id,$2,'Sub Agent','active',$3,$3,$3,$4,$5,permission_mode,sandbox_mode,
        CASE WHEN $6='normal' THEN default_target_id ELSE NULL END FROM sessions WHERE id=$7";
const PG_SESSION:&str="INSERT INTO sessions(id,agent_id,context_id,title,status,created_at,updated_at,last_activity_at,
    model_alias,reasoning_effort,permission_mode,sandbox_mode,default_target_id,attention_state,attention_revision,mount_kind)
    SELECT $1,agent_id,$2,'Sub Agent','active',$3,$3,$3,$4,$5,permission_mode,sandbox_mode,
        CASE WHEN $6='normal' THEN default_target_id ELSE NULL END,'active',0,'delegation_projection' FROM sessions WHERE id=$7";

pub(super) const BODY: &str = "__morphz_projected_payload_v1";
pub(super) const PROJECTION_ROUTE: &[&str] = &[
    "context_id",
    "session_id",
    "source_context_id",
    "source_event_id",
    "source_session_id",
    "source_topic",
    "projection",
    "thread_id",
    "activation_id",
    "root_turn_id",
    "objective_id",
    "principal_id",
];

macro_rules! backend {
    ($name:ident,$db:ty,$begin:expr,$session:expr,$lock:expr,$append:path,$snapshot:path,$signal:path) => {
        pub(crate) mod $name {
            use super::*;
            type Pool = sqlx::Pool<$db>;
            type Tx<'a> = sqlx::Transaction<'a, $db>;
            pub(crate) async fn authorized(tx: &mut Tx<'_>, ctx: &str) -> Result<Option<BranchPolicy>, Error> {
                let Some(row) = sqlx::query(POLICY)
                    .bind(ctx)
                    .fetch_optional(&mut **tx)
                    .await?
                else {
                    if ctx.starts_with("fork-ctx-") {
                        return Err("Branch unavailable".into());
                    }
                    return Ok(None);
                };
                if row.try_get::<i32, _>("allowed")? != 1 {
                    return Err("Branch unavailable".into());
                }
                let execution = serde_json::from_str(&row.try_get::<String,_>("execution")?)?;
                if let Some(handle)=crate::memory::fork_workspace::check(&execution)?{
                    crate::memory::fork_workspace::$name::available(tx,ctx,handle).await?;
                }
                Ok(Some(BranchPolicy {
                    context_id: row.try_get("context_id")?,
                    session_id: row.try_get("session_id")?,
                    principal_id: row.try_get("principal_id")?,
                    start_event_id: row.try_get("start_event_id")?,
                    execution,
                }))
            }

            pub(crate) async fn policy(pool: &Pool, ctx: &str) -> Result<Option<BranchPolicy>, Error> {
                if !ctx.starts_with("fork-ctx-") {
                    return Ok(None);
                }
                let mut tx = pool.begin().await?;
                let result = authorized(&mut tx, ctx).await?;
                tx.commit().await?;
                Ok(result)
            }

            pub(crate) async fn materials(
                pool: &Pool,
                ctx: &str,
                ids: &[String],
            ) -> Result<Vec<(String, String)>, Error> {
                if ids.is_empty() || ids.len() > 64 || ids.iter().any(|s| s.len() > 256) {
                    return Err("Invalid material page".into());
                }
                let mut tx = pool.begin().await?;
                authorized(&mut tx, ctx)
                    .await?
                    .ok_or("Branch unavailable")?;
                let mut q=sqlx::QueryBuilder::<$db>::new("SELECT o.event_id,m.body,m.bytes,o.digest,s.agent_id,s.context_id
                    FROM cognitive_observations o JOIN cognitive_material m ON o.digest=m.digest
                    JOIN cognitive_branches f ON f.context_id=o.context_id JOIN cognitive_snapshots s ON s.id=f.source_id
                    WHERE o.context_id=");
                q.push_bind(ctx).push(" AND o.event_id IN (");
                let mut list = q.separated(",");
                for id in ids {
                    list.push_bind(id);
                }
                q.push(") ORDER BY o.ordinal LIMIT 64");
                let rows = q.build().fetch_all(&mut *tx).await?;
                if rows.len() != ids.len() {
                    return Err("Branch material unavailable".into());
                }
                let mut result = Vec::with_capacity(rows.len());
                let mut remaining = 16 * 1024 * 1024usize;
                for row in rows {
                    let text: String = row.try_get("body")?;
                    remaining = remaining
                        .checked_sub(text.len())
                        .ok_or("Branch material exceeds byte budget")?;
                    if row.try_get::<i64, _>("bytes")? != text.len() as i64 {
                        return Err("Invalid branch material size".into());
                    }
                    let digest: String = row.try_get("digest")?;
                    let agent: String = row.try_get("agent_id")?;
                    let parent: String = row.try_get("context_id")?;
                    if digest != hash(b"cognitive-observation-v1", &(&agent, &parent, &text))? {
                        return Err("Branch material commitment mismatch".into());
                    }
                    result.push((row.try_get("event_id")?, text));
                }
                tx.commit().await?;
                Ok(result)
            }

            // Existing current_session and mind_only routes retain their original
            // child Session, permissions, traffic and return binding. They do not
            // allocate a snapshot handle or gain access to the source history.
            // The traditional Session projection remains one Event per target,
            // but identical long payloads no longer grow once per delegate.
            pub(crate) async fn pack_projection(tx: &mut Tx<'_>, event: &mut Event) -> Result<(), Error> {
                if event.actor != "System-ContextProjection" || event.topic != "context/projected_observation" {
                    return Ok(());
                }
                let mut body = event.payload.clone();
                let origin = body
                    .get("source_context_id")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing projection origin")?
                    .to_owned();
                let ctx = body
                    .get("context_id")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing projection context")?
                    .to_owned();
                if body.contains_key(BODY) {
                    return Err("Reserved projection property".into());
                }
                for k in PROJECTION_ROUTE {
                    body.remove(*k);
                }
                let encoded = serde_json::to_string(&body)?;
                if encoded.len() > 64 * 1024 * 1024 {
                    return Err("Delegation projection exceeds body quota".into());
                }
                if encoded.len() < 512 {
                    return Ok(());
                }
                let id = hash(b"session-projection-v1", &(&origin, &body))?;
                sqlx::query("INSERT INTO cognitive_payloads(digest,body,bytes) VALUES($1,$2,$3) ON CONFLICT(digest) DO NOTHING")
                                .bind(&id).bind(&encoded).bind(i64::try_from(encoded.len())?).execute(&mut **tx).await?;
                sqlx::query("INSERT INTO cognitive_projection_refs(event_id,context_id,digest) VALUES($1,$2,$3) ON CONFLICT(event_id) DO NOTHING")
                                .bind(&event.id).bind(ctx).bind(&id).execute(&mut **tx).await?;
                event
                    .payload
                    .retain(|k, _| PROJECTION_ROUTE.contains(&k.as_str()));
                event.payload.insert(BODY.into(), serde_json::json!(id));
                Ok(())
            }
            pub(crate) async fn expand_projections(pool: &Pool, events: &mut [Event]) -> Result<(), Error> {
                let mut budget = 64i64 * 1024 * 1024;
                for chunk in events.chunks_mut(48) {
                    let mut targets = chunk
                        .iter_mut()
                        .filter(|e| {
                            e.topic == "context/projected_observation"
                                && e.actor == "System-ContextProjection"
                                && e.payload.contains_key(BODY)
                        })
                        .collect::<Vec<_>>();
                    if targets.is_empty() {
                        continue;
                    }
                    let mut q = sqlx::QueryBuilder::<$db>::new("WITH selected(event_id,ctx,digest) AS (");
                    q.push_values(targets.iter(), |mut r, e| {
                        r.push_bind(e.id.clone())
                            .push_bind(
                                e.payload
                                    .get("context_id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_default()
                                    .to_owned(),
                            )
                            .push_bind(
                                e.payload
                                    .get(BODY)
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_default()
                                    .to_owned(),
                            );
                    });
                    q.push(") SELECT r.event_id,r.digest,p.bytes,CASE WHEN p.bytes<=")
                        .push_bind(budget)
                        .push(
                            " THEN p.body END AS body FROM selected s JOIN cognitive_projection_refs r
                                    ON r.event_id=s.event_id AND r.context_id=s.ctx AND r.digest=s.digest
                                    JOIN cognitive_payloads p ON p.digest=r.digest LIMIT 48",
                        );
                    let mut map = std::collections::HashMap::new();
                    use futures_util::TryStreamExt;
                    let mut rows = q.build().fetch(pool);
                    while let Some(row) = rows.try_next().await? {
                        budget -= row.try_get::<i64, _>("bytes")?;
                        if budget < 0 {
                            return Err("Delegation projection read budget exceeded".into());
                        }
                        let body: serde_json::Map<String, serde_json::Value> =
                            serde_json::from_str(&row.try_get::<String, _>("body")?)?;
                        map.insert(row.try_get::<String, _>("event_id")?, body);
                    }

                    for e in targets.drain(..) {
                        let body = map.remove(&e.id).ok_or("Missing delegated payload")?;
                        let digest = hash(
                            b"session-projection-v1",
                            &(
                                e.payload
                                    .get("source_context_id")
                                    .ok_or("Missing projection origin")?,
                                &body,
                            ),
                        )?;
                        if e.payload.get(BODY).and_then(|v| v.as_str()) != Some(&digest) {
                            return Err("Delegated payload changed".into());
                        }
                        e.payload.remove(BODY);
                        e.payload.extend(body);
                    }
                }
                Ok(())
            }

            pub(crate) async fn seed(
                pool: &Pool,
                request: &DelegationSeed,
            ) -> Result<crate::context_store::ContextStateHead, Error> {
                use crate::context_db_runtime::materialize_context_state_snapshot as encode;
                use crate::context_store::{context_state_commitment, ContextStateHead};
                let ctx = &request.target;
                let now = Utc::now();
                let date = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
                let id = format!("delegate_seed_{}", request.delegation_id);
                let mut state = request.base.clone();
                state
                    .protected
                    .extend(request.extra_protected.iter().cloned());
                let commitment = context_state_commitment(&state)?;
                let base = encode(
                    &request.source,
                    &request.base,
                    &context_state_commitment(&request.base)?,
                    None,
                    now,
                )?;
                let child = encode(ctx, &state, &commitment, Some(&id), now)?;
                let head = ContextStateHead {
                    context_id: ctx.clone(),
                    revision: 0,
                    state_hash: commitment.state_hash().into(),
                    head_event_id: Some(id.clone()),
                    updated_at: now,
                };
                let mut tx = pool.begin_with($begin).await?;
                let agent=sqlx::query_scalar::<_,String>(&format!("SELECT d.agent_id FROM delegations d
                                JOIN cognitive_contexts c ON c.id=d.child_context_id AND c.agent_id=d.agent_id
                                JOIN cognitive_contexts p ON p.id=d.parent_context_id AND p.agent_id=d.agent_id
                                JOIN contextdb_runtime_heads h ON h.context_id=p.id
                                WHERE d.id=$1 AND c.id=$2 AND p.id=$3 AND d.status='queued'
                                AND c.status='active' AND p.status='active' AND c.seed_context_id IS NULL
                                AND d.context_scope IN ('current_session','mind_only') AND h.revision=$4 AND h.state_hash=$5
                                AND NOT EXISTS(SELECT 1 FROM events e WHERE e.context_id=c.id){}", $lock))
                                .bind(&request.delegation_id).bind(ctx).bind(&request.source).bind(i64::try_from(request.source_version)?)
                                .bind(&request.source_hash).fetch_optional(&mut *tx).await?.ok_or("Delegation seed conflict")?;
                let digest =
                    crate::context_db_fork::$name::install(&mut tx, &agent, &base, &child, &head).await?;
                sqlx::query("UPDATE cognitive_contexts SET seed_context_id=$1,seed_context_version=$2,seed_snapshot_hash=$3,
                                seed_projection='mind_snapshot',updated_at=$4 WHERE id=$5")
                                .bind(&request.source).bind(i64::try_from(request.source_version)?).bind(&request.source_hash)
                                .bind(&date).bind(ctx).execute(&mut *tx).await?;
                let seed=Event::new(id.clone(),"System-ContextSeed".into(),crate::event::TYPE_CONTEXT_SEED.into(),
                                "runtime/context_seeded".into(),serde_json::json!({"context_id":ctx,"projection":"mind_snapshot",
                                "shared_base":digest,"source_context_id":request.source,"source_version":request.source_version,
                                "snapshot_hash":request.source_hash,"projected_hash":head.state_hash}).as_object().unwrap().clone());
                $append(&mut tx, &seed).await?;
                let checkpoint = crate::context_db_fork::$name::checkpoint(&mut tx, ctx, &state).await?;
                $snapshot(&mut tx, ctx, &checkpoint, &head.state_hash, &id, &date).await?;
                tx.commit().await?;
                Ok(head)
            }

            pub(crate) async fn pending_dispatch(pool:&Pool, ctx:&str, session:&str, activation:&str)->Result<bool,Error>{
                let mut tx=pool.begin().await?;
                let p=authorized(&mut tx,ctx).await?.ok_or("Branch unavailable")?;
                if p.session_id!=session {return Err("Branch unavailable".into());}
                let pending=sqlx::query("SELECT attempt_id FROM cognitive_dispatches WHERE context_id=$1 AND activation_id=$2")
                    .bind(ctx).bind(activation).fetch_optional(&mut *tx).await?.is_some();
                tx.commit().await?;
                Ok(pending)
            }

            // Commit a minimal parent-side trace alongside the source fact. Never
            // copy provider raw usage, reasoning text, arguments, credentials or errors.
            pub(crate) async fn execution_fact(tx: &mut Tx<'_>, event: &Event) -> Result<(), Error> {
                let Some(ctx) = event
                    .payload
                    .get("context_id")
                    .and_then(serde_json::Value::as_str)
                    .filter(|c| c.starts_with("fork-ctx-"))
                else {
                    return Ok(());
                };
                if !matches!(
                    (event.topic.as_str(), event.actor.as_str()),
                    ("runtime/model_attempt_state", "Runtime-Orchestrator")
                        | (
                            "runtime/model_usage" | "runtime/cognitive_send_intent",
                            "Model-Provider"
                        )
                ) {
                    return Ok(());
                }
                let Some(session) = event
                    .payload
                    .get("session_id")
                    .and_then(serde_json::Value::as_str)
                else {
                    return Ok(());
                };
                let mut item =
                    serde_json::json!({"event_id":event.id,"timestamp":event.timestamp,"topic":event.topic});
                for key in [
                    "attempt_id",
                    "model_attempt_id",
                    "model",
                    "requested_model",
                    "effective_reasoning_effort",
                    "state",
                    "terminal",
                    "ordinal",
                    "payload_digest",
                    "branch_tools_digest",
                ] {
                    if let Some(value) = event
                        .payload
                        .get(key)
                        .filter(|v| !v.is_array() && !v.is_object())
                    {
                        item[key] = value.clone();
                    }
                }
                if let Some(binding) = event.payload.get("model_binding") {
                    for key in ["requested_alias", "physical_model"] {
                        if let Some(v) = binding.get(key).and_then(serde_json::Value::as_str) {
                            item[key] = serde_json::json!(v);
                        }
                    }
                }
                if event.topic == "runtime/model_usage" {
                    item["usage"] = serde_json::Value::Null;
                    if let Some(usage) = event.payload.get("usage") {
                        for key in [
                            "input_tokens",
                            "cached_input_tokens",
                            "uncached_input_tokens",
                            "cache_write_input_tokens",
                            "output_tokens",
                            "reasoning_tokens",
                            "total_tokens",
                        ] {
                            if let Some(n) = usage.get(key).and_then(serde_json::Value::as_u64) {
                                item["usage"][key] = serde_json::json!(n);
                            }
                        }
                    }
                    item["charge"] = event
                        .payload
                        .get("charge")
                        .and_then(|v| {
                            serde_json::from_value::<crate::context_economics::Charge>(v.clone()).ok()
                        })
                        .map(serde_json::to_value)
                        .transpose()?
                        .unwrap_or_default();
                }
                let mut descriptor = serde_json::to_string(&item)?;
                if descriptor.len() > 4096 {
                    descriptor = serde_json::json!({"event_id":event.id,"topic":event.topic,"incomplete":true})
                        .to_string();
                }
                // Counter is scoped to one child, so two committing PG writers cannot
                // make a late lower ordinal appear behind an accepted cursor.
                let Some(ordinal)=sqlx::query_scalar::<_,i64>("UPDATE cognitive_branch_audit SET execution_count=execution_count+1 WHERE context_id=$1
                    AND EXISTS(SELECT 1 FROM cognitive_branches f WHERE f.context_id=$1 AND f.session_id=$2) RETURNING execution_count")
                    .bind(ctx).bind(session).fetch_optional(&mut **tx).await? else{return Ok(())};
                // This state transition is appended under the Activation claim
                // before any adapter can send. The PK prevents a second owner
                // crossing the same boundary after lease expiry or a crash.
                if event.topic=="runtime/model_attempt_state" {
                    let text=|k:&str|event.payload.get(k).and_then(|v|v.as_str());
                    if let (Some(a),Some(id),Some(state))=(text("activation_id"),text("attempt_id"),text("state")) {
                        if state=="streaming" {
                            let created=sqlx::query("INSERT INTO cognitive_dispatches(context_id,activation_id,attempt_id)
                                VALUES($1,$2,$3) ON CONFLICT(context_id,activation_id) DO NOTHING")
                                .bind(ctx).bind(a).bind(id).execute(&mut **tx).await?;
                            if created.rows_affected()!=1 {return Err("FORK_OUTCOME_UNKNOWN".into());}
                        } else if event.payload.get("terminal").and_then(|v|v.as_bool())==Some(true)
                            && !matches!(state,"runtime_persistence"|"runtime_internal"|"outcome_unknown") {
                            sqlx::query("DELETE FROM cognitive_dispatches WHERE context_id=$1 AND activation_id=$2 AND attempt_id=$3")
                                .bind(ctx).bind(a).bind(id).execute(&mut **tx).await?;
                        }
                    }
                }
                sqlx::query("INSERT INTO cognitive_branch_changes(context_id,collection,identity,ordinal,descriptor) VALUES($1,4,$2,$3,$4)")
                 .bind(ctx).bind(&event.id).bind(ordinal-1).bind(descriptor).execute(&mut **tx).await?;
                Ok(())
            }

            pub(crate) async fn audit(
                pool: &Pool,
                scope: &crate::memory::cognitive_snapshot::Scope,
                page: &AuditRequest,
            ) -> Result<AuditPage, Error> {
                use serde_json::{json, Value};
                if !(1..=100).contains(&page.limit) || page.delegation_id.len() > 128 {
                    return Err("Invalid audit page".into());
                }
                let mut tx = pool.begin().await?;
                let row=sqlx::query("SELECT f.context_id,f.receipt,d.status,d.result_event_id,a.mind_all,a.inbox_all,
                                NOT EXISTS (SELECT 1 FROM cognitive_retention r WHERE r.context_id=f.context_id) AS retained
                                FROM cognitive_branches f JOIN cognitive_snapshots s ON s.id=f.source_id
                                JOIN cognitive_branch_audit a ON a.context_id=f.context_id JOIN delegations d ON d.id=f.delegation_id
                                JOIN sessions p ON p.id=s.session_id AND p.agent_id=s.agent_id AND p.context_id=s.context_id
                                JOIN agents g ON g.id=p.agent_id JOIN cognitive_contexts c ON c.id=s.context_id AND c.agent_id=g.id
                                JOIN session_principal_bindings b ON b.session_id=p.id AND b.principal_id=s.principal_id
                                AND b.bound_at=s.bound_at AND b.unbound_at IS NULL
                                JOIN cognitive_manifest_pins pin ON pin.digest=s.digest AND pin.owner='branch:'||f.context_id
                                WHERE f.delegation_id=$1 AND s.context_id=$2 AND s.session_id=$3 AND s.principal_id=$4
                                AND p.status='active' AND g.status='active' AND c.status='active'")
                                .bind(&page.delegation_id).bind(&scope.context_id).bind(&scope.session_id).bind(&scope.principal_id)
                                .fetch_optional(&mut *tx).await?.ok_or("Branch audit unavailable")?;
                let receipt: BranchReceipt = serde_json::from_str(&row.try_get::<String, _>("receipt")?)?;
                let ctx = row.try_get::<String, _>("context_id")?;
                if receipt.context_id != ctx || receipt.delegation_id != page.delegation_id {
                    return Err("Branch audit identity mismatch".into());
                }
                let start = if let Some(token) = &page.cursor {
                    let n = token
                        .split_once('.')
                        .ok_or("Invalid audit cursor")?
                        .0
                        .parse::<i64>()?;
                    if n <= 0 || (page.collection!=AuditKind::Execution && n > 16384) || audit_cursor(scope, page, &receipt, n)? != *token {
                        return Err("Invalid audit cursor".into());
                    }
                    n
                } else {
                    0
                };
                let (kind, default) = match page.collection {
                    AuditKind::Mind => (0i64, row.try_get::<i64, _>("mind_all")?),
                    AuditKind::Relations => (1, 1),
                    AuditKind::Inbox => (2, row.try_get::<i64, _>("inbox_all")?),
                    AuditKind::Patch => (3, 1),
                    AuditKind::Execution => (4, 1),
                    AuditKind::Sources => (5,1),
                };
                let limit = (page.limit + 1) as i64;
                let entries = if kind==5 {
                    // Resolve the page's two endpoints against the exact
                    // selection and patch masks in this authorized view.
                    let field=|name:&str|if $lock.is_empty(){format!("json_extract(m.descriptor,'$.{name}')")}else{
                        format!("(CAST(m.descriptor AS jsonb)->>'{name}')")
                    };
                    let frame=field("frame");
                    let source=field("source");
                    let typ=field("source_kind");
                    let sql=format!("SELECT m.ordinal,m.descriptor,CASE WHEN
                     (CASE WHEN a.identity IS NULL THEN CAST($4 AS BIGINT) ELSE 1-CAST($4 AS BIGINT) END)=1
                     AND ((CASE WHEN b.identity IS NULL THEN 0 ELSE 1 END) <>
                      CASE WHEN {typ}='mind' THEN CAST($4 AS BIGINT) ELSE CAST($5 AS BIGINT) END)
                     AND NOT EXISTS(SELECT 1 FROM cognitive_branch_changes x WHERE x.context_id=$1 AND x.collection IN (5,6) AND x.identity={frame})
                     AND NOT EXISTS(SELECT 1 FROM cognitive_branch_changes x WHERE x.context_id=$1 AND x.collection=6 AND x.identity={source})
                     THEN 0 ELSE 1 END AS flip FROM cognitive_manifest_members m
                     LEFT JOIN cognitive_branch_changes a ON a.context_id=$1 AND a.collection=0 AND a.identity={frame}
                     LEFT JOIN cognitive_branch_changes b ON b.context_id=$1 AND b.collection=CASE WHEN {typ}='mind' THEN 0 ELSE 2 END AND b.identity={source}
                     WHERE m.digest=$2 AND m.collection=3 AND m.ordinal>=$3 ORDER BY m.ordinal LIMIT $6");
                    sqlx::query(&sql).bind(&ctx).bind(&receipt.manifest_digest).bind(start)
                        .bind(row.try_get::<i64,_>("mind_all")?).bind(row.try_get::<i64,_>("inbox_all")?).bind(limit).fetch_all(&mut *tx).await?
                }else if kind >= 3 {
                    sqlx::query("SELECT ordinal,descriptor,0 AS flip FROM cognitive_branch_changes
                                    WHERE context_id=$1 AND collection=$2 AND ordinal>=$3 ORDER BY ordinal LIMIT $4")
                                    .bind(&ctx).bind(kind).bind(start).bind(limit).fetch_all(&mut *tx).await?
                } else {
                    sqlx::query("SELECT m.ordinal,m.descriptor,CASE WHEN x.identity IS NULL THEN 0 ELSE 1 END AS flip
                                     FROM cognitive_manifest_members m LEFT JOIN cognitive_branch_changes x
                                     ON x.context_id=$1 AND x.collection=m.collection AND x.identity=m.identity
                                     WHERE m.digest=$2 AND m.collection=$3 AND m.ordinal>=$4 ORDER BY m.ordinal LIMIT $5")
                                     .bind(&ctx).bind(&receipt.manifest_digest).bind(kind).bind(start).bind(limit).fetch_all(&mut *tx).await?
                };
                let more = entries.len() > page.limit;
                let mut items = Vec::new();
                for entry in entries.into_iter().take(page.limit) {
                    let ordinal = entry.try_get::<i64, _>("ordinal")?;
                    let descriptor = entry.try_get::<String, _>("descriptor")?;
                    if ordinal != start + items.len() as i64 || descriptor.len() > 4096 {
                        return Err("Incomplete audit page".into());
                    }
                    let item: Value = serde_json::from_str(&descriptor)?;
                    let selected = default != i64::from(entry.try_get::<i32, _>("flip")?);
                    items.push(json!({"ordinal":ordinal,"entry":item,"selected":selected}));
                }
                tx.commit().await?;
                Ok(AuditPage {
                    reconstructible:row.try_get::<bool,_>("retained")?,
                    next_cursor: if more {
                        Some(audit_cursor(
                            scope,
                            page,
                            &receipt,
                            start + items.len() as i64,
                        )?)
                    } else {
                        None
                    },
                    receipt,
                    status: row.try_get("status")?,
                    result_event_id: row.try_get("result_event_id")?,
                    items,
                })
            }


            pub(crate) async fn collect_branch(
                pool: &Pool,
                input: &EndRetention,
            ) -> Result<RetentionReceipt, Error> {
                let mut tx = pool.begin_with($begin).await?;
                let owner = &input.owner;
                let row=sqlx::query(&format!("SELECT f.context_id,f.receipt FROM cognitive_branches f
                                JOIN cognitive_snapshots s ON s.id=f.source_id JOIN sessions p ON p.id=s.session_id
                                JOIN agents a ON a.id=s.agent_id JOIN cognitive_contexts c ON c.id=s.context_id AND c.agent_id=a.id
                                JOIN session_principal_bindings b ON b.session_id=s.session_id AND b.principal_id=s.principal_id
                                JOIN sessions child ON child.id=f.session_id AND child.context_id=f.context_id
                                JOIN delegations d ON d.id=f.delegation_id AND d.child_context_id=f.context_id
                                WHERE d.id=$1 AND s.context_id=$2 AND s.session_id=$3 AND s.principal_id=$4
                                AND p.context_id=c.id AND p.agent_id=a.id AND a.status='active' AND p.status='active' AND c.status='active'
                                AND b.bound_at=s.bound_at AND b.unbound_at IS NULL AND child.status='archived'
                                AND d.status IN ('completed','failed','cancelled')
                                AND NOT EXISTS(SELECT 1 FROM threads t WHERE t.context_id=f.context_id AND t.status='open')
                                AND NOT EXISTS(SELECT 1 FROM thread_activations v WHERE v.context_id=f.context_id AND v.status IN ('running','queued'))
                                AND NOT EXISTS(SELECT 1 FROM thread_signals z WHERE z.event_id=f.start_event_id AND z.status IN ('pending','claimed'))
                                AND NOT EXISTS(SELECT 1 FROM cognitive_snapshots x WHERE x.session_id=f.session_id AND x.released=0){}",$lock))
                                .bind(&input.delegation_id).bind(&owner.context_id).bind(&owner.session_id).bind(&owner.principal_id)
                                .fetch_optional(&mut *tx).await?.ok_or("Retention still required or unavailable")?;

                let ctx = row.try_get::<String, _>("context_id")?;
                let receipt: BranchReceipt = serde_json::from_str(&row.try_get::<String, _>("receipt")?)?;
                if receipt.initial_digest != input.expected_initial_digest
                    || receipt.context_id != ctx
                    || receipt.delegation_id != input.delegation_id
                    || !restricted(&ctx)
                {
                    return Err("Retention identity mismatch".into());
                }
                sqlx::query("INSERT INTO cognitive_retention(context_id,digest,done)
                                SELECT context_id,digest,0 FROM contextdb_forks WHERE context_id=$1 ON CONFLICT(context_id) DO NOTHING")
                                .bind(&ctx).execute(&mut *tx).await?;
                let (digest, done) = sqlx::query_as::<_, (String, i64)>(
                    "SELECT digest,done FROM cognitive_retention WHERE context_id=$1",
                )
                .bind(&ctx)
                .fetch_one(&mut *tx)
                .await?;
                let mut result = RetentionReceipt {
                    context_id: ctx.clone(),
                    complete: done != 0,
                    rows_reclaimed: 0,
                };
                if result.complete {
                    return Ok(result);
                }
                // Only derived data. Keep original Events, terminal facts, audit
                // descriptors and checksums. Restrict to one page per call.
                for (table, keys) in [
                    ("cognitive_edits", "revision"),
                    ("contextdb_fork_masks", "node_id"),
                    ("contextdb_fork_doc_masks", "document_id"),
                    ("contextdb_fork_doc_ranges", "first_key"),
                    ("contextdb_fork_ranges", "parent_id,first_key"),
                    ("contextdb_nodes", "node_id"),
                    ("mind_snapshots", "revision"),
                    ("contextdb_receipts", "idempotency_key"),
                ] {
                    let sql = format!(
                        "DELETE FROM {table} WHERE context_id=$1 AND ({keys}) IN
                                   (SELECT {keys} FROM {table} WHERE context_id=$1 ORDER BY {keys} LIMIT 64)"
                    );
                    let n = sqlx::query(&sql)
                        .bind(&ctx)
                        .execute(&mut *tx)
                        .await?
                        .rows_affected();
                    result.rows_reclaimed += n;
                    if n == 64 {
                        tx.commit().await?;
                        return Ok(result);
                    }
                }

                for table in ["recall_projection_outbox", "recall_documents"] {
                    let sql=format!("DELETE FROM {table} WHERE context_id=$1 AND document_kind='frame' AND document_id IN
                                   (SELECT document_id FROM {table} WHERE context_id=$1 AND document_kind='frame' ORDER BY document_id LIMIT 64)");
                    let n = sqlx::query(&sql)
                        .bind(&ctx)
                        .execute(&mut *tx)
                        .await?
                        .rows_affected();
                    result.rows_reclaimed += n;
                    if n == 64 {
                        tx.commit().await?;
                        return Ok(result);
                    }
                }
                sqlx::query("DELETE FROM cognitive_workspaces WHERE context_id=$1")
                    .bind(&ctx)
                    .execute(&mut *tx)
                    .await?;
                // Lock and retest ownership in a new statement. A concurrent
                // installer holds a share lock until its reference is durable.
                sqlx::query(&format!(
                    "SELECT digest FROM contextdb_fork_bases WHERE digest=$1{}",
                    $lock
                ))
                .bind(&digest)
                .fetch_one(&mut *tx)
                .await?;
                sqlx::query("DELETE FROM contextdb_contexts WHERE context_id=$1")
                    .bind(&ctx)
                    .execute(&mut *tx)
                    .await?;
                let last = sqlx::query(
                    "UPDATE contextdb_fork_bases SET collecting=1 WHERE digest=$1
                                     AND NOT EXISTS(SELECT 1 FROM contextdb_forks WHERE digest=$1)",
                )
                .bind(&digest)
                .execute(&mut *tx)
                .await?
                .rows_affected();
                if last == 1 {
                    for (table, keys) in [
                        ("contextdb_fork_terms", "term,ordinal"),
                        ("contextdb_fork_docs", "ordinal"),
                        ("contextdb_fork_nodes", "parent_id,ordinal"),
                    ] {
                        let sql = format!(
                            "DELETE FROM {table} WHERE digest=$1 AND ({keys}) IN
                                        (SELECT {keys} FROM {table} WHERE digest=$1 ORDER BY {keys} LIMIT 64)"
                        );
                        let n = sqlx::query(&sql)
                            .bind(&digest)
                            .execute(&mut *tx)
                            .await?
                            .rows_affected();
                        result.rows_reclaimed += n;
                        if n == 64 {
                            tx.commit().await?;
                            return Ok(result);
                        }
                    }
                    sqlx::query("DELETE FROM contextdb_fork_bases WHERE digest=$1")
                        .bind(&digest)
                        .execute(&mut *tx)
                        .await?;
                }
                sqlx::query("UPDATE cognitive_retention SET done=1 WHERE context_id=$1")
                    .bind(&ctx)
                    .execute(&mut *tx)
                    .await?;
                result.complete = true;
                tx.commit().await?;
                Ok(result)
            }

            pub(crate) async fn commission(pool: &Pool, request: &Commission) -> Result<Handoff, Error> {
                use crate::context_db_runtime::materialize_context_state_snapshot as encode;
                use crate::context_store::{context_state_commitment, ContextStateHead};
                use serde_json::json;
                let receipt = request.receipt()?;
                let (mind_all,inbox_all,changes)=audit_changes(request)?;
                let request_hash = hash(b"branch-handoff-v1", &receipt)?;
                let ctx = &receipt.context_id;
                let sid = &receipt.session_id;
                let parent = &request.pinned.owner;
                let agent = &request.pinned.agent_id;
                let principal = &parent.principal_id;
                let now = Utc::now();
                let date = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
                let seed_id = format!("fork_seed_{}", request.command);
                let start_id = format!("fork_start_{}", request.command);
                let mut tx = pool.begin_with($begin).await?;
                let active = sqlx::query(&format!(
                    "SELECT id FROM agents WHERE id=$1 AND status='active'{}",
                    $lock
                ))
                .bind(agent)
                .fetch_optional(&mut *tx)
                .await?;
                if active.is_none() {
                    return Err("Branch unavailable".into());
                }
                if let Some(prior) =
                    sqlx::query("SELECT request_hash,receipt FROM cognitive_branches WHERE context_id=$1")
                        .bind(ctx)
                        .fetch_optional(&mut *tx)
                        .await?
                {
                    if prior.try_get::<String, _>("request_hash")? != request_hash {
                        return Err("Cognitive command conflict".into());
                    }
                    let policy = authorized(&mut tx, ctx)
                        .await?
                        .ok_or("Branch unavailable")?;
                    if policy.principal_id != *principal {
                        return Err("Branch unavailable".into());
                    }
                    tx.commit().await?;
                    return Ok(Handoff {
                        receipt: serde_json::from_str(&prior.try_get::<String, _>("receipt")?)?,
                        start: None,
                        audit:None,
                    });
                }
                let pinned = crate::memory::cognitive_snapshot::$name::pin_branch(
                    &mut tx,
                    parent,
                    &receipt.snapshot_id,
                    ctx,
                    &request.command,
                )
                .await?;
                if pinned != request.pinned {
                    return Err("Stale cognitive snapshot".into());
                }
                // Preparing immutable material can take longer than a control
                // transition. Fence this original call in the handoff transaction.
                // Detached work can outlast a successfully completed caller.
                {
                    let route = &request.parent_route;
                    let current = sqlx::query(&format!(
                        "SELECT t.id FROM threads t JOIN thread_activations a
                         ON a.root_turn_id=t.root_turn_id AND a.generation=t.generation
                         AND a.agent_id=t.agent_id AND a.context_id=t.context_id AND a.session_id=t.session_id
                         WHERE t.id=$1 AND a.id=$2 AND t.root_turn_id=$3 AND t.agent_id=$4
                         AND t.context_id=$5 AND t.session_id=$6 AND t.control_state='active'
                         AND (t.status='open' OR (t.status='completed' AND $7='detached'))
                         AND a.status IN ('running','completed')
                         AND (a.initiating_principal_id IS NULL OR a.initiating_principal_id=$8){}", $lock))
                        .bind(&route.thread).bind(&route.activation).bind(&route.root).bind(agent)
                        .bind(&parent.context_id).bind(&parent.session_id).bind(&request.mode).bind(principal)
                        .fetch_optional(&mut *tx).await?;
                    if current.is_none() {
                        return Err("Stale cognitive delegation route".into());
                    }
                }
                let active = sqlx::query_scalar::<_, i64>(
                    "SELECT count(*) FROM (SELECT id FROM delegations
                                WHERE agent_id=$1 AND status IN ('queued','running') LIMIT $2) AS active",
                )
                .bind(agent)
                .bind(i64::try_from(request.active_limit)?)
                .fetch_one(&mut *tx)
                .await?;
                if active >= request.active_limit as i64 {
                    return Err("DELEGATION_CAPACITY_EXCEEDED".into());
                }
                sqlx::query(
                    "INSERT INTO cognitive_contexts(id,agent_id,title,status,created_at,updated_at)
                                VALUES($1,$2,'Sub Agent','active',$3,$3)",
                )
                .bind(ctx)
                .bind(agent)
                .bind(&date)
                .execute(&mut *tx)
                .await?;
                sqlx::query($session)
                    .bind(sid)
                    .bind(ctx)
                    .bind(&date)
                    .bind(&request.model)
                    .bind(&request.reasoning_effort)
                    .bind(&receipt.profile)
                    .bind(&parent.session_id)
                    .execute(&mut *tx)
                    .await?;

                if $lock.is_empty() {
                    sqlx::query(
                        "INSERT INTO session_mounts(session_id,generation,context_id,mount_kind,mounted_at)
                                    VALUES($1,1,$2,'delegation_projection',$3)",
                    )
                    .bind(sid)
                    .bind(ctx)
                    .bind(&date)
                    .execute(&mut *tx)
                    .await?;
                }
                sqlx::query(
                    "INSERT INTO session_principal_bindings(session_id,principal_id,bound_at) VALUES($1,$2,$3)",
                )
                .bind(sid)
                .bind(principal)
                .bind(&date)
                .execute(&mut *tx)
                .await?;
                sqlx::query("INSERT INTO delegations(id,agent_id,parent_context_id,parent_session_id,child_context_id,
                                child_session_id,initiating_principal_id,task,success_when,context_scope,status,created_at,updated_at)
                                VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'initial_context','running',$10,$10)")
                                .bind(&receipt.delegation_id).bind(agent).bind(&parent.context_id).bind(&parent.session_id)
                                .bind(ctx).bind(sid).bind(principal).bind(&request.task).bind(&request.success_when)
                                .bind(&date).execute(&mut *tx).await?;
                let base = encode(
                    &parent.context_id,
                    &request.base,
                    &context_state_commitment(&request.base)?,
                    None,
                    now,
                )?;
                let commitment = context_state_commitment(&request.state)?;
                let child = encode(ctx, &request.state, &commitment, Some(&seed_id), now)?;
                let head = ContextStateHead {
                    context_id: ctx.clone(),
                    revision: 0,
                    state_hash: commitment.state_hash().into(),
                    head_event_id: Some(seed_id.clone()),
                    updated_at: now,
                };
                crate::context_db_fork::$name::install(&mut tx, agent, &base, &child, &head).await?;

                let seed = Event::new(
                    seed_id.clone(),
                    "System-ContextSeed".into(),
                    crate::event::TYPE_CONTEXT_SEED.into(),
                    "runtime/context_seeded".into(),
                    json!({"context_id":ctx,"projection":"cognitive_fork",
                                "projected_hash":head.state_hash})
                    .as_object()
                    .unwrap()
                    .clone(),
                );
                $append(&mut tx, &seed).await?;
                let checkpoint =
                    crate::context_db_fork::$name::checkpoint(&mut tx, ctx, &request.state).await?;
                $snapshot(&mut tx, ctx, &checkpoint, &head.state_hash, &seed_id, &date).await?;
                sqlx::query(
                    "INSERT INTO cognitive_branches(context_id,session_id,delegation_id,source_id,
                                request_hash,execution,receipt,start_event_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
                )
                .bind(ctx)
                .bind(sid)
                .bind(&receipt.delegation_id)
                .bind(&receipt.snapshot_id)
                .bind(&request_hash)
                .bind(serde_json::to_string(&request.execution)?)
                .bind(serde_json::to_string(&receipt)?)
                .bind(&start_id)
                .execute(&mut *tx)
                .await?;
                if let Some(handle)=crate::memory::fork_workspace::check(&request.execution)?{
                    crate::memory::fork_workspace::$name::mount(&mut tx,parent,ctx,handle).await?;
                }
                sqlx::query("INSERT INTO cognitive_branch_audit(context_id,mind_all,inbox_all) VALUES($1,$2,$3)")
                    .bind(ctx).bind(mind_all).bind(inbox_all).execute(&mut *tx).await?;
                for chunk in changes.chunks(64){
                    let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO cognitive_branch_changes(context_id,collection,identity,ordinal,descriptor) ");
                    q.push_values(chunk,|mut r,(kind,id,ordinal,body)|{
                        r.push_bind(ctx).push_bind(*kind).push_bind(id).push_bind(*ordinal).push_bind(body);
                    });
                    q.build().execute(&mut *tx).await?;
                }
                let mut material_budget = 16 * 1024 * 1024usize;
                for (i, obs) in request.observations.iter().enumerate() {
                    material_budget = material_budget
                        .checked_sub(obs.text.len())
                        .ok_or("INPUT_TOO_LARGE")?;
                    let digest = hash(
                        b"cognitive-observation-v1",
                        &(agent, &parent.context_id, &obs.text),
                    )?;
                    let event_id = format!("fork_material_{}_{}", request.command, i);
                    let added=sqlx::query(
                        "INSERT INTO cognitive_material(digest,body,bytes) VALUES($1,$2,$3)
                                    ON CONFLICT(digest) DO NOTHING",
                    )
                    .bind(&digest)
                    .bind(&obs.text)
                    .bind(obs.text.len() as i64)
                    .execute(&mut *tx)
                    .await?;
                    if added.rows_affected()==1{
                        let text=crate::memory::lexical::segment_recall_text(&obs.text);
                        let keys=crate::memory::lexical::recall_term_keys(text.split_whitespace());
                        if keys.len()>65536{return Err("Observation index budget exceeded".into());}
                        for page in keys.chunks(256){
                            let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO cognitive_material_terms(digest,term) ");
                            q.push_values(page,|mut r,term|{r.push_bind(&digest).push_bind(term);});
                            q.build().execute(&mut *tx).await?;
                        }
                    }
                    sqlx::query(
                        "INSERT INTO cognitive_observations(context_id,ordinal,digest,event_id)
                                    VALUES($1,$2,$3,$4)",
                    )
                    .bind(ctx)
                    .bind(i as i64)
                    .bind(&digest)
                    .bind(&event_id)
                    .execute(&mut *tx)
                    .await?;
                    let material=Event::new(event_id,if obs.constructed{"Parent-Constructed-Material"}else{"Inherited-Material"}.into(),
                                    "cognitive_material".into(),"context/fork_observation".into(),
                                    json!({"context_id":ctx,"session_id":sid,"material_ordinal":i,"constructed":obs.constructed})
                                        .as_object().unwrap().clone());
                    $append(&mut tx, &material).await?;
                }
                let mut audit=Event::new(format!("fork_receipt_{}",request.command),"System-Delegation".into(),
                    "runtime_control".into(),"runtime/cognitive_branch_committed".into(),
                    json!({"context_id":parent.context_id,"session_id":parent.session_id,
                       "root_turn_id":request.parent_route.root,"child_context_id":ctx,"child_session_id":sid,
                       "child_root":start_id,"delegation_id":receipt.delegation_id,
                       "source_event_id":format!("delegate_request_{}",request.command),"receipt":receipt,
                       "snapshot_id":receipt.snapshot_id,"status":"committed"}).as_object().unwrap().clone());
                audit.sequence=Some(u64::try_from($append(&mut tx,&audit).await?)?);
                let mut start = Event::new(
                    start_id,
                    "System-Delegation".into(),
                    crate::event::TYPE_USER_MESSAGE.into(),
                    "chat/user_message".into(),
                    json!({"context_id":ctx,"session_id":sid,"principal_id":principal,
                                "model_alias":request.model,"reasoning_effort":request.reasoning_effort,
                                "delegation_id":receipt.delegation_id,"text":request.task})
                    .as_object()
                    .unwrap()
                    .clone(),
                );
                let seq = $append(&mut tx, &start).await?;
                start.sequence = Some(u64::try_from(seq)?);
                $signal(&mut tx, agent, ctx, sid, &start, seq).await?;
                tx.commit().await?;
                Ok(Handoff {
                    receipt,
                    start: Some(start),
                    audit:Some(audit),
                })
            }
        }
    };
}
backend!(
    sqlite,
    sqlx::Sqlite,
    "BEGIN IMMEDIATE",
    SQLITE_SESSION,
    "",
    crate::memory::sqlite::append_branch_event,
    crate::memory::sqlite::save_branch_checkpoint,
    crate::memory::sqlite::signal_branch
);
backend!(
    postgres,
    sqlx::Postgres,
    "BEGIN",
    PG_SESSION,
    " FOR UPDATE",
    crate::memory::postgres::append_branch_event,
    crate::memory::postgres::save_branch_checkpoint,
    crate::memory::postgres::signal_branch
);
