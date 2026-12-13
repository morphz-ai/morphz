//! Offline execution node for single-module Yao workspaces. The native
//! compiler has no host operations, dynamic dispatch, packages or ambient I/O.
//! Files are logical names backed by immutable inputs and a private overlay.
use super::cognitive_snapshot::{hash, Scope};
use crate::orchestrator::context::cognitive_fork::{Execution, Network};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::Row;

type Error = Box<dyn std::error::Error + Send + Sync>;
const UNAVAILABLE: &str = "ISOLATION_UNAVAILABLE";
const MAX_SOURCE: usize = 16 * 1024;
const MAX_REVISION: i64 = 128;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct YaoProject {
    pub revision: String,
    pub dependency_lock: String,
    pub source: String,
    pub tests: Vec<(i64, i64)>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkspaceOp {
    Read {
        path: String,
    },
    Write {
        path: String,
        expected_revision: i64,
        text: String,
    },
    Compile {},
    Test {},
    Patch {},
}
#[derive(Debug, Clone)]
pub struct WorkspaceCall {
    pub(crate) context_id: String,
    pub(crate) session_id: String,
    pub(crate) principal: String,
    pub(crate) command: String,
    pub(crate) operation: WorkspaceOp,
}

pub(crate) const SCHEMA:&[&str]=&[
"CREATE TABLE IF NOT EXISTS cognitive_projects (
    handle TEXT PRIMARY KEY, context_id TEXT NOT NULL, session_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,bound_at TEXT NOT NULL,toolchain TEXT NOT NULL,
    project TEXT NOT NULL, revoked BIGINT NOT NULL DEFAULT 0)",
"CREATE TABLE IF NOT EXISTS cognitive_workspaces (
    context_id TEXT PRIMARY KEY REFERENCES cognitive_branches(context_id),
    handle TEXT NOT NULL REFERENCES cognitive_projects(handle), revision BIGINT NOT NULL DEFAULT 0)",
"CREATE TABLE IF NOT EXISTS cognitive_edits (
    context_id TEXT NOT NULL REFERENCES cognitive_workspaces(context_id),revision BIGINT NOT NULL,
    command TEXT NOT NULL, content TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(context_id,revision), UNIQUE(context_id,command))",
];

// Binding the compiler sources prevents silently switching toolchains on recovery.
fn toolchain() -> Result<String, Error> {
    static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    Ok(KEY
        .get_or_init(|| {
            hash(
                b"yao-offline-v1",
                &(
                    include_str!("../../../yao/src/sema.rs"),
                    include_str!("../../../yao/src/eval.rs"),
                    include_str!("../../../yao/src/syntax.rs"),
                    include_str!("../../../yao/src/types.rs"),
                ),
            )
            .expect("fixed source hashes")
        })
        .clone())
}
fn compile(source: &str) -> Result<yao_lang::Program, Error> {
    use yao_lang::{AnalysisLimits, HirKind, StaticProfile, Type};
    let limits = AnalysisLimits {
        parse: yao_lang::ParseLimits {
            max_nesting: 32,
            max_source_bytes: MAX_SOURCE,
        },
        max_expression_depth: 32,
        max_hir_nodes: 256,
        max_functions: 0,
        max_fields: 8,
        ..Default::default()
    };
    let mut profile = StaticProfile::default();
    profile.bindings.insert("input".into(), Type::Int);
    let p = yao_lang::analyze(source, &profile, limits)?;
    let mut valid = p.effects.is_empty() && p.types.is_empty() && p.output == Type::Int;
    p.body.visit(&mut |node| {
        valid &= matches!(node.ty, Type::Int | Type::Bool)
            && matches!(
                node.kind,
                HirKind::Literal { .. }
                    | HirKind::Reference { .. }
                    | HirKind::Pure { .. }
                    | HirKind::If { .. }
            );
        valid
    });
    if !valid {
        return Err("Requires a pure Int expression over input".into());
    }
    Ok(p)
}

fn handle(scope: &Scope, bound: &str, project: &YaoProject) -> Result<String, Error> {
    if project.revision.is_empty()
        || project.revision.len() > 256
        || project.dependency_lock.len() > 4096
        || project.source.len() > MAX_SOURCE
        || project.tests.is_empty()
        || project.tests.len() > 128
    {
        return Err("Invalid project limits".into());
    }
    hash(b"yao-project-v1", &(scope, bound, project, toolchain()?))
}

pub(crate) fn check(node: &Execution) -> Result<Option<&str>, Error> {
    match node {
        Execution::Independent {
            workspace_ref,
            network: Network::Off | Network::Pinned,
        } if workspace_ref.starts_with("sha256:") && workspace_ref.len() == 71 => {
            Ok(Some(workspace_ref))
        }
        Execution::Independent { .. } => Err(UNAVAILABLE.into()),
        _ => Ok(None),
    }
}

fn run(op: &WorkspaceOp, p: &YaoProject, source: &str, rev: i64) -> Result<Value, Error> {
    let out = match op {
        WorkspaceOp::Read { path } => match path.as_str() {
            "main.yao" => json!(source),
            "tests.json" => json!(p.tests),
            "deps.lock" => json!(p.dependency_lock),
            _ => return Err("Unknown private file".into()),
        },
        WorkspaceOp::Write { .. } => return Err("Invalid edit".into()),
        WorkspaceOp::Patch {} => {
            json!({"path":"main.yao","base":p.revision,"base_digest":hash(b"source",&p.source)?,
            "replace_with":source})
        }
        WorkspaceOp::Compile {} => json!({"compiled":compile(source)?.source_hash}),
        WorkspaceOp::Test {} => {
            let program = compile(source)?;
            let mut failures = Vec::new();
            for (input, expected) in &p.tests {
                let actual = yao_lang::evaluate_pure(
                    &program.body,
                    &mut [("input".into(), json!(input))].into(),
                    &program.types,
                )?;
                if actual != json!(expected) {
                    failures.push(json!({"input":input,"expected":expected,"actual":actual}));
                }
            }
            json!({"compiled":program.source_hash,"total":p.tests.len(),"failed":failures})
        }
    };
    Ok(json!({"revision":rev,"result":out}))
}

macro_rules! node {
    ($name:ident,$db:ty,$begin:expr,$lock:expr) => {
        pub(crate) mod $name {
            use super::*;
            type Pool = sqlx::Pool<$db>;
            type Tx<'a> = sqlx::Transaction<'a, $db>;
            pub(crate) async fn register(pool: &Pool, scope: &Scope, p: &YaoProject) -> Result<String, Error> {
                let mut tx = pool.begin_with($begin).await?;
                let bound=sqlx::query_scalar::<_,String>("SELECT b.bound_at FROM session_principal_bindings b
                                JOIN sessions s ON s.id=b.session_id JOIN cognitive_contexts c ON c.id=s.context_id
                                JOIN agents a ON a.id=s.agent_id AND a.id=c.agent_id
                                WHERE s.context_id=$1 AND b.session_id=$2 AND b.principal_id=$3 AND b.unbound_at IS NULL
                                AND s.status='active' AND c.status='active' AND a.status='active'")
                                .bind(&scope.context_id).bind(&scope.session_id).bind(&scope.principal_id)
                                .fetch_optional(&mut *tx).await?.ok_or(UNAVAILABLE)?;
                let id = handle(scope, &bound, p)?;
                sqlx::query("INSERT INTO cognitive_projects(handle,context_id,session_id,principal_id,bound_at,toolchain,project)
                                VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(handle) DO NOTHING")
                                .bind(&id).bind(&scope.context_id).bind(&scope.session_id).bind(&scope.principal_id)
                                .bind(bound).bind(toolchain()?).bind(serde_json::to_string(p)?).execute(&mut *tx).await?;
                verify(&mut tx, scope, &id).await?;
                tx.commit().await?;
                Ok(id)
            }

            pub(crate) async fn revoke(pool: &Pool, scope: &Scope, id: &str) -> Result<(), Error> {
                let r=sqlx::query("UPDATE cognitive_projects SET revoked=1 WHERE handle=$1 AND context_id=$2 AND session_id=$3 AND principal_id=$4")
                                .bind(id).bind(&scope.context_id).bind(&scope.session_id).bind(&scope.principal_id).execute(pool).await?;
                if r.rows_affected() != 1 {
                    return Err(UNAVAILABLE.into());
                }
                Ok(())
            }

            async fn verify(tx: &mut Tx<'_>, scope: &Scope, id: &str) -> Result<YaoProject, Error> {
                let row=sqlx::query(&format!("SELECT p.bound_at,p.project FROM cognitive_projects p
                                JOIN session_principal_bindings b ON b.session_id=p.session_id AND b.principal_id=p.principal_id
                                AND b.bound_at=p.bound_at AND b.unbound_at IS NULL
                                WHERE p.handle=$1 AND p.context_id=$2 AND p.session_id=$3 AND p.principal_id=$4
                                AND p.toolchain=$5 AND p.revoked=0{}", $lock))
                                .bind(id).bind(&scope.context_id).bind(&scope.session_id).bind(&scope.principal_id).bind(toolchain()?)
                                .fetch_optional(&mut **tx).await?.ok_or(UNAVAILABLE)?;
                let project: YaoProject = serde_json::from_str(&row.try_get::<String, _>("project")?)?;
                if handle(scope, &row.try_get::<String, _>("bound_at")?, &project)? != id {
                    return Err(UNAVAILABLE.into());
                }
                Ok(project)
            }
            pub(crate) async fn mount(
                tx: &mut Tx<'_>,
                scope: &Scope,
                ctx: &str,
                id: &str,
            ) -> Result<(), Error> {
                verify(tx, scope, id).await?;
                sqlx::query("INSERT INTO cognitive_workspaces(context_id,handle) VALUES($1,$2)")
                    .bind(ctx)
                    .bind(id)
                    .execute(&mut **tx)
                    .await?;
                Ok(())
            }

            pub(crate) async fn available(tx: &mut Tx<'_>, ctx: &str, id: &str) -> Result<(), Error> {
                let row=sqlx::query("SELECT w.context_id FROM cognitive_workspaces w
                                JOIN cognitive_projects p ON p.handle=w.handle
                                JOIN cognitive_branches f ON f.context_id=w.context_id JOIN delegations d ON d.id=f.delegation_id
                                WHERE w.context_id=$1 AND w.handle=$2 AND p.toolchain=$3 AND p.revoked=0
                                AND d.status IN ('queued','running')")
                                .bind(ctx).bind(id).bind(toolchain()?).fetch_optional(&mut **tx).await?;
                if row.is_none() {
                    return Err(UNAVAILABLE.into());
                }
                Ok(())
            }

            pub(crate) async fn operate(pool: &Pool, call: &WorkspaceCall) -> Result<Value, Error> {
                let mut tx = pool.begin_with($begin).await?;
                let ctx = &call.context_id;
                let row=sqlx::query(&format!("SELECT w.revision,w.handle,s.context_id,s.session_id,s.principal_id
                                FROM cognitive_workspaces w JOIN cognitive_branches f ON f.context_id=w.context_id
                                JOIN cognitive_snapshots s ON s.id=f.source_id JOIN delegations d ON d.id=f.delegation_id
                                WHERE w.context_id=$1 AND f.session_id=$2 AND s.principal_id=$3 AND d.status IN ('queued','running'){}", $lock))
                                .bind(ctx).bind(&call.session_id).bind(&call.principal).fetch_optional(&mut *tx).await?.ok_or(UNAVAILABLE)?;
                let id = row.try_get::<String, _>("handle")?;
                let rev = row.try_get::<i64, _>("revision")?;
                let origin = Scope {
                    context_id: row.try_get("context_id")?,
                    session_id: row.try_get("session_id")?,
                    principal_id: row.try_get("principal_id")?,
                };
                let project = verify(&mut tx, &origin, &id).await?;
                let policy = crate::memory::cognitive_branch::$name::authorized(&mut tx, ctx)
                    .await?
                    .ok_or(UNAVAILABLE)?;
                if check(&policy.execution)? != Some(&id)
                    || policy.principal_id != call.principal
                    || policy.session_id != call.session_id
                {
                    return Err(UNAVAILABLE.into());
                }
                let out = if let WorkspaceOp::Write {
                    path,
                    expected_revision,
                    text,
                } = &call.operation
                {
                    if path != "main.yao"
                        || text.len() > MAX_SOURCE
                        || call.command.is_empty()
                        || call.command.len() > 128
                    {
                        return Err("Invalid workspace edit".into());
                    }
                    let digest = hash(b"edit-v1", &call.operation)?;
                    if let Some(old) = sqlx::query(
                        "SELECT revision,digest FROM cognitive_edits WHERE context_id=$1 AND command=$2",
                    )
                    .bind(ctx)
                    .bind(&call.command)
                    .fetch_optional(&mut *tx)
                    .await?
                    {
                        if old.try_get::<String, _>("digest")? != digest {
                            return Err("Workspace command conflict".into());
                        }
                        json!({"revision":old.try_get::<i64,_>("revision")?})
                    } else {
                        if rev != *expected_revision || !(0..MAX_REVISION).contains(&rev) {
                            return Err("Workspace revision conflict or limit".into());
                        }
                        let r=sqlx::query("UPDATE cognitive_workspaces SET revision=revision+1 WHERE context_id=$1 AND revision=$2")
                                        .bind(ctx).bind(rev).execute(&mut *tx).await?;
                        if r.rows_affected() != 1 {
                            return Err("Workspace revision conflict".into());
                        }
                        sqlx::query("INSERT INTO cognitive_edits(context_id,revision,command,content,digest) VALUES($1,$2,$3,$4,$5)")
                                        .bind(ctx).bind(rev+1).bind(&call.command).bind(text).bind(digest)
                                        .execute(&mut *tx).await?;
                        json!({"revision":rev+1})
                    }
                } else {
                    let source = if rev == 0 {
                        project.source.clone()
                    } else {
                        let edit = sqlx::query(
                            "SELECT content,digest FROM cognitive_edits WHERE context_id=$1 AND revision=$2",
                        )
                        .bind(ctx)
                        .bind(rev)
                        .fetch_optional(&mut *tx)
                        .await?
                        .ok_or(UNAVAILABLE)?;
                        let text = edit.try_get::<String, _>("content")?;
                        if hash(
                            b"edit-v1",
                            &WorkspaceOp::Write {
                                path: "main.yao".into(),
                                expected_revision: rev - 1,
                                text: text.clone(),
                            },
                        )? != edit.try_get::<String, _>("digest")?
                        {
                            return Err(UNAVAILABLE.into());
                        }
                        text
                    };
                    run(&call.operation, &project, &source, rev)?
                };
                tx.commit().await?;
                Ok(out)
            }
        }
    }
}
node!(sqlite, sqlx::Sqlite, "BEGIN IMMEDIATE", "");
node!(postgres, sqlx::Postgres, "BEGIN", " FOR UPDATE");
