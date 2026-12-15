// Included once per dialect. All writes target only the native database, never
// the SQLite ledger connection (which attaches the source read-only).
use super::snapshot::{Frozen, Owner};
async fn authenticated(c: &mut Conn, owner: &Owner, generation: &str) -> ResultOf<String> {
    let q=format!("SELECT b.bound_at||':'||COALESCE(s.mz_version_epoch,'initial')||':'||COALESCE(c.mz_version_source,'initial')||':'||$4 {} AND s.id=$1 AND b.principal_id=$2 AND c.id=$3",scope(D));
    Ok(sqlx::query_scalar(&q)
        .bind(&owner.session)
        .bind(&owner.principal)
        .bind(&owner.context)
        .bind(generation)
        .fetch_optional(c)
        .await?
        .ok_or("snapshot scope unavailable")?)
}

pub(super) async fn fact(
    c: &mut Conn,
    owner: &Owner,
    id: &str,
) -> ResultOf<Option<serde_json::Value>> {
    let q = format!(
        "SELECT CASE WHEN {}<=1048576 THEN CAST(e.payload AS TEXT) END FROM events e
        WHERE e.id=$1 AND e.context_id=$2 AND e.session_id=$3 AND e.actor='System-CognitiveFork'
        AND e.type='cognitive_fork' AND e.topic='runtime/cognitive_fork' AND e.lane_id IS NULL
        AND EXISTS(SELECT 1 {} AND s.id=e.session_id AND c.id=e.context_id AND b.principal_id=$4)",
        D.bytes("e.payload"),
        scope(D)
    );
    let Some(row) = sqlx::query_scalar::<_, Option<String>>(&q)
        .bind(id)
        .bind(&owner.context)
        .bind(&owner.session)
        .bind(&owner.principal)
        .fetch_optional(c)
        .await?
    else {
        return Ok(None);
    };
    let v: serde_json::Value = serde_json::from_str(&row.ok_or("oversized fork journal")?)?;
    if v["principal_id"].as_str() != Some(&owner.principal) {
        return Err("wrong fork owner".into());
    }
    Ok(Some(v.get("data").ok_or("missing fork record")?.clone()))
}

pub(super) async fn enter(db: &Pool, owner: &Owner) -> ResultOf<LifeTx> {
    let mut tx = if D.sqlite() {
        db.begin_with("BEGIN IMMEDIATE").await?
    } else {
        db.begin().await?
    };
    if !D.sqlite() {
        // Serialize capture/release and admission with each other only. A
        // sessions FOR UPDATE lock conflicts with FK KEY SHARE from ongoing
        // native delivery, which then has to update last_activity_at.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema()::text||$1::text,391739))")
            .bind(&owner.session).execute(&mut *tx).await?;
    }
    Ok(tx)
}

pub(super) async fn authorize(
    c: &mut Conn,
    owner: &Owner,
    frozen: &Frozen,
    generation: &str,
) -> ResultOf<()> {
    if &frozen.owner != owner || frozen.binding != authenticated(c, owner, generation).await? {
        return Err("fork authorization expired".into());
    }
    Ok(())
}

pub(super) async fn snapshot(
    c: &mut Conn,
    owner: &Owner,
    id: &str,
    generation: &str,
    attached: bool,
) -> ResultOf<Frozen> {
    let f: Frozen =
        serde_json::from_value(fact(c, owner, id).await?.ok_or("snapshot unavailable")?)?;
    authorize(c, owner, &f, generation).await?;
    if id != f.info.snapshot_id
        || f.body.len() > LIMIT
        || rewind::digest(&f.body)? != f.info.manifest_digest
    {
        return Err("invalid cognitive snapshot".into());
    }
    if !attached
        && (f.info.expires_at <= Utc::now()
            || fact(c, owner, &format!("released_{id}")).await?.is_some())
    {
        return Err("snapshot expired or released".into());
    }
    Ok(f)
}

// Capture Mind head, live ordered membership and visibility in ONE statement.
// The assistant call selecting this tool is already committed but was not in
// its own request. Do not bring later events into that request's view.
pub(super) async fn capture(
    c: &mut Conn,
    owner: &Owner,
    id: &str,
    generation: &str,
    view: Option<&ContextViewManifest>,
) -> ResultOf<Frozen> {
    if let Some(v) = view {
        v.validate_for_context(&owner.context)?;
    }
    let mut filter = String::new();
    let mut visible = String::new();
    let frontier = if let Some(v) = view {
        let upper = i64::try_from(v.event_sequence_upper_bound)?;
        filter = format!(" AND p.event_sequence<={upper}");
        if !D.sqlite() {
            let token = v
                .event_visibility_snapshot
                .as_deref()
                .ok_or("missing PostgreSQL view")?;
            if token.is_empty()
                || token.len() > MAX_ANCHOR_BYTES
                || !token
                    .bytes()
                    .all(|ch| ch.is_ascii_digit() || matches!(ch, b':' | b','))
            {
                return Err("invalid view".into());
            }
            visible.push_str(&format!(" AND EXISTS(SELECT 1 FROM events ve WHERE ve.id=p.event_id AND ve.append_xid<>'0'::xid8 AND pg_visible_in_snapshot(ve.append_xid,'{token}'::pg_snapshot))"));
        }
        upper.to_string()
    } else {
        format!(
            "COALESCE((SELECT {} FROM events WHERE context_id=c.id ORDER BY {} DESC LIMIT 1),0)",
            D.seq(),
            D.seq()
        )
    };
    let q = bounded_capture_sql(
        generation,
        &format!("'watermark',{frontier},"),
        &filter,
        &visible,
    );
    let packed = sqlx::query_scalar::<_, Option<String>>(&q)
        .bind(&owner.session)
        .bind(&owner.principal)
        .fetch_optional(&mut *c)
        .await?
        .flatten()
        .ok_or("snapshot unavailable or oversized")?;
    let mut raw: serde_json::Value = serde_json::from_str(&packed)?;
    let watermark = raw
        .as_object_mut()
        .and_then(|o| o.remove("watermark"))
        .and_then(|v| v.as_u64())
        .ok_or("missing snapshot watermark")?;
    let r = Request {
        session: &owner.session,
        principal: &owner.principal,
        client: "snapshot",
        event: id,
        generation: LIFE,
    };
    let body = encode_point(&raw.to_string(), &r)?;
    let point: Point = serde_json::from_str(&body)?;
    if point.cut.context != owner.context
        || view.is_some_and(|v| v.mind_version != point.cut.revision)
    {
        return Err("VIEW_CHANGED".into());
    }
    let info = snapshot::CognitiveSnapshotRef {
        snapshot_id: id.into(),
        mind_version: point.cut.revision,
        event_watermark: watermark,
        manifest_digest: rewind::digest(&body)?,
        expires_at: Utc::now() + chrono::Duration::hours(24),
    };
    let mut b = Budget {
        generation: Some(generation.to_owned()),
        ..Default::default()
    };
    mind(c, &point.cut, &mut b).await?;
    Ok(Frozen {
        owner: owner.clone(),
        binding: point.cut.binding,
        info,
        body,
        sources: b.sources,
    })
}

pub(super) async fn resolve(
    db: &Pool,
    owner: &Owner,
    id: &str,
    generation: &str,
    attached: bool,
    materialize: Option<&CognitiveSelection>,
) -> ResultOf<Verified> {
    let mut tx = begin_read(db).await?;
    let f = snapshot(&mut tx, owner, id, generation, attached).await?;
    let point: Point = serde_json::from_str(&f.body)?;
    let cut = &point.cut;
    if cut.session != owner.session
        || cut.context != owner.context
        || cut.principal != owner.principal
        || cut.binding != f.binding
        || cut.input != id
        || cut.format != 4
        || cut.revision != f.info.mind_version
        || point.live.len() > MAX_LIVE
        || cut.members != point.live.len() as i64
    {
        return Err("corrupt snapshot".into());
    }
    let mut b = Budget {
        generation: Some(generation.to_owned()),
        ..Default::default()
    };
    let (state, _) = mind(&mut tx, cut, &mut b).await?;
    let mut events = Vec::new();
    if let Some(selection) = materialize {
        let included = selection.select(point.live.values().map(String::as_str))?;
        for (n, id) in &point.live {
            if !included.contains(id.as_str()) {
                continue;
            }
            let e = event(&mut tx, cut, id, &mut b)
                .await?
                .ok_or("missing frozen observation")?;
            if e.sequence != Some((*n).try_into()?)
                || event_session(&e) != Some(&owner.session)
                || !is_observation(&e)
                || state.retired.contains(id)
            {
                return Err("invalid frozen observation".into());
            }
            events.push(e);
        }
    }
    if b.sources != f.sources {
        return Err("historical source authorization changed".into());
    }
    tx.commit().await?;
    let auth = (
        cut.context.clone(),
        cut.agent.clone(),
        cut.binding.clone(),
        cut.sharing.clone(),
        String::new(),
    );
    Ok(Verified {
        checksum: f.info.manifest_digest.clone(),
        authority: auth,
        sources: b.sources,
        version: CognitiveVersion {
            context_id: owner.context.clone(),
            session_id: owner.session.clone(),
            input_event_id: id.into(),
            mind_hash: mind_state_hash(&state)?,
            mind: state,
            inbox: point.live,
        },
        events,
        frozen: Some(f),
    })
}

pub(super) async fn check_sources(
    c: &mut Conn,
    sources: &BTreeMap<String, String>,
    gen: &str,
) -> ResultOf<()> {
    for (id, lease) in sources {
        if source_lease(c, id, Some(gen)).await?.as_ref() != Some(lease) {
            return Err("fork source authorization expired".into());
        }
    }
    Ok(())
}

pub(super) async fn active(
    c: &mut Conn,
    o: &Owner,
    gen: &str,
    f: &Frozen,
    branch: Option<&str>,
) -> ResultOf<()> {
    authorize(c, o, f, gen).await?;
    check_sources(c, &f.sources, gen).await?;
    if let Some(id) = branch {
        let status:Option<String>=sqlx::query_scalar("SELECT status FROM delegations WHERE id=$1 AND parent_context_id=$2 AND parent_session_id=$3 AND initiating_principal_id=$4 AND context_scope='cognitive_sealed'")
        .bind(id).bind(&o.context).bind(&o.session).bind(&o.principal).fetch_optional(c).await?;
        if status.as_deref() != Some("running") {
            return Err("fork no longer active".into());
        }
    } else if f.info.expires_at <= Utc::now()
        || fact(c, o, &format!("released_{}", f.info.snapshot_id))
            .await?
            .is_some()
    {
        return Err("snapshot expired or released".into());
    }
    Ok(())
}

// Non-addressable, archived identities satisfy the native delegation FKs.
// No mount binding to a principal, no normal Activation and no shared tools.
pub(super) async fn install_branch(
    tx: &mut LifeTx,
    start: &sealed::Start,
    req: &Event,
    now: &str,
) -> ResultOf<()> {
    let o = &start.owner;
    let id = |name: &str| {
        req.payload
            .get(name)
            .and_then(|v| v.as_str())
            .ok_or("invalid fork route")
    };
    let ctx = id("child_context_id")?;
    let session = id("child_session_id")?;
    sqlx::query("INSERT INTO cognitive_contexts(id,agent_id,title,status,created_at,updated_at,seed_projection)
        SELECT $1,agent_id,'Sealed','archived',$2,$2,'cognitive_sealed' FROM sessions WHERE id=$3")
        .bind(ctx).bind(now).bind(&o.session).execute(&mut **tx).await?;
    let (columns, values) = if D.sqlite() {
        ("", "")
    } else {
        (
            ",mount_kind,attention_state,attention_revision",
            ",'delegation_projection','active',0",
        )
    };
    sqlx::query(&format!("INSERT INTO sessions(id,agent_id,context_id,title,status,created_at,updated_at,last_activity_at,context_sharing{columns})
        SELECT $1,agent_id,$2,'Sealed','archived',$3,$3,$3,'isolated'{values} FROM sessions WHERE id=$4"))
        .bind(session).bind(ctx).bind(now).bind(&o.session).execute(&mut **tx).await?;
    if D.sqlite() {
        sqlx::query("INSERT INTO session_mounts(session_id,generation,context_id,mount_kind,mounted_at) VALUES($1,1,$2,'delegation_projection',$3)")
            .bind(session).bind(ctx).bind(now).execute(&mut **tx).await?;
    }
    sqlx::query("INSERT INTO delegations(id,agent_id,parent_context_id,parent_session_id,child_context_id,child_session_id,
        initiating_principal_id,task,success_when,context_scope,status,created_at,updated_at)
        SELECT $1,agent_id,context_id,id,$2,$3,$4,$5,$6,'cognitive_sealed','running',$7,$7 FROM sessions WHERE id=$8")
        .bind(&start.command).bind(ctx).bind(session).bind(&o.principal).bind(&start.task)
        .bind(req.payload.get("success_when").and_then(|v|v.as_str())).bind(now).bind(&o.session).execute(&mut **tx).await?;
    append_fact(tx, req).await?;
    Ok(())
}

// The native result CAS already owns the delegation row here. Fence a
// successful return against concurrent revocation in that same transaction.
// An error/cancel notification never carries branch material.
pub(crate) async fn verify_fork_delivery(
    c: &mut Conn,
    d: &crate::memory::DelegationRecord,
    event: &Event,
) -> ResultOf<()> {
    let o = Owner {
        session: d.parent_session_id.clone(),
        context: d.parent_context_id.clone(),
        principal: d
            .initiating_principal_id
            .clone()
            .ok_or(sealed::DeliveryRevoked)?,
    };
    let start = fact(c, &o, &format!("fork_{}_start_0", d.id))
        .await?
        .ok_or(sealed::DeliveryRevoked)?;
    let s: sealed::Start = serde_json::from_value(start["start"].clone())?;
    if s.owner != o || s.command != d.id {
        return Err(sealed::DeliveryRevoked.into());
    }
    let frozen: Frozen = serde_json::from_value(
        fact(c, &o, &s.spec.initial_context.snapshot_id)
            .await?
            .ok_or(sealed::DeliveryRevoked)?,
    )?;
    let gen = storage::generation(
        frozen
            .binding
            .rsplit(':')
            .next()
            .ok_or(sealed::DeliveryRevoked)?
            .to_owned(),
    )?;
    if !D.sqlite() {
        // Native activity updates lock sessions and then their context via
        // morphz_context_session_refresh. Don't wait while holding the result
        // CAS or a parent-thread lock. NOWAIT aborts this transaction only.
        let sessions = std::iter::once(&o.session)
            .chain(frozen.sources.keys())
            .collect::<BTreeSet<_>>();
        for session in sessions {
            sqlx::query("SELECT id FROM sessions WHERE id=$1 FOR SHARE NOWAIT")
                .bind(session)
                .fetch_one(&mut *c)
                .await?;
        }
        sqlx::query("SELECT id FROM cognitive_contexts WHERE id=$1 FOR SHARE NOWAIT")
            .bind(&o.context)
            .fetch_one(&mut *c)
            .await?;
    }
    authorize(c, &o, &frozen, &gen)
        .await
        .map_err(|_| sealed::DeliveryRevoked)?;
    check_sources(c, &frozen.sources, &gen)
        .await
        .map_err(|_| sealed::DeliveryRevoked)?;
    let done = fact(c, &o, &format!("fork_{}_result_0", d.id))
        .await?
        .ok_or(sealed::DeliveryRevoked)?;
    let text = event
        .payload
        .get("text")
        .and_then(|v| v.as_str())
        .ok_or(sealed::DeliveryRevoked)?;
    if done != serde_json::from_str::<serde_json::Value>(text)?
        || done["delegation_id"] != d.id
        || done["projection_digest"] != start["projection"]
    {
        return Err(sealed::DeliveryRevoked.into());
    }
    Ok(())
}
