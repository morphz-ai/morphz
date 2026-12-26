const DAYS: i64 = 30;
const POINTS: i64 = 256;
const GC: i64 = 16;
const LIFE: &str = "morphz-v1";
const LIMIT: usize = MAX_PACK + MAX_ANCHOR_BYTES;

pub(super) fn capture_sql(workspace: &Workspace, generation: &str) -> String {
    bounded_capture_sql(workspace, generation, "", "", "")
}

// Additional clauses are fixed by snapshot_sql, never caller-supplied SQL.
// Test visibility inside the bounded row projection: an invisible member
// invalidates the cut, not a reason to scan an arbitrary number of older rows.
fn bounded_capture_sql(workspace: &Workspace, generation: &str, watermark: &str, filter: &str, visible: &str) -> String {
    // Only a validated store nonce, never an ID from a message.
    assert!(generation.len() == 32 && generation.bytes().all(|b| b.is_ascii_hexdigit()));
    let generation = format!("'{generation}'");
    let (json, vis, wrap, aggregate) = if D.sqlite() {
        (
            "json_object",
            "''",
            "json",
            "json_group_array(json_array(n,id))",
        )
    } else {
        (
            "json_build_object",
            "pg_current_snapshot()::text",
            "",
            "json_agg(json_build_array(n,id) ORDER BY n)",
        )
    };
    let from = scope(D, workspace).replace(
        "WHERE s.status",
        "LEFT JOIN contextdb_runtime_heads h ON h.context_id=c.id WHERE s.status",
    );
    let id_bytes = D.bytes("p.event_id");
    let pack=format!("SELECT CAST({json}('context',c.id,'agent',s.agent_id,'principal',b.principal_id,
        'binding',b.bound_at||':'||COALESCE(s.mz_version_epoch,'initial')||':'||COALESCE(c.mz_version_source,'initial')||':'||{generation},'session',s.id,'sharing',s.context_sharing,
        'visibility',{vis},'revision',COALESCE(h.revision,0),'hash',h.state_hash,'head',h.head_event_id,
        'base_id',(SELECT id FROM mind_snapshots WHERE context_id=c.id AND revision<=COALESCE(h.revision,0) ORDER BY revision DESC LIMIT 1),
        {watermark}'keys',{wrap}((SELECT {aggregate} FROM (
             SELECT p.event_sequence AS n,CASE WHEN {id_bytes}<={MAX_KEY}{visible} THEN p.event_id END AS id
             FROM session_projections p WHERE p.context_id=c.id AND p.session_id=s.id{filter}
             ORDER BY p.event_sequence LIMIT {rows}) members))) AS TEXT) AS body
        {from} AND s.id=$1 AND b.principal_id=$2",rows=MAX_LIVE+1);
    format!("WITH bounded AS MATERIALIZED ({pack}) SELECT CASE WHEN {}<={LIMIT} THEN body END FROM bounded",D.bytes("body"))
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Point {
    cut: Cut,
    live: BTreeMap<i64, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    evidence: Option<historical::Evidence>,
}

fn encode_point(data: &str, r: &Request<'_>) -> ResultOf<String> {
    let mut draft: serde_json::Value = serde_json::from_str(data)?;
    let keys = draft
        .as_object_mut()
        .ok_or("bad point")?
        .remove("keys")
        .ok_or("no manifest")?;
    let keys = serde_json::from_value::<Option<Vec<(i64, String)>>>(keys)?.unwrap_or_default();
    let live: BTreeMap<_, _> = keys.iter().cloned().collect();
    if live.len() != keys.len()
        || live.len() > MAX_LIVE
        || live
            .iter()
            .any(|(n, id)| *n <= 0 || id.is_empty() || id.len() > MAX_KEY)
        || serde_json::to_vec(&live)?.len() > MAX_PACK
    {
        return Err("manifest budget".into());
    }
    draft["input"] = json!(r.event);
    draft["client"] = json!(r.client);
    draft["generation"] = json!(r.generation);
    draft["members"] = json!(live.len());
    draft["through"] = json!(0);
    draft["format"] = json!(4);
    let cut: Cut = serde_json::from_value(draft)?;
    if cut.session != r.session
        || cut.principal != r.principal
        || serde_json::to_vec(&cut)?.len() > MAX_ANCHOR_BYTES
    {
        return Err("invalid version scope or oversized cut".into());
    }
    let data = serde_json::to_string(&Point { cut, live, evidence: None })?;
    if data.len() > LIMIT {
        return Err("point budget".into());
    }
    Ok(data)
}

// Same fresh authority check for sealing, reading, and revalidation.
// Rank is over accepted messages, including gaps, not successful flushes.
async fn authority(
    workspace: &Workspace,
    conn: &mut Conn,
    r: &Request<'_>,
) -> ResultOf<(String, String, String, String, String)> {
    let principal = if D.sqlite() {
        "json_extract(e.payload,'$.principal_id')"
    } else {
        "e.payload->>'principal_id'"
    };
    let from=scope(D, workspace).replace("WHERE s.status","JOIN session_message_requests r ON s.id=r.session_id
        JOIN events e ON e.id=r.event_id AND e.context_id=c.id AND e.session_id=s.id WHERE s.status");
    let q = format!(
        "SELECT c.id,a.id,b.bound_at||':'||COALESCE(s.mz_version_epoch,'initial')||':'||COALESCE(c.mz_version_source,'initial')||':'||(SELECT generation FROM mz_version_control WHERE singleton=1),s.context_sharing,r.created_at
        {from} AND s.id=$1 AND b.principal_id=$2 AND r.client_message_id=$3 AND r.event_id=$4
        AND r.lane_id IS NULL AND e.lane_id IS NULL AND e.topic='chat/user_message' AND e.type IN ($5,$6)
        AND {principal}=b.principal_id"
    );
    Ok(sqlx::query_as(&q)
        .bind(r.session)
        .bind(r.principal)
        .bind(r.client)
        .bind(r.event)
        .bind(TYPE_USER_MESSAGE)
        .bind(crate::event::TYPE_SESSION_MESSAGE)
        .fetch_optional(conn)
        .await?
        .ok_or("unauthorized or missing request")?)
}
fn boundary(now: chrono::DateTime<Utc>) -> String {
    (now - chrono::Duration::days(DAYS)).to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
}
const RANK: &str = "SELECT created_at,event_id FROM session_message_requests
    WHERE session_id=$1 ORDER BY created_at DESC,event_id DESC LIMIT 1 OFFSET $2";

async fn minimum(conn: &mut Conn, session: &str) -> ResultOf<Option<(String, String)>> {
    Ok(sqlx::query_as(RANK)
        .bind(session)
        .bind(POINTS - 1)
        .fetch_optional(conn)
        .await?)
}

async fn permit(
    workspace: &Workspace,
    conn: &mut Conn,
    r: &Request<'_>,
    now: chrono::DateTime<Utc>,
) -> ResultOf<(String, String, String, String, String)> {
    let auth = authority(workspace, conn, r).await?;
    let t = chrono::DateTime::parse_from_rfc3339(&auth.4)?.with_timezone(&Utc);
    if t.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true) != auth.4
        || t > now
        || auth.4 <= boundary(now)
        || minimum(conn, r.session)
            .await?
            .is_some_and(|(ts, id)| (auth.4.as_str(), r.event) < (ts.as_str(), id.as_str()))
    {
        return Err("expired version".into());
    }
    Ok(auth)
}

fn verify_identity(
    c: &Cut,
    r: &Request<'_>,
    auth: &(String, String, String, String, String),
) -> ResultOf<()> {
    if c.format != 4
        || c.input != r.event
        || c.client != r.client
        || c.principal != r.principal
        || c.session != r.session
        || c.generation != r.generation
        || c.context != auth.0
        || c.agent != auth.1
        || c.binding != auth.2
        || c.sharing != auth.3
        || c.visibility.is_empty() != D.sqlite()
    {
        return Err("invalidated version".into());
    }
    Ok(())
}

fn checksum(created: &str, body: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("version-v1:{created}:{body}"))
    )
}

// Caller must already have a successful durable receipt. Replays cannot
// recreate missing points or refresh their TTL using today's context.
const BATCH: usize = 8;
struct Prepared {
    cut: Cut,
    body: String,
    born: std::time::Instant,
}
impl Prepared {
    fn encode(r: &Request<'_>, draft: &Draft) -> ResultOf<Self> {
        if draft.event != r.event
            || draft.client != r.client
            || draft.principal != r.principal
            || draft.session != r.session
            || r.generation != LIFE
        {
            return Err("mismatched receipt".into());
        }
        let body = encode_point(&draft.raw, r)?;
        let cut = serde_json::from_str::<Point>(&body)?.cut;
        Ok(Self {
            cut,
            body,
            born: draft.born,
        })
    }
    fn request(&self) -> Request<'_> {
        Request {
            session: &self.cut.session,
            principal: &self.cut.principal,
            client: &self.cut.client,
            event: &self.cut.input,
            generation: LIFE,
        }
    }
}

// Separate validity from storage failure. One bad candidate does not poison
// its neighbours, but a SQL error must roll back all inserts and their debit.
async fn insert_checked(workspace: &Workspace, conn: &mut Conn, point: &Prepared, now: Time) -> ResultOf<bool> {
    let r = &point.request();
    let auth = permit(workspace, conn, r, now).await?;
    verify_identity(&point.cut, r, &auth)?;
    let body = &point.body;
    let sum = checksum(&auth.4, body);
    let result = sqlx::query(
        "INSERT INTO mz_version_points(session_id,created,event_id,manifest,checksum,lease,bytes)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(session_id,created,event_id) DO NOTHING",
    )
    .bind(r.session)
    .bind(&auth.4)
    .bind(r.event)
    .bind(body)
    .bind(&sum)
    .bind(&auth.2)
    .bind(body.len() as i64)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if result == 0 {
        let old = load_point(conn, r, &auth).await?;
        if old.1 != sum {
            return Err("conflicting point".into());
        }
    }
    Ok(result == 1)
}

async fn publish_batch(
    workspace: &Workspace,
    db: &Pool,
    batch: &[Prepared],
    stats: &mut Ledger,
) -> ResultOf<(u64, u64, bool)> {
    assert!(!batch.is_empty() && batch.len() <= BATCH);
    let begin = std::time::Instant::now();
    let mut tx = owner_tx(db).await?;
    stats.max_begin_us = stats.max_begin_us.max(begin.elapsed().as_micros() as u64);
    let available: i64 =
        sqlx::query_scalar("SELECT capacity-used FROM mz_version_control WHERE singleton=1")
            .fetch_one(&mut *tx)
            .await?;
    let (mut stored, mut debit, mut stale, mut full) = (0, 0, 0, false);
    let now = Utc::now();
    for p in batch {
        if p.born.elapsed() > std::time::Duration::from_secs(5) {
            stale += 1;
            continue;
        }
        let bytes = p.body.len() as i64;
        if debit + bytes > available {
            // Full stores can still acknowledge a matching previous commit.
            let r = p.request();
            let auth = match permit(workspace, &mut tx, &r, now).await {
                Ok(auth) => auth,
                Err(e) if e.downcast_ref::<sqlx::Error>().is_some() => return Err(e),
                Err(_) => continue,
            };
            if verify_identity(&p.cut, &r, &auth).is_err() {
                continue;
            }
            match load_point(&mut tx, &r, &auth).await {
                Ok((_, sum)) if sum == checksum(&auth.4, &p.body) => stored += 1,
                Err(e) if e.downcast_ref::<sqlx::Error>().is_some() => return Err(e),
                Err(e) if e.to_string() == "version gap" => full = true,
                _ => {}
            }
            continue;
        }
        match insert_checked(workspace, &mut tx, p, now).await {
            Ok(new) => {
                stored += 1;
                if new {
                    debit += bytes;
                }
            }
            Err(e) if e.downcast_ref::<sqlx::Error>().is_some() => return Err(e),
            Err(_) => continue,
        }
    }
    if debit > 0 {
        account(&mut tx, debit).await?;
    }
    tx.commit().await?;
    Ok((stored, stale, full))
}

async fn load_point(
    conn: &mut Conn,
    r: &Request<'_>,
    auth: &(String, String, String, String, String),
) -> ResultOf<(Point, String)> {
    let q = format!(
        "SELECT CASE WHEN {}<={LIMIT} THEN manifest END,checksum FROM mz_version_points
        WHERE session_id=$1 AND created=$2 AND event_id=$3 AND lease=$4",
        D.bytes("manifest")
    );
    let (body, sum) = sqlx::query_as::<_, (Option<String>, String)>(&q)
        .bind(r.session)
        .bind(&auth.4)
        .bind(r.event)
        .bind(&auth.2)
        .fetch_optional(conn)
        .await?
        .ok_or("version gap")?;
    let body = body.ok_or("version over budget")?;
    if checksum(&auth.4, &body) != sum {
        return Err("corrupt version".into());
    }
    let point: Point = serde_json::from_str(&body)?;
    verify_identity(&point.cut, r, auth)?;
    if point.evidence.is_some()
        || point.live.len() > MAX_LIVE
        || point.live.len() as i64 != point.cut.members
        || serde_json::to_string(&point)? != body
    {
        return Err("invalid membership".into());
    }
    Ok((point, sum))
}

// Lookup validates the anchor and the actual historical sources. Never use
// the present projection as a fallback for a missing or expired anchor.
pub(super) async fn open_from(
    workspace: &Workspace,
    db: &Pool,
    r: &Request<'_>,
    now: Time,
    materialize: bool,
) -> ResultOf<Verified> {
    let mut tx = begin_read(db).await?;
    let auth = permit(workspace, &mut tx, r, now).await?;
    let (point, sum) = load_point(&mut tx, r, &auth).await?;
    let mut b = Budget::default();
    let (state, _) = mind(workspace, &mut tx, &point.cut, &mut b).await?;
    let mut events = Vec::new();
    for (n, id) in &point.live {
        let e = event(workspace, &mut tx, &point.cut, id, &mut b)
            .await?
            .ok_or("missing source")?;
        if e.sequence != Some((*n).try_into()?)
            || event_session(&e) != Some(r.session)
            || !is_observation(&e)
        {
            return Err("invalid historical source".into());
        }
        if materialize {
            if state.retired.contains(id) {
                return Err("retired observation in live manifest".into());
            }
            events.push(e);
        }
    }
    tx.commit().await?;
    final_check(workspace, db, r, now, &auth, &sum, &b.sources).await?;
    Ok(Verified {
        authority: auth,
        checksum: sum,
        sources: b.sources,
        events,
        version: CognitiveVersion {
            context_id: point.cut.context,
            session_id: point.cut.session,
            input_event_id: point.cut.input,
            mind_hash: mind_state_hash(&state)?,
            mind: state,
            inbox: point.live,
        },
    })
}

async fn session_scope_lease(
    workspace: &Workspace,
    conn: &mut Conn,
    session: &str,
    principal: &str,
) -> ResultOf<(String, String, String, String)> {
    let from = scope(D, workspace);
    let q = format!(
        "SELECT c.id,a.id,b.bound_at||':'||COALESCE(s.mz_version_epoch,'initial')||':'||COALESCE(c.mz_version_source,'initial')||':'||(SELECT generation FROM mz_version_control WHERE singleton=1),s.context_sharing
        {from} AND s.id=$1 AND b.principal_id=$2"
    );
    Ok(sqlx::query_as(&q)
        .bind(session)
        .bind(principal)
        .fetch_optional(conn)
        .await?
        .ok_or("version scope unavailable for session")?)
}

struct WindowCutoff {
    boundary_ts: String,
    minimum: Option<(String, String)>,
}

async fn window_cutoff(conn: &mut Conn, session: &str, now: Time) -> ResultOf<WindowCutoff> {
    Ok(WindowCutoff {
        boundary_ts: boundary(now),
        minimum: minimum(conn, session).await?,
    })
}

#[allow(clippy::too_many_arguments)]
fn summarize_point_row(
    created: String,
    event_id: String,
    row_lease: &str,
    manifest: Option<&str>,
    sum: &str,
    expected_lease: &str,
    cutoff: &WindowCutoff,
    auth: Option<&(String, String, String, String, String)>,
    principal: &str,
    session: &str,
) -> CognitiveVersionSummary {
    let parsed = manifest.and_then(|body| {
        if checksum(&created, body) != sum {
            return None;
        }
        serde_json::from_str::<Point>(body).ok()
    });
    let Some(point) = parsed else {
        return CognitiveVersionSummary {
            event_id,
            client_message_id: String::new(),
            created_at: created,
            mind_revision: 0,
            live_count: 0,
            available: false,
            unavailable_reason: Some("版本点数据损坏或超出大小预算。".to_owned()),
        };
    };
    let client_message_id = point.cut.client.clone();
    let mind_revision = point.cut.revision;
    let live_count = point.live.len();
    let expired_by_window = created <= cutoff.boundary_ts
        || cutoff
            .minimum
            .as_ref()
            .is_some_and(|(ts, id)| (created.as_str(), event_id.as_str()) < (ts.as_str(), id.as_str()));
    let reason = if point.cut.principal != principal || point.cut.session != session {
        Some("版本点归属与当前会话身份不匹配。".to_owned())
    } else if row_lease != expected_lease || point.cut.binding != expected_lease {
        Some("会话权限、绑定或挂载策略已变更，历史版本点已失效。".to_owned())
    } else if expired_by_window {
        Some("已超出最近 256 次输入或 30 天认知版本保留窗口。".to_owned())
    } else if let Some(auth) = auth {
        let r = Request {
            principal,
            session,
            client: &point.cut.client,
            event: &event_id,
            generation: LIFE,
        };
        if verify_identity(&point.cut, &r, auth).is_err()
            || point.live.len() > MAX_LIVE
            || point.live.len() as i64 != point.cut.members
        {
            Some("版本上下文或消息清单校验失败。".to_owned())
        } else {
            None
        }
    } else {
        None
    };
    CognitiveVersionSummary {
        event_id,
        client_message_id,
        created_at: created,
        mind_revision,
        live_count,
        available: reason.is_none(),
        unavailable_reason: reason,
    }
}

pub(super) async fn list_from(
    workspace: &Workspace,
    db: &Pool,
    session: &str,
    principal: &str,
    before: Option<(&str, &str)>,
    limit: usize,
    now: Time,
) -> ResultOf<CognitiveVersionPage> {
    let page_limit = limit.clamp(1, 64);
    let mut tx = begin_read(db).await?;
    let expected = session_scope_lease(workspace, &mut tx, session, principal).await?;
    let cutoff = window_cutoff(&mut tx, session, now).await?;
    let bytes = D.bytes("manifest");
    let rows: Vec<(String, String, String, Option<String>, String)> = if let Some((bc, be)) = before {
        let q = format!(
            "SELECT created,event_id,lease,CASE WHEN {bytes}<={LIMIT} THEN manifest END,checksum
            FROM mz_version_points
            WHERE session_id=$1 AND (created,event_id)<($2,$3)
            ORDER BY created DESC,event_id DESC LIMIT $4"
        );
        sqlx::query_as(&q)
            .bind(session)
            .bind(bc)
            .bind(be)
            .bind(i64::try_from(page_limit + 1)?)
            .fetch_all(&mut *tx)
            .await?
    } else {
        let q = format!(
            "SELECT created,event_id,lease,CASE WHEN {bytes}<={LIMIT} THEN manifest END,checksum
            FROM mz_version_points
            WHERE session_id=$1
            ORDER BY created DESC,event_id DESC LIMIT $2"
        );
        sqlx::query_as(&q)
            .bind(session)
            .bind(i64::try_from(page_limit + 1)?)
            .fetch_all(&mut *tx)
            .await?
    };
    tx.commit().await?;
    let has_more = rows.len() > page_limit;
    let items: Vec<CognitiveVersionSummary> = rows
        .into_iter()
        .take(page_limit)
        .map(|(created, event_id, lease, manifest, sum)| {
            summarize_point_row(
                created,
                event_id,
                &lease,
                manifest.as_deref(),
                &sum,
                &expected.2,
                &cutoff,
                None,
                principal,
                session,
            )
        })
        .collect();
    let (next_before_created, next_before_event_id) = if has_more {
        items
            .last()
            .map(|last| (Some(last.created_at.clone()), Some(last.event_id.clone())))
            .unwrap_or((None, None))
    } else {
        (None, None)
    };
    Ok(CognitiveVersionPage {
        items,
        next_before_created,
        next_before_event_id,
        window_days: u32::try_from(DAYS).unwrap_or(30),
        window_points: usize::try_from(POINTS).unwrap_or(256),
    })
}

pub(super) async fn inspect_from(
    workspace: &Workspace,
    db: &Pool,
    r: &Request<'_>,
    now: Time,
) -> ResultOf<CognitiveVersionSummary> {
    let mut tx = begin_read(db).await?;
    let auth = authority(workspace, &mut tx, r).await?;
    let cutoff = window_cutoff(&mut tx, r.session, now).await?;
    let q = format!(
        "SELECT lease,CASE WHEN {}<={LIMIT} THEN manifest END,checksum
        FROM mz_version_points
        WHERE session_id=$1 AND created=$2 AND event_id=$3",
        D.bytes("manifest")
    );
    let row = sqlx::query_as::<_, (String, Option<String>, String)>(&q)
        .bind(r.session)
        .bind(&auth.4)
        .bind(r.event)
        .fetch_optional(&mut *tx)
        .await?;
    tx.commit().await?;
    let Some((lease, manifest, sum)) = row else {
        return Ok(CognitiveVersionSummary {
            event_id: r.event.to_owned(),
            client_message_id: r.client.to_owned(),
            created_at: auth.4,
            mind_revision: 0,
            live_count: 0,
            available: false,
            unavailable_reason: Some("该轮未捕获认知版本点，或已被过期清理。".to_owned()),
        });
    };
    Ok(summarize_point_row(
        auth.4.clone(),
        r.event.to_owned(),
        &lease,
        manifest.as_deref(),
        &sum,
        &auth.2,
        &cutoff,
        Some(&auth),
        r.principal,
        r.session,
    ))
}

// SQLite tuple-IN may only bind (session_id,created) for the outer
// delete. A statement-local rowid avoids scanning tied timestamps.
// Repeated deletion starts at the first remaining key and is crash resumable.
fn sweep_sql() -> String {
    let (key, cols) = if D.sqlite() {
        ("rowid", "rowid")
    } else {
        ("session_id=$1 AND (created,event_id)", "created,event_id")
    };
    format!(
        "DELETE FROM mz_version_points WHERE {key} IN
            (SELECT {cols} FROM mz_version_points WHERE session_id=$1 AND (created,event_id)<($2,$3)
             ORDER BY created,event_id LIMIT {GC}) RETURNING bytes"
    )
}

async fn sweep(db: &Pool, session: &str, now: chrono::DateTime<Utc>) -> ResultOf<u64> {
    let mut tx = owner_tx(db).await?;
    let by_count = minimum(&mut tx, session).await?.unwrap_or_default();
    let by_age = (
        (now - chrono::Duration::days(DAYS) + chrono::Duration::nanoseconds(1))
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        String::new(),
    );
    let (stamp, id) = by_count.max(by_age);
    let affected = sqlx::query_scalar::<_, i64>(&sweep_sql())
        .bind(session)
        .bind(stamp)
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
    if !affected.is_empty() {
        account(&mut tx, -affected.iter().sum::<i64>()).await?;
    }
    tx.commit().await?;
    Ok(affected.len() as u64)
}
