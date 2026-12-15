// Included by the two native stores. One row per content address, one
// lifetime pin per branch+address. Pins belong to the durable branch, not the
// expiring capture handle. After the last branch is purged its pages may go.
use super::writable::{self as cow, Manifest, Pack, Root};
use crate::context_db::ContextDbError;
use crate::context_store::{
    ContextMutationPlan, ContextStateCommitment, ContextStateHead, ContextStateRecord,
};

fn slot(context: &str) -> ResultOf<i64> {
    if !cow::is_branch(context) {
        return Err("invalid writable branch id".into());
    }
    Ok(i64::from_str_radix(&context[context.len() - 15..], 16)?)
}
fn root_slot(revision: u64) -> String {
    format!("mind:{revision}")
}

async fn pin_pages(c: &mut Conn, context: &str, pack: &Pack, snapshot: bool) -> ResultOf<()> {
    use std::collections::BTreeSet;
    if !cow::is_branch(context) || pack.blocks.len() > 5000 {
        return Err("invalid writable fork ownership".into());
    }
    if pack.blocks.is_empty() {
        return Ok(());
    }
    quota(c, 0, 0).await?;
    let pin = slot(context)?;
    let keys = pack.blocks.keys().collect::<Vec<_>>();
    let key_sql = if D.sqlite() {
        "SELECT value FROM json_each($1)"
    } else {
        "SELECT value FROM jsonb_array_elements_text(CAST($1 AS jsonb)) AS t(value)"
    };
    // A directory record holds the page; a start record binds the same key
    // to a single branch. A truncated slot collision fails closed.
    let mut new = Vec::new();
    for chunk in keys.chunks(64) {
        let exists=sqlx::query_scalar::<_,String>(&format!("SELECT owner FROM mz_fork_records WHERE owner IN ({key_sql}) AND kind='directory' AND ordinal=0 AND expires_at=9223372036854775807"))
        .bind(serde_json::to_string(chunk)?).fetch_all(&mut *c).await?.into_iter().collect::<BTreeSet<_>>();
        for k in chunk {
            if !exists.contains(k.as_str()) {
                new.push(*k)
            }
        }
    }

    let total = new
        .iter()
        .map(|id| pack.blocks[*id].len() as i64)
        .sum::<i64>();
    quota(c, total, new.len() as i64).await?;
    // Pack at most 32 addresses or one page's byte budget per statement.
    // Bind contents directly; JSON encoding can multiply a binary-safe size.
    let mut rest = new.as_slice();
    while !rest.is_empty() {
        let mut bytes = 0;
        let count = rest
            .iter()
            .take(32)
            .take_while(|k| {
                bytes += pack.blocks[**k].len();
                bytes <= 768 * 1024
            })
            .count();
        if count == 0 {
            return Err("fork page exceeds row limit".into());
        }
        let (chunk, tail) = rest.split_at(count);
        let mut q=sqlx::QueryBuilder::new("INSERT INTO mz_fork_records(owner,kind,ordinal,context_id,session_id,principal_id,expires_at,body,checksum,bytes) ");
        q.push_values(chunk, |mut row, id| {
            let body = &pack.blocks[*id];
            row.push_bind(*id)
                .push("'directory'")
                .push("0")
                .push("''")
                .push("''")
                .push("''")
                .push("9223372036854775807")
                .push_bind(body)
                .push_bind(*id)
                .push_bind(body.len() as i64);
        });
        q.build().execute(&mut *c).await?;
        rest = tail;
    }
    let mut charged = 0;
    for chunk in keys.chunks(64) {
        let list = serde_json::to_string(chunk)?;
        let q=format!("INSERT INTO mz_fork_records(owner,kind,ordinal,context_id,session_id,principal_id,expires_at,body,checksum,bytes)
            SELECT owner,'start',$2,$3,'','',9223372036854775807,$4,owner,1 FROM mz_fork_records
            WHERE owner IN ({key_sql}) AND kind='directory' AND ordinal=0 ON CONFLICT(owner,kind,ordinal) DO NOTHING");
        let count = sqlx::query(&q)
            .bind(&list)
            .bind(pin)
            .bind(context)
            .bind(if snapshot { "2" } else { "1" })
            .execute(&mut *c)
            .await?
            .rows_affected() as i64;
        charged += count;
        if count == chunk.len() as i64 {
            continue;
        }
        if snapshot && count < chunk.len() as i64 {
            sqlx::query(&format!("UPDATE mz_fork_records SET body='2' WHERE owner IN ({key_sql}) AND kind='start' AND ordinal=$2 AND context_id=$3 AND body='1'"))
                .bind(&list).bind(pin).bind(context).execute(&mut *c).await?;
        }
        let n=sqlx::query_scalar::<_,i64>(&format!("SELECT COUNT(*) FROM mz_fork_records WHERE owner IN ({key_sql}) AND kind='start' AND ordinal=$2 AND context_id=$3"))
            .bind(list).bind(pin).bind(context).fetch_one(&mut *c).await?;
        if n != chunk.len() as i64 {
            return Err("fork page pin conflict".into());
        }
    }
    quota(c, charged, charged).await
}

fn page_read_query() -> String {
    if !D.sqlite() {
        // Drive both seeks from the at-most-eight requested addresses. A
        // semi-join over IN may scan every permanent page in the expiry index.
        return "SELECT p.owner,p.body FROM jsonb_array_elements_text(CAST($1 AS jsonb)) AS k(id)
            CROSS JOIN LATERAL (SELECT r.owner FROM mz_fork_records r
              WHERE r.owner=k.id AND r.kind='start' AND r.ordinal=$2 AND r.context_id=$3
                AND r.expires_at=9223372036854775807 OFFSET 0) pin
            CROSS JOIN LATERAL (SELECT p.owner,p.body FROM mz_fork_records p
              WHERE p.owner=pin.owner AND p.kind='directory' AND p.ordinal=0
                AND p.expires_at=9223372036854775807 OFFSET 0) p LIMIT 8"
            .into();
    }
    "SELECT p.owner,p.body FROM mz_fork_records p
        WHERE p.owner IN (SELECT value FROM json_each($1)) AND p.kind='directory' AND p.ordinal=0
        AND p.expires_at=9223372036854775807
        AND EXISTS(SELECT 1 FROM mz_fork_records r WHERE r.owner=p.owner AND r.kind='start'
            AND r.ordinal=$2 AND r.context_id=$3 AND r.expires_at=9223372036854775807) LIMIT 8"
        .into()
}

async fn read_pages(
    c: &mut Conn,
    context: &str,
    m: &Manifest,
) -> ResultOf<BTreeMap<String, String>> {
    let mut blocks = BTreeMap::new();
    let pin = slot(context)?;
    let q = page_read_query();
    let mut remaining = m.bytes;
    for chunk in m.pages.chunks(8) {
        for (id, body) in sqlx::query_as::<_, (String, String)>(&q)
            .bind(serde_json::to_string(chunk)?)
            .bind(pin)
            .bind(context)
            .fetch_all(&mut *c)
            .await?
        {
            if let std::collections::btree_map::Entry::Vacant(entry) = blocks.entry(id) {
                remaining = remaining
                    .checked_sub(body.len())
                    .ok_or("fork page budget")?;
                entry.insert(body);
            }
        }
    }
    Ok(blocks)
}

async fn unpack_root(
    c: &mut Conn,
    context: &str,
    revision: u64,
    hash: &str,
    root: &Root,
) -> ResultOf<MindState> {
    root.verify(context, &root_slot(revision))?;
    let blocks = read_pages(c, context, &root.data).await?;
    let manifest = root.data.clone();
    let hash = hash.to_owned();
    tokio::task::spawn_blocking(move || {
        let state = manifest.unpack(&blocks)?;
        if state.version != revision || mind_state_hash(&state)? != hash {
            return Err("writable fork commitment mismatch".into());
        }
        Ok(state)
    })
    .await?
}

const WRITE_ROOT: &str = "morphz/writable/1";
// Version 1 ContextDB holds a tiny private physical tree. Its only payload is
// the root reference; native heads retain the logical state and commit hash.
// The generic AST reader must never interpret this root as a plain Mind.
async fn read_root(c: &mut Conn, context: &str) -> ResultOf<(Root, ContextStateRecord)> {
    let q="SELECT h.revision,h.state_hash,h.head_event_id,h.updated_at,d.root_hash,n.body_sexpr,d.revision,n.content_hash,n.subtree_hash,n.node_revision
      FROM contextdb_runtime_heads h JOIN contextdb_contexts d ON d.context_id=h.context_id
      JOIN contextdb_nodes n ON n.context_id=h.context_id AND n.node_id=d.root_node_id
      JOIN cognitive_contexts ctx ON ctx.id=h.context_id
      WHERE h.context_id=$1 AND ctx.seed_projection='cognitive_normal' AND d.root_node_id=$2 AND d.schema_version=1 AND n.parent_id IS NULL AND n.order_key=0 AND n.owner_domain='runtime_control'";
    let row = sqlx::query(q)
        .bind(context)
        .bind(WRITE_ROOT)
        .fetch_optional(&mut *c)
        .await?;
    let Some(row) = row else {
        return Err("writable fork root unavailable".into());
    };
    let revision = u64::try_from(row.try_get::<i64, _>(0)?)?;
    let state_hash: String = row.try_get(1)?;
    let head_event_id: Option<String> = row.try_get(2)?;
    let updated_at: DateTime<Utc> = row.try_get::<String, _>(3)?.parse()?;
    let root_hash: String = row.try_get(4)?;
    let body: String = row.try_get(5)?;
    let doc = body
        .strip_prefix("(writable ")
        .and_then(|s| s.split_once(' ').map(|(v, _)| v))
        .ok_or("invalid writable reference")?;
    let root: Root = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(doc)?)?;
    let physical = physical_node(context, &root, &state_hash, &head_event_id, updated_at)?;
    if row.try_get::<i64, _>(6)?
        != i64::try_from(revision)?
            .checked_add(1)
            .ok_or("invalid fork revision")?
        || row.try_get::<i64, _>(9)? != row.try_get::<i64, _>(6)?
        || row.try_get::<String, _>(7)? != physical.1
        || row.try_get::<String, _>(8)? != physical.2
        || body != physical.0
        || root_hash != physical.2
    {
        return Err("invalid writable fork head".into());
    }
    let state = unpack_root(c, context, revision, &state_hash, &root).await?;
    Ok((
        root,
        ContextStateRecord {
            context_id: context.into(),
            state,
            state_hash,
            revision,
            head_event_id,
            updated_at,
        },
    ))
}

pub(crate) async fn read_branch(
    c: &mut Conn,
    context: &str,
) -> ResultOf<Option<ContextStateRecord>> {
    Ok(Some(read_root(c, context).await?.1))
}
pub(crate) async fn branch_snapshot(
    c: &mut Conn,
    context: &str,
    revision: u64,
    hash: &str,
    s: &serde_json::Value,
) -> ResultOf<serde_json::Value> {
    let root: Root = serde_json::from_value(
        s.get("writable")
            .ok_or("missing fork snapshot reference")?
            .clone(),
    )?;
    Ok(serde_json::to_value(
        unpack_root(c, context, revision, hash, &root).await?,
    )?)
}
pub(crate) async fn create_branch(
    c: &mut Conn,
    work: &ordinary::Work,
) -> ResultOf<serde_json::Value> {
    let g = &work.genesis;
    let ctx = &g.receipt.context_id;
    let head = ContextStateHead {
        context_id: ctx.clone(),
        revision: 0,
        state_hash: g.receipt.projected_hash.clone(),
        head_event_id: Some(g.seed.id.clone()),
        updated_at: g.seed.timestamp,
    };
    pin_pages(c, ctx, &work.pack, true).await?;
    publish_index(c, ctx, "frame", &work.index[0], true).await?;
    publish_index(c, ctx, "event", &work.index[1], true).await?;
    install_root(c, &head, &work.root).await?;
    Ok(json!({"writable":work.root}))
}

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
fn physical_node(
    context: &str,
    root: &Root,
    hash: &str,
    event: &Option<String>,
    at: DateTime<Utc>,
) -> ResultOf<(String, String, String)> {
    use crate::context_db::{calculate_subtree_hash, canonicalize_body, AuthorityDomain};
    let header = rewind::digest(&(context, hash, event, at))?;
    let (body, content) = canonicalize_body(&format!(
        "(writable {} {})",
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(root)?),
        header
    ))?;
    let subtree = calculate_subtree_hash(WRITE_ROOT, AuthorityDomain::RuntimeControl, &body, &[]);
    Ok((body, content, subtree))
}

async fn install_root(c: &mut Conn, head: &ContextStateHead, root: &Root) -> ResultOf<()> {
    let ctx = &head.context_id;
    let at = head
        .updated_at
        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let (body, content, tree) = physical_node(
        ctx,
        root,
        &head.state_hash,
        &head.head_event_id,
        head.updated_at,
    )?;
    let n = i64::try_from(head.revision)?
        .checked_add(1)
        .ok_or("fork version overflow")?;
    if n == 1 {
        sqlx::query("INSERT INTO contextdb_contexts(context_id,tenant_id,agent_id,revision,root_node_id,root_hash,schema_version,created_at,updated_at) SELECT id,agent_id,agent_id,1,$2,$3,1,$4,$4 FROM cognitive_contexts WHERE id=$1 AND seed_projection='cognitive_normal'")
        .bind(ctx).bind(WRITE_ROOT).bind(&tree).bind(&at).execute(&mut *c).await?;
        sqlx::query("INSERT INTO contextdb_nodes(context_id,node_id,parent_id,order_key,owner_domain,node_revision,body_sexpr,content_hash,subtree_hash) VALUES($1,$2,NULL,0,'runtime_control',1,$3,$4,$5)")
        .bind(ctx).bind(WRITE_ROOT).bind(&body).bind(&content).bind(&tree).execute(&mut *c).await?;
        sqlx::query("INSERT INTO contextdb_runtime_heads(context_id,revision,state_hash,head_event_id,updated_at) VALUES($1,0,$2,$3,$4)")
        .bind(ctx).bind(&head.state_hash).bind(&head.head_event_id).bind(&at).execute(c).await?;
    } else {
        if sqlx::query("UPDATE contextdb_contexts SET revision=$2,root_hash=$3,updated_at=$4 WHERE context_id=$1 AND revision=$5 AND root_node_id=$6")
            .bind(ctx).bind(n).bind(&tree).bind(&at).bind(n-1).bind(WRITE_ROOT).execute(&mut *c).await?.rows_affected()!=1 ||
        sqlx::query("UPDATE contextdb_nodes SET node_revision=$2,body_sexpr=$3,content_hash=$4,subtree_hash=$5 WHERE context_id=$1 AND node_id=$6 AND node_revision=$7")
            .bind(ctx).bind(n).bind(&body).bind(&content).bind(&tree).bind(WRITE_ROOT).bind(n-1).execute(&mut *c).await?.rows_affected()!=1 ||
        sqlx::query("UPDATE contextdb_runtime_heads SET revision=$2,state_hash=$3,head_event_id=$4,updated_at=$5 WHERE context_id=$1 AND revision=$6")
            .bind(ctx).bind(n-1).bind(&head.state_hash).bind(&head.head_event_id).bind(&at).bind(n-2).execute(c).await?.rows_affected()!=1 {
            return Err("fork physical commit conflict".into())
        }
    }
    Ok(())
}

pub(crate) struct PreparedBranch {
    previous: Root,
    previous_hash: String,
    head: ContextStateHead,
    root: Root,
    pack: Pack,
    index: lexical::Built,
}
// Prepare all CPU-heavy data against a consistent read snapshot, then
// release the reader before taking the shared quota/SQLite writer lock.
// Recheck both the logical fence and physical root under the writer.
pub(crate) async fn prepare_branch(
    pool: &Pool,
    plan: &ContextMutationPlan,
    next: &MindState,
    commit: &ContextStateCommitment,
    event: &str,
    at: DateTime<Utc>,
) -> Result<PreparedBranch, ContextDbError> {
    let ctx = &plan.context_id;
    let corruption = |e: DynError| ContextDbError::Corrupt(e.to_string());
    let mut tx = begin_read(pool).await.map_err(corruption)?;
    let (old, current) = read_root(&mut tx, ctx).await.map_err(corruption)?;
    tx.commit().await?;
    if current.revision != plan.expected_revision || current.state_hash != plan.expected_state_hash
    {
        return Err(ContextDbError::Conflict {
            context_id: ctx.clone(),
            expected: plan.expected_revision,
            actual: current.revision,
        });
    }
    let previous_hash = physical_node(
        ctx,
        &old,
        &current.state_hash,
        &current.head_event_id,
        current.updated_at,
    )
    .map_err(corruption)?
    .2;
    let head = ContextStateHead {
        context_id: ctx.clone(),
        revision: next.version,
        state_hash: commit.state_hash().into(),
        head_event_id: Some(event.into()),
        updated_at: at,
    };
    cow::verify_transition(&current, plan, next, commit, &head).map_err(corruption)?;
    let mut pack = Pack::default();
    let m = pack.pack(&old.data.scope, next).map_err(corruption)?;
    let root = Root::bind(ctx, &root_slot(next.version), m).map_err(corruption)?;
    let index = lexical::Built::frames(&root.data.scope, ctx, next).map_err(corruption)?;
    Ok(PreparedBranch {
        previous: old,
        previous_hash,
        head,
        root,
        pack,
        index,
    })
}

pub(crate) async fn commit_branch(
    c: &mut Conn,
    plan: &ContextMutationPlan,
    prepared: PreparedBranch,
    snapshot: bool,
) -> Result<(ContextStateHead, serde_json::Value), ContextDbError> {
    let PreparedBranch {
        previous: old,
        previous_hash,
        head,
        root,
        mut pack,
        index,
    } = prepared;
    let ctx = &plan.context_id;
    let corruption = |e: DynError| ContextDbError::Corrupt(e.to_string());
    let lock = if D.sqlite() {
        ""
    } else {
        " FOR UPDATE OF h,d,n"
    };
    let current=sqlx::query_as::<_,(i64,String,String,String)>(&format!("SELECT h.revision,h.state_hash,d.root_hash,n.subtree_hash FROM contextdb_runtime_heads h
        JOIN contextdb_contexts d ON d.context_id=h.context_id JOIN contextdb_nodes n ON n.context_id=h.context_id AND n.node_id=d.root_node_id
        WHERE h.context_id=$1 AND d.root_node_id=$2{lock}")).bind(ctx).bind(WRITE_ROOT).fetch_one(&mut *c).await?;
    let actual = u64::try_from(current.0)
        .map_err(|_| ContextDbError::Corrupt("invalid fork head revision".into()))?;
    if actual != plan.expected_revision || current.1 != plan.expected_state_hash {
        return Err(ContextDbError::Conflict {
            context_id: ctx.clone(),
            expected: plan.expected_revision,
            actual,
        });
    }
    if current.2 != previous_hash || current.3 != previous_hash {
        return Err(ContextDbError::Corrupt(
            "writable root changed without revision".into(),
        ));
    }
    if !snapshot {
        let existing = old.data.pages.iter().collect::<BTreeSet<_>>();
        pack.blocks.retain(|key, _| !existing.contains(key));
    }
    pin_pages(c, ctx, &pack, snapshot)
        .await
        .map_err(corruption)?;
    release_superseded(c, ctx, &old.data, &root.data)
        .await
        .map_err(corruption)?;
    publish_index(c, ctx, "frame", &index, false)
        .await
        .map_err(corruption)?;
    install_root(c, &head, &root).await.map_err(corruption)?;
    Ok((head, json!({"writable":root})))
}

pub(crate) async fn latest_branch_snapshot(
    c: &mut Conn,
    context: &str,
) -> ResultOf<Option<MindSnapshotRecord>> {
    let Some(row)=sqlx::query("SELECT id,revision,CAST(state_json AS TEXT),state_hash,head_event_id,created_at FROM mind_snapshots WHERE context_id=$1 ORDER BY revision DESC LIMIT 1").bind(context).fetch_optional(&mut *c).await? else{return Err("missing writable snapshot".into())};
    let revision = u64::try_from(row.try_get::<i64, _>(1)?)?;
    let state_hash: String = row.try_get(3)?;
    let state = branch_snapshot(
        c,
        context,
        revision,
        &state_hash,
        &serde_json::from_str(&row.try_get::<String, _>(2)?)?,
    )
    .await?;
    Ok(Some(MindSnapshotRecord {
        context_id: context.into(),
        id: row.try_get(0)?,
        state_hash,
        revision,
        state,
        head_event_id: row.try_get(4)?,
        created_at: row.try_get::<String, _>(5)?.parse()?,
    }))
}
pub(crate) async fn decode_branch(
    c: &mut Conn,
    context: &str,
    value: serde_json::Value,
    head: &ContextStateHead,
) -> ResultOf<Option<ContextStateRecord>> {
    // Decode the root captured by the original statement. Never refetch a
    // newer branch head after its session/frontier were fixed.
    let snap: crate::context_db_runtime::RuntimeContextSnapshot = serde_json::from_value(value)?;
    if snap.context_id != context
        || head.context_id != context
        || snap.nodes.len() != 1
        || snap.root_node_id != WRITE_ROOT
        || head.revision.checked_add(1) != Some(snap.revision)
    {
        return Err("invalid branch snapshot".into());
    }
    let node = &snap.nodes[0];
    let doc = node
        .body_sexpr
        .strip_prefix("(writable ")
        .and_then(|s| s.split_once(' ').map(|(v, _)| v))
        .ok_or("invalid writable reference")?;
    let root: Root = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(doc)?)?;
    let physical = physical_node(
        context,
        &root,
        &head.state_hash,
        &head.head_event_id,
        head.updated_at,
    )?;
    if node.node_id != WRITE_ROOT
        || node.parent_id.is_some()
        || node.order_key != 0
        || node.owner_domain != crate::context_db::AuthorityDomain::RuntimeControl
        || node.node_revision != snap.revision
        || node.body_sexpr != physical.0
        || node.content_hash != physical.1
        || node.subtree_hash != physical.2
        || snap.root_hash != physical.2
    {
        return Err("invalid writable snapshot metadata".into());
    }
    let state = unpack_root(c, context, head.revision, &head.state_hash, &root).await?;
    Ok(Some(ContextStateRecord {
        context_id: context.into(),
        state,
        revision: head.revision,
        state_hash: head.state_hash.clone(),
        head_event_id: head.head_event_id.clone(),
        updated_at: head.updated_at,
    }))
}
pub(crate) async fn restore_seed(pool: &Pool, context: &str, seed: &mut Event) -> ResultOf<()> {
    let hash = seed
        .payload
        .get("projected_hash")
        .and_then(|v| v.as_str())
        .ok_or("missing writable fork hash")?;
    let row=sqlx::query("SELECT CAST(state_json AS TEXT),state_hash FROM mind_snapshots WHERE context_id=$1 AND revision=0 AND head_event_id=$2")
        .bind(context).bind(&seed.id).fetch_one(pool).await?;
    let value: serde_json::Value = serde_json::from_str(&row.try_get::<String, _>(0)?)?;
    let root: Root = serde_json::from_value(value["writable"].clone())?;
    if hash != row.try_get::<String, _>(1)?
        || seed
            .payload
            .get("branch_commitment")
            .and_then(|v| v.as_str())
            != Some(&root.seal)
        || seed.payload.contains_key("state_after")
        || seed.id
            != format!(
                "fork_seed_{}",
                context
                    .strip_prefix("delegate-context-")
                    .ok_or("wrong seed context")?
            )
    {
        return Err("invalid writable fork seed".into());
    }
    let state = unpack_root(&mut *pool.acquire().await?, context, 0, hash, &root).await?;
    seed.payload
        .insert("state_after".into(), serde_json::to_value(state)?);
    Ok(())
}
// Only a live head and actual Mind snapshots pin pages. Retaining the
// genesis forever while its branch exists keeps event replay independent of
// the capture lifetime. A superseded *intermediate* revision does not pin.
async fn release_superseded(
    c: &mut Conn,
    context: &str,
    old: &Manifest,
    new: &Manifest,
) -> ResultOf<()> {
    let ids = old
        .pages
        .iter()
        .filter(|p| !new.pages.contains(p))
        .collect::<BTreeSet<_>>();
    if ids.is_empty() {
        return Ok(());
    }
    let keys = ids.into_iter().cloned().collect::<Vec<_>>();
    release_pins(c, context, &keys).await
}
async fn release_pins(c: &mut Conn, context: &str, keys: &[String]) -> ResultOf<()> {
    if keys.is_empty() {
        return Ok(());
    }
    let pin = slot(context)?;
    let key_sql = if D.sqlite() {
        "SELECT value FROM json_each($1)"
    } else {
        "SELECT value FROM jsonb_array_elements_text(CAST($1 AS jsonb)) AS t(value)"
    };
    for chunk in keys.chunks(32) {
        let list = serde_json::to_string(chunk)?;
        let n=sqlx::query(&format!("DELETE FROM mz_fork_records WHERE owner IN ({key_sql}) AND kind='start' AND ordinal=$2 AND context_id=$3 AND body='1'"))
            .bind(&list).bind(pin).bind(context).execute(&mut *c).await?.rows_affected() as i64;
        let bytes=sqlx::query_scalar::<_,i64>(&format!("DELETE FROM mz_fork_records WHERE owner IN ({key_sql}) AND kind='directory' AND ordinal=0 AND NOT EXISTS(SELECT 1 FROM mz_fork_records r WHERE r.owner=mz_fork_records.owner AND r.kind='start') RETURNING bytes"))
            .bind(&list).fetch_all(&mut *c).await?;
        quota(c, -n - bytes.iter().sum::<i64>(), -n - (bytes.len() as i64)).await?;
    }
    Ok(())
}
pub(crate) async fn branch_state(
    pool: &Pool,
    context: &str,
) -> ResultOf<Option<ContextStateRecord>> {
    let mut tx = begin_read(pool).await?;
    let state = read_branch(&mut tx, context).await?;
    tx.commit().await?;
    Ok(state)
}
pub(crate) async fn hydrate(c: &mut Conn, ctx: &str, events: &mut [Event]) -> ResultOf<()> {
    let mut selected = Vec::new();
    let mut pages = BTreeSet::new();
    let mut bytes = 0;
    for (i, e) in events.iter().enumerate() {
        if e.topic != "context/projected_observation"
            || e.actor != "System-ContextProjection"
            || e.payload.get("projection").and_then(|v| v.as_str()) != Some(ordinary::NORMAL)
        {
            continue;
        }
        let root: Root = serde_json::from_value(
            e.payload
                .get("material_ref")
                .ok_or("missing local material")?
                .clone(),
        )?;
        if e.payload.get("context_id").and_then(|v| v.as_str()) != Some(ctx)
            || e.payload.contains_key("text")
            || root.data.pages.len() != 1
        {
            return Err("invalid branch material".into());
        }
        root.verify(ctx, &e.id)?;
        bytes += root.data.bytes;
        if bytes > 16 * 1024 * 1024 || selected.len() >= 768 {
            return Err("branch material limit".into());
        }
        pages.insert(root.data.pages[0].clone());
        selected.push((i, root));
    }
    if selected.is_empty() {
        return Ok(());
    }
    let blocks = read_pages(
        c,
        ctx,
        &Manifest {
            scope: String::new(),
            pages: pages.into_iter().collect(),
            bytes,
        },
    )
    .await?;
    for (i, root) in selected {
        let e = &mut events[i];
        e.payload.remove("material_ref");
        e.payload
            .insert("text".into(), json!(cow::resolve_text(&root, &blocks)?));
    }
    Ok(())
}
