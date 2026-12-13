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
    "CREATE TABLE IF NOT EXISTS cognitive_branches (
        context_id TEXT PRIMARY KEY REFERENCES contextdb_forks(context_id),
        session_id TEXT NOT NULL UNIQUE, delegation_id TEXT NOT NULL UNIQUE,
        source_id TEXT NOT NULL REFERENCES cognitive_snapshots(id), request_hash TEXT NOT NULL,
        execution TEXT NOT NULL, receipt TEXT NOT NULL,start_event_id TEXT NOT NULL UNIQUE)",
    "CREATE INDEX IF NOT EXISTS idx_cognitive_branches_source ON cognitive_branches(source_id,context_id)",
    "CREATE TABLE IF NOT EXISTS cognitive_material (
        digest TEXT PRIMARY KEY, body TEXT NOT NULL, bytes BIGINT NOT NULL)",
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
    pub(crate) parent_root: Option<String>,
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
            Execution::Normal {} => true,
            Execution::Sealed {} => matches!(name, "context_tx" | "recall" | "no_reply"),
            Execution::Independent { .. } => false,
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

macro_rules! backend {
    ($name:ident,$db:ty,$begin:expr,$session:expr,$lock:expr,$append:path,$snapshot:path,$signal:path) => {
        pub(crate) mod $name {
            use super::*;
            type Pool = sqlx::Pool<$db>;
            type Tx<'a> = sqlx::Transaction<'a, $db>;
            async fn authorized(tx: &mut Tx<'_>, ctx: &str) -> Result<Option<BranchPolicy>, Error> {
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
                Ok(Some(BranchPolicy {
                    context_id: row.try_get("context_id")?,
                    session_id: row.try_get("session_id")?,
                    principal_id: row.try_get("principal_id")?,
                    start_event_id: row.try_get("start_event_id")?,
                    execution: serde_json::from_str(&row.try_get::<String, _>("execution")?)?,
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

            pub(crate) async fn commission(pool: &Pool, request: &Commission) -> Result<Handoff, Error> {
                use crate::context_db_runtime::materialize_context_state_snapshot as encode;
                use crate::context_store::{context_state_commitment, ContextStateHead};
                use serde_json::json;
                let receipt = request.receipt()?;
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
                )
                .await?;
                if pinned != request.pinned {
                    return Err("Stale cognitive snapshot".into());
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
                    sqlx::query(
                        "INSERT INTO cognitive_material(digest,body,bytes) VALUES($1,$2,$3)
                                    ON CONFLICT(digest) DO NOTHING",
                    )
                    .bind(&digest)
                    .bind(&obs.text)
                    .bind(obs.text.len() as i64)
                    .execute(&mut *tx)
                    .await?;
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
                       "root_turn_id":request.parent_root,"child_context_id":ctx,"child_session_id":sid,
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
