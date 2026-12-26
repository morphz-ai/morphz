// Included once per dialect. All writes target only the native database, never
// the SQLite ledger connection (which attaches the source read-only).
use super::snapshot::{Frozen, Owner};
pub(super) async fn authenticated(
    workspace: &Workspace,
    c: &mut Conn,
    owner: &Owner,
    generation: &str,
) -> ResultOf<String> {
    let q=format!("SELECT b.bound_at||':'||COALESCE(s.mz_version_epoch,'initial')||':'||COALESCE(c.mz_version_source,'initial')||':'||$4 {} AND s.id=$1 AND b.principal_id=$2 AND c.id=$3",scope(D, workspace));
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
    workspace: &Workspace,
    c: &mut Conn,
    owner: &Owner,
    id: &str,
) -> ResultOf<Option<serde_json::Value>> {
    if id.starts_with("fork_") || id.starts_with("snap_") {
        if let Some(record) = private(workspace, c, owner, id).await? {
            return Ok(Some(record));
        }
    }
    let q = format!(
        "SELECT CASE WHEN {}<=1048576 THEN CAST(e.payload AS TEXT) END FROM events e
        WHERE e.id=$1 AND e.context_id=$2 AND e.session_id=$3 AND e.actor='System-CognitiveFork'
        AND e.type='cognitive_fork' AND e.topic='runtime/cognitive_fork' AND e.lane_id IS NULL
        AND EXISTS(SELECT 1 {} AND s.id=e.session_id AND c.id=e.context_id AND b.principal_id=$4)",
        D.bytes("e.payload"),
        scope(D, workspace)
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
    if (id.starts_with("snap_") && v["data"].get("snapshot").is_some())
        || (id.starts_with("fork_") && v["data"].get("expires_at").is_some())
    {
        return Err("fork private record expired or unavailable".into());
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
    workspace: &Workspace,
    c: &mut Conn,
    owner: &Owner,
    frozen: &Frozen,
    generation: &str,
) -> ResultOf<()> {
    if &frozen.owner != owner || frozen.binding != authenticated(workspace, c, owner, generation).await? {
        return Err("fork authorization expired".into());
    }
    Ok(())
}

pub(super) async fn snapshot(
    workspace: &Workspace,
    c: &mut Conn,
    owner: &Owner,
    id: &str,
    generation: &str,
    attached: bool,
) -> ResultOf<Frozen> {
    let f: Frozen =
        serde_json::from_value(fact(workspace, c, owner, id).await?.ok_or("snapshot unavailable")?)?;
    authorize(workspace, c, owner, &f, generation).await?;
    if id != f.info.snapshot_id
        || f.body.len() > LIMIT
        || rewind::digest(&f.body)? != f.info.manifest_digest
    {
        return Err("invalid cognitive snapshot".into());
    }
    if !attached
        && (f.info.expires_at <= Utc::now()
            || fact(workspace, c, owner, &format!("released_{id}")).await?.is_some())
    {
        return Err("snapshot expired or released".into());
    }
    Ok(f)
}

// Capture Mind head, live ordered membership and visibility in ONE statement.
// The assistant call selecting this tool is already committed but was not in
// its own request. Do not bring later events into that request's view.
pub(super) async fn capture(
    workspace: &Workspace,
    c: &mut Conn,
    owner: &Owner,
    id: &str,
    generation: &str,
    view: Option<&ContextViewManifest>,
) -> ResultOf<(Frozen, [Vec<serde_json::Value>; 4])> {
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
    let q = bounded_capture_sql(workspace,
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
        evaluation: None,
    };
    let mut b = Budget {
        generation: Some(generation.to_owned()),
        ..Default::default()
    };
    let (state, _) = mind(workspace, c, &point.cut, &mut b).await?;
    if state.frames.len() + state.relations.len() + point.live.len() > 4096 {
        return Err("snapshot member limit".into());
    }
    if state.frames.iter().map(|f| f.sources.len()).sum::<usize>() > 16384 {
        return Err("snapshot source limit".into());
    }
    let dir = snapshot::directory(&state, &point.live);
    Ok((
        Frozen {
            counts: dir.each_ref().map(Vec::len),
            owner: owner.clone(),
            binding: point.cut.binding,
            info,
            body,
            sources: b.sources,
        },
        dir,
    ))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn resolve(
    workspace: &Workspace,
    db: &Pool,
    owner: &Owner,
    id: &str,
    generation: &str,
    attached: bool,
    materialize: Option<(&CognitiveSelection, bool)>,
    cache: &snapshot::Cache,
) -> ResultOf<snapshot::Basis> {
    let mut tx = begin_read(db).await?;
    let f = snapshot(workspace, &mut tx, owner, id, generation, attached).await?;
    let point: Point = serde_json::from_str(&f.body)?;
    let cut = &point.cut;
    let historical = f.info.evaluation.as_ref();
    if let Some(boundary) = historical {
        let at = i64::try_from(boundary.input_sequence)?;
        let valid_input = match boundary.anchor() {
            historical::Anchor::Input(input) => {
                boundary.call_event_id.is_empty() && boundary.model_attempt_id.is_empty()
                    && boundary.trigger_event_id == input && boundary.trigger_sequence == boundary.input_sequence
                    && at > 0 && cut.through == at - 1 && point.live.keys().all(|n| *n < at)
            }
            historical::Anchor::Evaluation(_) => {
                if boundary.differences.iter().any(|d|d=="original_input_not_resident") {
                    at>0 && at<=cut.through && !point.live.contains_key(&at)
                        && !point.live.values().any(|id|id==&boundary.input_event_id)
                        && boundary.input_digest==rewind::digest(&("nonresident-input/v1", &boundary.input_event_id, boundary.input_sequence))?
                }else{
                    point.live.get(&at) == Some(&boundary.input_event_id)
                }
            },
        };
        if cut.client != rewind::digest(boundary)?
            || cut.through != i64::try_from(f.info.event_watermark)?
            || !valid_input
        {
            return Err("invalid historical input anchor".into());
        }
    }
    if cut.session != owner.session
        || cut.context != owner.context
        || cut.principal != owner.principal
        || cut.binding != f.binding
        || cut.input != id
        || cut.format != if historical.is_some() { 5 } else { 4 }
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
    check_sources(workspace, &mut tx, &f.sources, generation).await?;
    let key = rewind::digest(&(&f.owner, &f.info.manifest_digest, &f.sources, generation))?;
    let state = if let Some((m, budget)) = cache.get(&key) {
        b = budget;
        m
    } else {
        let (mut state, _) = mind(workspace, &mut tx, cut, &mut b).await?;
        if historical.is_some() {
            historical::visible_mind(&mut state, &point.live, None)?;
        }
        // A recorded evaluation can also contain observations from another
        // authorized Session of this same Context. Check every frozen lease
        // even when a selection omits those events or the Mind cache hits.
        if historical.is_some() && b.sources.iter().all(|(s, lease)| f.sources.get(s) == Some(lease)) {
            b.sources.clone_from(&f.sources);
        }
        if b.sources != f.sources {
            return Err("historical source authorization changed".into());
        }
        let m = Arc::new(state);
        cache.remember(&key, m.clone(), &b);
        m
    };
    let mut events = Vec::new();
    let mut pending_input = None;
    if let Some((selection, replay)) = materialize {
        if historical.is_some_and(|b| replay && b.differences.iter().any(|d|d.starts_with("original_input_"))) {
            return Err("HISTORY_ORIGINAL_INPUT_NOT_VISIBLE: use before_input to replay the full message".into());
        }
        if let Some(boundary) = historical.filter(|_| replay) {
            if let historical::Anchor::Input(input) = boundary.anchor() {
                let event = pending_event(workspace, &mut tx, cut, input, boundary.input_sequence, &mut b).await?;
                if rewind::digest(&historical::input_text(&event)?)? != boundary.input_digest {
                    return Err("historical input changed".into());
                }
                pending_input = Some(event);
            }
        }
        let included = selection.select(point.live.values().map(String::as_str))?;
        for (n, id) in &point.live {
            if !included.contains(id.as_str()) || historical.is_some_and(|b| !replay && b.input_event_id == *id) {
                continue;
            }
            let mut e = event(workspace, &mut tx, cut, id, &mut b)
                .await?
                .ok_or("missing frozen observation")?;
            if e.sequence != Some((*n).try_into()?)
                || (event_session(&e) != Some(&owner.session)
                    && !(historical.is_some() && event_session(&e).is_some_and(|s| f.sources.contains_key(s))))
                || !is_observation(&e)
                || state.retired.contains(id)
            {
                return Err("invalid frozen observation".into());
            }
            if let Some(boundary) = historical {
                historical::project_observation(&mut e, point.evidence.as_ref())?;
                if e.id == boundary.input_event_id
                    && rewind::digest(&historical::input_text(&e)?)? != boundary.input_digest
                {
                    return Err("historical input changed".into());
                }
            }
            events.push(e);
        }
    }
    if b.sources != f.sources {
        return Err("historical source authorization changed".into());
    }
    tx.commit().await?;
    Ok(snapshot::Basis {
        mind: state,
        inbox: point.live,
        events,
        pending_input,
        frozen: f,
    })
}

pub(super) async fn check_sources(
    workspace: &Workspace,
    c: &mut Conn,
    sources: &BTreeMap<String, String>,
    gen: &str,
) -> ResultOf<()> {
    for (id, lease) in sources {
        if source_lease(workspace, c, id, Some(gen)).await?.as_ref() != Some(lease) {
            return Err("fork source authorization expired".into());
        }
    }
    Ok(())
}

pub(super) async fn active(
    workspace: &Workspace,
    c: &mut Conn,
    o: &Owner,
    gen: &str,
    f: &Frozen,
    branch: Option<&str>,
) -> ResultOf<()> {
    authorize(workspace, c, o, f, gen).await?;
    check_sources(workspace, c, &f.sources, gen).await?;
    if let Some(id) = branch {
        let status:Option<String>=sqlx::query_scalar("SELECT status FROM delegations WHERE id=$1 AND parent_context_id=$2 AND parent_session_id=$3 AND initiating_principal_id=$4 AND context_scope='cognitive_sealed'")
        .bind(id).bind(&o.context).bind(&o.session).bind(&o.principal).fetch_optional(c).await?;
        if status.as_deref() != Some("running") {
            return Err("fork no longer active".into());
        }
    } else if f.info.expires_at <= Utc::now()
        || fact(workspace, c, o, &format!("released_{}", f.info.snapshot_id))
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
    let normal = start.spec.execution.profile == "normal";
    let scope = if normal {
        "cognitive_normal"
    } else {
        "cognitive_sealed"
    };
    let status = if normal { "active" } else { "archived" };
    let session = id("child_session_id")?;
    sqlx::query("INSERT INTO cognitive_contexts(id,agent_id,title,status,created_at,updated_at,seed_projection)
        SELECT $1,agent_id,'Delegation',$4,$2,$2,$5 FROM sessions WHERE id=$3")
        .bind(ctx).bind(now).bind(&o.session).bind(status).bind(scope).execute(&mut **tx).await?;
    let (columns, values) = if D.sqlite() {
        ("", "")
    } else {
        (
            ",mount_kind,attention_state,attention_revision",
            ",'delegation_projection','active',0",
        )
    };
    let target = start
        .routing
        .get("target_id")
        .or_else(|| start.routing.get("deferred_target_id"))
        .and_then(|v| v.as_str());
    sqlx::query(&format!("INSERT INTO sessions(id,agent_id,context_id,title,status,created_at,updated_at,last_activity_at,context_sharing,model_alias,reasoning_effort,permission_mode,sandbox_mode,default_target_id{columns})
        SELECT $1,agent_id,$2,'Delegation',$5,$3,$3,$3,'isolated',$6,$7,CASE WHEN $8 THEN permission_mode END,CASE WHEN $8 THEN sandbox_mode END,CASE WHEN $8 THEN COALESCE($9, default_target_id) END{values} FROM sessions WHERE id=$4"))
        .bind(session).bind(ctx).bind(now).bind(&o.session).bind(status).bind(&start.model).bind(&start.effort).bind(normal).bind(target).execute(&mut **tx).await?;
    if D.sqlite() {
        sqlx::query("INSERT INTO session_mounts(session_id,generation,context_id,mount_kind,mounted_at) VALUES($1,1,$2,'delegation_projection',$3)")
            .bind(session).bind(ctx).bind(now).execute(&mut **tx).await?;
    }
    if normal {
        sqlx::query("INSERT INTO session_principal_bindings(session_id,principal_id,bound_at) VALUES($1,$2,$3)")
        .bind(session).bind(&o.principal).bind(now).execute(&mut **tx).await?;
    }
    sqlx::query("INSERT INTO delegations(id,agent_id,parent_context_id,parent_session_id,child_context_id,child_session_id,
        initiating_principal_id,task,success_when,context_scope,status,created_at,updated_at)
        SELECT $1,agent_id,context_id,id,$2,$3,$4,$5,$6,$9,'running',$7,$7 FROM sessions WHERE id=$8")
        .bind(&start.command).bind(ctx).bind(session).bind(&o.principal).bind(start.task.trim())
        .bind(req.payload.get("success_when").and_then(|v|v.as_str())).bind(now).bind(&o.session).bind(scope).execute(&mut **tx).await?;
    append_fact(tx, req).await?;
    Ok(())
}

// The native result CAS already owns the delegation row here. Fence a
// successful return against concurrent revocation in that same transaction.
// An error/cancel notification never carries branch material.
pub(crate) async fn verify_fork_delivery(
    workspace: &Workspace,
    c: &mut Conn,
    d: &crate::memory::DelegationRecord,
    event: &Event,
) -> ResultOf<()> {
    let text = event
        .payload
        .get("text")
        .and_then(|v| v.as_str())
        .ok_or(sealed::DeliveryRevoked)?;
    verify_fork_answer(workspace, c, d, text, true).await
}

pub(super) async fn verify_fork_answer(
    workspace: &Workspace,
    c: &mut Conn,
    d: &crate::memory::DelegationRecord,
    text: &str,
    signal: bool,
) -> ResultOf<()> {
    let o = Owner {
        session: d.parent_session_id.clone(),
        context: d.parent_context_id.clone(),
        principal: d
            .initiating_principal_id
            .clone()
            .ok_or(sealed::DeliveryRevoked)?,
    };
    let start = fact(workspace, c, &o, &format!("fork_{}_start_0", d.id))
        .await?
        .ok_or(sealed::DeliveryRevoked)?;
    let s: sealed::Start = serde_json::from_value(start["start"].clone())?;
    if s.owner != o || s.command != d.id {
        return Err(sealed::DeliveryRevoked.into());
    }
    let frozen: Frozen = serde_json::from_value(
        fact(workspace, c, &o, &s.spec.initial_context.snapshot_id)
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
    authorize(workspace, c, &o, &frozen, &gen)
        .await
        .map_err(|_| sealed::DeliveryRevoked)?;
    check_sources(workspace, c, &frozen.sources, &gen)
        .await
        .map_err(|_| sealed::DeliveryRevoked)?;
    let done = fact(workspace, c, &o, &format!("fork_{}_result_0", d.id))
        .await?
        .ok_or(sealed::DeliveryRevoked)?;
    let delivered = serde_json::from_str::<serde_json::Value>(text)?;
    let valid = if frozen.info.evaluation.is_some() {
        (s.private_result() || s.task == historical::ORIGINAL)
            && signal == (s.routing.get("mode").is_some_and(|mode|mode == "attached"))
            && done["status"] == "completed"
            && done["version_digest"] == frozen.info.manifest_digest
            && done["result"].is_string()
            && (if s.routing.get("mode").is_some_and(|mode|mode == "attached") {
                delivered == historical::notice(&d.id)
            } else { delivered == done })
    } else {
        signal && delivered == done
    };
    if !valid
        || done["delegation_id"] != d.id
        || done["projection_digest"] != start["projection"]
    {
        return Err(sealed::DeliveryRevoked.into());
    }
    Ok(())
}

pub(super) async fn fork_status(
    c: &mut Conn,
    o: &Owner,
    id: &str,
) -> ResultOf<(String, Option<String>)> {
    Ok(sqlx::query_as("SELECT status,result_event_id FROM delegations WHERE id=$1 AND parent_context_id=$2 AND parent_session_id=$3 AND initiating_principal_id=$4 AND context_scope IN ('cognitive_sealed','cognitive_normal')")
        .bind(id).bind(&o.context).bind(&o.session).bind(&o.principal).fetch_one(c).await?)
}
