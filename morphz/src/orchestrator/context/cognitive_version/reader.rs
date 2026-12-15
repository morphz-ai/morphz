async fn base(conn: &mut Conn, cut: &Cut) -> ResultOf<Option<MindSnapshotRecord>> {
    let sql = format!(
        "SELECT id,revision,CASE WHEN {}<={MAX_BASE_BYTES} THEN CAST(state_json AS TEXT) END,
                    state_hash,head_event_id,created_at FROM mind_snapshots
                    WHERE context_id=$1 AND revision<=$2 ORDER BY revision DESC LIMIT 1",
        D.bytes("state_json")
    );
    let Some(row) = sqlx::query(&sql)
        .bind(&cut.context)
        .bind(i64::try_from(cut.revision)?)
        .fetch_optional(conn)
        .await?
    else {
        return Ok(None);
    };
    Ok(Some(MindSnapshotRecord {
        context_id: cut.context.clone(),
        id: row.try_get(0)?,
        revision: row.try_get::<i64, _>(1)?.try_into()?,
        state: serde_json::from_str(
            &row.try_get::<Option<String>, _>(2)?
                .ok_or("snapshot byte budget exhausted")?,
        )?,
        state_hash: row.try_get(3)?,
        head_event_id: row.try_get(4)?,
        created_at: row.try_get::<String, _>(5)?.parse()?,
    }))
}

async fn event(conn: &mut Conn, c: &Cut, id: &str, b: &mut Budget) -> ResultOf<Option<Event>> {
    b.count += 1;
    if b.count > MAX_READS || id.len() > MAX_KEY {
        return Err("event lookup budget".into());
    }
    let visible = if D.sqlite() {
        "$3=''"
    } else {
        "e.append_xid<>'0'::xid8 AND pg_visible_in_snapshot(e.append_xid,CAST(CAST($3 AS text) AS pg_snapshot))"
    };
    let auth = scope(D);
    let q=format!("SELECT e.{},e.actor,e.type,e.topic,e.timestamp,
       CASE WHEN {}<={MAX_EVENT_BYTES} THEN CAST(e.payload AS TEXT) END,e.session_id
       FROM events e WHERE e.id=$1 AND e.context_id=$2 AND e.lane_id IS NULL AND {visible}
       AND EXISTS (SELECT 1 {auth} AND s.id=e.session_id AND c.id=e.context_id AND b.principal_id=$4)",D.seq(),D.bytes("e.payload"));
    let Some(row) = sqlx::query(&q)
        .bind(id)
        .bind(&c.context)
        .bind(&c.visibility)
        .bind(&c.principal)
        .fetch_optional(&mut *conn)
        .await?
    else {
        return Ok(None);
    };
    let session: String = row.try_get(6)?;
    if session != c.session && !b.sources.contains_key(&session) {
        if b.sources.len() >= MAX_LIVE {
            return Err("version source scope budget".into());
        }
        let lease = current_lease(conn, &session)
            .await?
            .ok_or("historical source no longer authorized")?;
        b.sources.insert(session.clone(), lease);
    }
    let payload = row
        .try_get::<Option<String>, _>(5)?
        .ok_or("event byte budget")?;
    b.bytes += payload.len();
    if b.bytes > MAX_HISTORY_BYTES {
        return Err("history bytes".into());
    }
    let e = Event {
        id: id.to_owned(),
        sequence: Some(row.try_get::<i64, _>(0)?.try_into()?),
        actor: row.try_get(1)?,
        event_type: row.try_get(2)?,
        topic: row.try_get(3)?,
        timestamp: row.try_get::<String, _>(4)?.parse()?,
        payload: serde_json::from_str(&payload)?,
    };
    if event_session(&e) != Some(&session)
        || event_principal(&e).is_some_and(|a| a != c.principal)
        || e.payload.get("context_id").and_then(|v| v.as_str()) != Some(&c.context)
        || context_wide_observation_allowed(&e)
        || e.event_type == TYPE_CONTEXT_SEED
    {
        return Err("invalid event provenance".into());
    }
    Ok(Some(e))
}

async fn mind(conn: &mut Conn, c: &Cut, b: &mut Budget) -> ResultOf<(MindState, u64)> {
    let snapshot = base(conn, c).await?;
    if snapshot.as_ref().map(|s| &s.id) != c.base_id.as_ref() {
        return Err("Mind base changed".into());
    }
    let (mut state, mut head) = if let Some(s) = snapshot {
        let e = event(conn, c, &s.head_event_id, b)
            .await?
            .ok_or("missing Mind origin")?;
        validate_snapshot_head_event(&s, &e)?;
        let state: MindState = serde_json::from_value(s.state)?;
        if state.version != s.revision || mind_state_hash(&state)? != s.state_hash {
            return Err("invalid base".into());
        }
        (state, Some(e.id))
    } else {
        (MindState::default(), None)
    };
    let count = c.revision.checked_sub(state.version).ok_or("future Mind")?;
    if count >= 64 {
        return Err("Mind replay bound".into());
    }
    let mut origins = HashMap::new();
    let mut visited = HashSet::new();
    while state.version < c.revision {
        // Indexed mode reads IDs from the original events, then enforces
        // visibility and the body budget in the same authorized point read.
        let end = c.revision.min(state.version.saturating_add(16));
        let page = sqlx::query_as::<_, (i64, i64, String)>(&schema::independent_page(D))
            .bind(&c.context)
            .bind(i64::try_from(state.version)?)
            .bind(i64::try_from(end)?)
            .fetch_all(&mut *conn)
            .await?;
        if page.len() as u64 != end - state.version {
            return Err("ambiguous or missing Mind revision".into());
        }
        for (rev, n, id) in page {
            let e = event(conn, c, &id, b).await?.ok_or("missing Mind event")?;
            let hash = e
                .payload
                .get("after_hash")
                .and_then(|v| v.as_str())
                .ok_or("missing Mind hash")?;
            if rev != i64::try_from(state.version)? + 1
                || e.topic != MIND_TOPIC
                || e.actor != "Agent-Context"
                || e.event_type != TYPE_CONTEXT_TRANSACTION
                || e.sequence != Some(n.try_into()?)
                || e.payload.get("before_version").and_then(|v| v.as_u64()) != Some(state.version)
                || e.payload.get("after_version").and_then(|v| v.as_u64()) != Some(rev as u64)
                || e.payload
                    .get("before_hash")
                    .and_then(|v| v.as_str())
                    .is_none()
            {
                return Err("broken Mind record".into());
            }
            let tx = parse_transaction(
                e.payload
                    .get("transaction")
                    .and_then(|v| v.as_str())
                    .ok_or("missing tx")?,
            )?;
            for key in transaction_reference_candidates(&tx)? {
                if visited.insert(key.clone()) {
                    if let Some(src) = event(conn, c, &key, b).await? {
                        if !is_observation(&src) || src.sequence >= e.sequence {
                            return Err("invalid origin".into());
                        }
                        origins.extend(observation_origins(&[src]));
                    }
                }
            }
            state = replay_context_transaction_event(&state, &e, &origins)?;
            if state.version != rev as u64 || mind_state_hash(&state)? != hash {
                return Err("commit mismatch".into());
            }
            head = Some(id);
        }
    }
    if head != c.head
        || match &c.hash {
            Some(h) => mind_state_hash(&state)? != *h,
            None => c.revision != 0,
        }
    {
        return Err("wrong Mind cut".into());
    }
    Ok((state, count))
}
