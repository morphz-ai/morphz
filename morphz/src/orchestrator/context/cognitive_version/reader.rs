async fn base(conn: &mut Conn, cut: &Cut) -> ResultOf<Option<(MindSnapshotRecord, String)>> {
    let sql = format!(
        "SELECT id,revision,CASE WHEN {}<={MAX_SNAPSHOT_READ_BYTES} THEN CAST(state_json AS TEXT) END,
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
    let raw = row.try_get::<Option<String>, _>(2)?.ok_or("snapshot byte budget exhausted")?;
    Ok(Some((MindSnapshotRecord {
        context_id: cut.context.clone(),
        id: row.try_get(0)?,
        revision: row.try_get::<i64, _>(1)?.try_into()?,
        // validate_snapshot_head_event uses only the header. Decode the
        // payload directly into MindState, not a second large JSON tree.
        state: serde_json::Value::Null,
        state_hash: row.try_get(3)?,
        head_event_id: row.try_get(4)?,
        created_at: row.try_get::<String, _>(5)?.parse()?,
    }, raw)))
}

async fn event(workspace: &Workspace, conn: &mut Conn, c: &Cut, id: &str, b: &mut Budget) -> ResultOf<Option<Event>> {
    read_event(workspace, conn, c, id, b, false).await
}

async fn read_event(
    workspace: &Workspace,
    conn: &mut Conn,
    c: &Cut,
    id: &str,
    b: &mut Budget,
    origin: bool,
) -> ResultOf<Option<Event>> {
    b.count += 1;
    if b.count > MAX_READS || id.len() > MAX_KEY {
        return Err("event lookup budget".into());
    }
    let visible = if D.sqlite() {
        "$3=''"
    } else {
        "e.append_xid<>'0'::xid8 AND pg_visible_in_snapshot(e.append_xid,CAST(CAST($3 AS text) AS pg_snapshot))"
    };
    let auth = scope(D, workspace);
    let payload = schema::event_payload(D, origin);
    let q=format!("SELECT e.{},e.actor,e.type,e.topic,e.timestamp,{payload},e.session_id
       FROM events e WHERE e.id=$1 AND e.context_id=$2 AND e.lane_id IS NULL AND {visible}
       AND EXISTS (SELECT 1 {auth} AND s.id=e.session_id AND c.id=e.context_id AND b.principal_id=$4)",D.seq());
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
        let lease = source_lease(workspace, conn, &session, b.generation.as_deref())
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
        || e.payload.get("context_id").and_then(|v| v.as_str()) != Some(&c.context)
        || context_wide_observation_allowed(&e)
        || e.event_type == TYPE_CONTEXT_SEED
    {
        return Err("invalid event provenance".into());
    }
    if let Some(author) = event_principal(&e).filter(|a| *a != c.principal) {
        if !workspace.legacy_author(&c.principal, author)
            || sqlx::query("SELECT 1 FROM session_principal_bindings WHERE session_id=$1 AND principal_id=$2 AND unbound_at IS NULL")
                .bind(&session).bind(author).fetch_optional(&mut *conn).await?.is_none()
        {
            return Err("invalid event provenance".into());
        }
    }
    Ok(Some(e))
}

// Version zero of a rewind has a Context-scoped seed, not a Session
// message. Never relax event() for other events or other kinds of seeds.
fn rewind_anchor_sql(workspace: &Workspace) -> String {
    let visible = if D.sqlite() {
        "$3=''"
    } else {
        "e.append_xid<>'0'::xid8 AND pg_visible_in_snapshot(e.append_xid,CAST(CAST($3 AS text) AS pg_snapshot))"
    };
    let projection = if D.sqlite() {
        "json_extract(e.payload,'$.projection')"
    } else {
        "e.payload->>'projection'"
    };
    let hash = if D.sqlite() {
        "json_extract(e.payload,'$.projected_hash')"
    } else {
        "e.payload->>'projected_hash'"
    };
    format!("SELECT 1 FROM events e WHERE e.id=$1 AND e.context_id=$2 AND e.session_id IS NULL
        AND e.lane_id IS NULL AND {visible} AND e.actor='System-ContextSeed' AND e.type='context_seed'
        AND e.topic='runtime/context_seeded' AND {projection}='cognitive_rewind_v1' AND {hash}=$4
        AND EXISTS (SELECT 1 {} AND c.id=e.context_id AND s.id=$5 AND b.principal_id=$6
        AND c.seed_projection='cognitive_rewind_v1' AND e.id='rewind_seed_'||substr(c.id,12))",scope(D, workspace))
}

async fn rewind_anchor(workspace: &Workspace, conn: &mut Conn, c: &Cut, s: &MindSnapshotRecord) -> ResultOf<()> {
    sqlx::query(&rewind_anchor_sql(workspace))
        .bind(&s.head_event_id)
        .bind(&c.context)
        .bind(&c.visibility)
        .bind(&s.state_hash)
        .bind(&c.session)
        .bind(&c.principal)
        .fetch_optional(conn)
        .await?
        .ok_or("invalid rewind anchor")?;
    Ok(())
}

async fn mind(workspace: &Workspace, conn: &mut Conn, c: &Cut, b: &mut Budget) -> ResultOf<(MindState, u64)> {
    let snapshot = base(conn, c).await?;
    if snapshot.as_ref().map(|(s,_)| &s.id) != c.base_id.as_ref() {
        return Err("Mind base changed".into());
    }
    let (mut state, mut proof, mut head) = if let Some((s, raw)) = snapshot {
        if s.revision == 0 {
            rewind_anchor(workspace, conn, c, &s).await?;
        } else {
            let e = event(workspace, conn, c, &s.head_event_id, b)
                .await?
                .ok_or("missing Mind origin")?;
            validate_snapshot_head_event(&s, &e)?;
        }
        let (state, proof) = tokio::task::spawn_blocking(move || -> ResultOf<_> {
            let state: MindState = serde_json::from_str(&raw)?;
            let proof = crate::context_store::context_state_commitment(&state)?;
            if state.version != s.revision || proof.state_hash() != s.state_hash {
                return Err("invalid base".into());
            }
            Ok((state, proof))
        }).await??;
        (state, proof, Some(s.head_event_id))
    } else {
        let state = MindState::default();
        let proof = crate::context_store::context_state_commitment(&state)?;
        (state, proof, None)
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
            let e = event(workspace, conn, c, &id, b).await?.ok_or("missing Mind event")?;
            e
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
                    if let Some(src) = read_event(workspace, conn, c, &key, b, true).await? {
                        if !is_observation(&src) || src.sequence >= e.sequence {
                            return Err("invalid origin".into());
                        }
                        origins.extend(observation_origins(&[src]));
                    }
                }
            }
            (state, proof, origins) = tokio::task::spawn_blocking(move || -> ResultOf<_> {
                let (next, advanced) = replay_and_focus::replay_with_proof(
                    &state, &e, &origins, Some(&proof),
                )?;
                Ok((next, advanced.ok_or("missing Mind commitment")?, origins))
            }).await??;
            if state.version != rev as u64 {
                return Err("commit mismatch".into());
            }
            head = Some(id);
        }
    }
    if head != c.head
        || match &c.hash {
            Some(h) => proof.state_hash() != h,
            None => c.revision != 0,
        }
    {
        return Err("wrong Mind cut".into());
    }
    Ok((state, count))
}

// Exercise the exact production point query against a deep event history.
// Keep the fixture in one rollback-only transaction in the private test DB.
#[cfg(test)]
pub(super) async fn check_rewind_plan(
    workspace: &Workspace,
    db: &Pool,
    ctx: &str,
    session: &str,
    principal: &str,
    hash: &str,
) -> ResultOf<()> {
    let mut tx = db.begin().await?;
    let filler = if D.sqlite() {
        "WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<16384)
         INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,payload)
         SELECT 'noise_'||i,'2026-01-01T00:00:00Z','Test','agent_call','runtime/noise',$1,$2,'{}' FROM n"
    } else {
        "INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,payload)
         SELECT 'noise_'||i,'2026-01-01T00:00:00Z','Test','agent_call','runtime/noise',$1,$2,'{}'::jsonb FROM generate_series(1,16384) AS n(i)"
    };
    sqlx::query(filler)
        .bind(ctx)
        .bind(session)
        .execute(&mut *tx)
        .await?;
    let explain = if D.sqlite() {
        "EXPLAIN QUERY PLAN"
    } else {
        "EXPLAIN (ANALYZE, COSTS OFF)"
    };
    let visibility: String = if D.sqlite() {
        String::new()
    } else {
        sqlx::query_scalar("SELECT pg_current_snapshot()::text")
            .fetch_one(&mut *tx)
            .await?
    };
    let seed = format!("rewind_seed_{}", ctx.strip_prefix("rewind_ctx_").unwrap());
    let plan = sqlx::query(&format!("{explain} {}", rewind_anchor_sql(workspace)))
        .bind(&seed)
        .bind(ctx)
        .bind(visibility)
        .bind(hash)
        .bind(session)
        .bind(principal)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|r| r.get::<String, _>(if D.sqlite() { 3 } else { 0 }))
        .collect::<Vec<_>>()
        .join("\n");
    if D.sqlite() {
        assert!(
            plan.contains("SEARCH e USING") && !plan.contains("SCAN e "),
            "{plan}"
        );
    } else {
        assert!(
            plan.contains("Index Scan")
                && plan.contains("Index Cond: (id = 'rewind_seed_")
                && !plan.contains("Seq Scan on events"),
            "{plan}"
        );
    }
    let ncol = D.seq();
    let attempt_plan = sqlx::query(&format!("{explain} {}", request_shape_sql()))
        .bind(session)
        .bind("missing_input")
        .bind("missing_attempt")
        .bind(i64::MAX)
        .bind(ctx)
        .bind("missing_activation")
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|r| r.get::<String, _>(if D.sqlite() { 3 } else { 0 }))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(!attempt_plan.contains("Seq Scan on events") && !attempt_plan.contains("SCAN events")
        && !attempt_plan.contains("USE TEMP B-TREE")
        && (attempt_plan.contains("events_session_root_attempt")
            || (!D.sqlite() && attempt_plan.contains("events_activation_topic_sequence"))),
        "{attempt_plan}");
    let anchor_plan = sqlx::query(&format!("{explain} {}", admission_sql()))
        .bind("noise_8192")
        .bind(session)
        .bind(ctx)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|r| r.get::<String, _>(if D.sqlite() { 3 } else { 0 }))
        .collect::<Vec<_>>()
        .join("\n");
    if D.sqlite() {
        assert!(anchor_plan.contains("SEARCH events USING") && anchor_plan.contains("id=?"), "{anchor_plan}");
    } else {
        assert!(anchor_plan.contains("Index Cond: (id =") && !anchor_plan.contains("Seq Scan on events"), "{anchor_plan}");
    }
    // Most of the physical history belongs to an unrelated Session. The
    // capture must seek into the appropriate projection and bound related IDs.
    sqlx::query(&format!("INSERT INTO session_projections(event_id,context_id,session_id,event_sequence)
        SELECT id,context_id,'other-session',{} FROM events WHERE context_id=$1 AND id LIKE 'noise_%'",ncol))
        .bind(ctx).execute(&mut *tx).await?;
    if !D.sqlite() {
        // Exercise a hot topic across many other Sessions. A rare topic
        // otherwise masks the cost of filtering a global topic index.
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,payload)
            SELECT 'other_call_'||i,'2026-01-01T00:00:00Z','Agent-Morphz','agent_call',
            'chat/assistant_call',$1,'other_'||(i%64),'{}'::jsonb
            FROM generate_series(1,65536) AS n(i)")
            .bind(ctx).execute(&mut *tx).await?;
        sqlx::query("ANALYZE session_projections")
            .execute(&mut *tx)
            .await?;
        sqlx::query("ANALYZE events").execute(&mut *tx).await?;
    }
    let frontier=format!("'watermark',COALESCE((SELECT {ncol} FROM events WHERE context_id=c.id ORDER BY {ncol} DESC LIMIT 1),0),");
    let page_plan=sqlx::query(&format!("{explain} {}",evaluation_page_sql()))
        .bind(session).bind(i64::MAX).bind(3i64).bind(ctx).bind(principal)
        .fetch_all(&mut *tx).await?.into_iter()
        .map(|r|r.get::<String,_>(if D.sqlite(){3}else{0})).collect::<Vec<_>>().join("\n");
    assert!(
        page_plan.contains("events_session_topic")
            && !page_plan.contains("Seq Scan on events")
            && !page_plan.contains("SCAN events")
            && (D.sqlite() || page_plan.lines().any(|line| line.contains("Index Cond:")
                && line.contains("session_id") && line.contains("topic") && line.contains("sequence <"))),
        "{page_plan}"
    );
    let query = bounded_capture_sql(workspace, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", &frontier, "", "");
    let plan = sqlx::query(&format!("{explain} {query}"))
        .bind(session)
        .bind(principal)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|row| row.get::<String, _>(if D.sqlite() { 3 } else { 0 }))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("session_projections_context_session_sequence")
            && !plan.contains("Seq Scan on events ")
            && !plan.contains("SCAN events")
            && !plan.contains("USE TEMP B-TREE FOR ORDER BY"),
        "{plan}"
    );
    tx.rollback().await?;
    Ok(())
}
