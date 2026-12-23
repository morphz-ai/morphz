// Only version writers serialize here. Never acquire this lock in claim_message.
async fn owner_tx(db: &Pool) -> ResultOf<LifeTx> {
    let mut tx = db.begin().await?;
    if D.sqlite() {
        // Reserve only the file containing the ledger, never every attached DB.
        sqlx::query("UPDATE mz_version_control SET used=used WHERE singleton=1")
            .execute(&mut *tx)
            .await?;
    } else {
        sqlx::query("SELECT singleton FROM mz_version_control WHERE singleton=1 FOR UPDATE")
            .fetch_one(&mut *tx)
            .await?;
    }
    Ok(tx)
}
async fn account(conn: &mut Conn, delta: i64) -> ResultOf<()> {
    if sqlx::query("UPDATE mz_version_control SET used=used+$1 WHERE singleton=1 AND $1 BETWEEN -used AND capacity-used")
        .bind(delta).execute(conn).await?.rows_affected()!=1{
        return Err("version quota or invalid accounting".into());
    }
    Ok(())
}
async fn current_lease(workspace: &Workspace, conn: &mut Conn, session: &str) -> ResultOf<Option<String>> {
    source_lease(workspace, conn, session, None).await
}
async fn source_lease(
    workspace: &Workspace,
    conn: &mut Conn,
    session: &str,
    generation: Option<&str>,
) -> ResultOf<Option<String>> {
    let nonce = if let Some(g) = generation {
        format!("'{}'", storage::generation(g.to_owned())?)
    } else {
        "(SELECT generation FROM mz_version_control WHERE singleton=1)".to_owned()
    };
    let q=format!("SELECT b.bound_at||':'||COALESCE(s.mz_version_epoch,'initial')||':'||COALESCE(c.mz_version_source,'initial')||':'||{nonce} {} AND s.id=$1 LIMIT 1",scope(D, workspace));
    Ok(sqlx::query_scalar(&q)
        .bind(session)
        .fetch_optional(conn)
        .await?)
}
pub(crate) async fn begin_read(db: &Pool) -> ResultOf<LifeTx> {
    let mut tx = db.begin().await?;
    if !D.sqlite() {
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *tx)
            .await?;
    }
    Ok(tx)
}
pub(super) async fn final_check(
    workspace: &Workspace,
    db: &Pool,
    r: &Request<'_>,
    now: chrono::DateTime<Utc>,
    auth: &(String, String, String, String, String),
    sum: &str,
    sources: &BTreeMap<String, String>,
) -> ResultOf<()> {
    let mut tx = begin_read(db).await?;
    if &permit(workspace, &mut tx, r, now.max(Utc::now())).await? != auth
        || load_point(&mut tx, r, auth).await?.1 != sum
    {
        return Err("point changed".into());
    }
    for (session, lease) in sources {
        if current_lease(workspace, &mut tx, session).await?.as_ref() != Some(lease) {
            return Err("historical source authorization changed".into());
        }
    }
    tx.commit().await?;
    Ok(())
}

// Walk session keys, never a session's history. This cursor is private to
// recovery; one transaction removes at most GC points even for a dead owner.
const FIRST_SESSION: &str =
    "SELECT session_id FROM mz_version_points WHERE session_id>$1 ORDER BY session_id LIMIT 1";
const FIRST_POINT:&str="SELECT created,lease FROM mz_version_points WHERE session_id=$1 ORDER BY created,event_id LIMIT 1";
type Time = chrono::DateTime<Utc>;
fn due_at(stamp: &str) -> ResultOf<Time> {
    Ok(
        chrono::DateTime::parse_from_rfc3339(stamp)?.with_timezone(&Utc)
            + chrono::Duration::days(DAYS),
    )
}
async fn service_session(workspace: &Workspace, db: &Pool, id: &str, now: Time) -> ResultOf<(u64, Option<Time>)> {
    let mut read = begin_read(db).await?;
    let first = sqlx::query_as::<_, (String, String)>(FIRST_POINT)
        .bind(id)
        .fetch_optional(&mut *read)
        .await?;
    let Some((stamp, lease)) = first else {
        read.commit().await?;
        return Ok((0, None));
    };
    let auth = current_lease(workspace, &mut read, id).await?;
    let deadline = due_at(&stamp)?;
    let changed = auth.as_deref() != Some(&lease);
    let boundary = minimum(&mut read, id).await?;
    let overflow = boundary.is_some_and(|(t, _)| stamp <= t);
    read.commit().await?;
    if !changed && !overflow && deadline > now {
        return Ok((0, Some(deadline)));
    }
    if !changed {
        let removed = sweep(db, id, now).await?;
        return Ok((removed, if removed == 0 { Some(deadline) } else { None }));
    }
    // A delayed invalidation must never remove a newly authorized point.
    let mut tx = owner_tx(db).await?;
    let valid = current_lease(workspace, &mut tx, id).await?.unwrap_or_default();
    if valid == lease {
        return Ok((0, Some(deadline)));
    }
    let (key, cols) = if D.sqlite() {
        ("rowid", "rowid")
    } else {
        ("session_id=$1 AND (created,event_id)", "created,event_id")
    };
    let invalid = format!(
        "DELETE FROM mz_version_points WHERE {key} IN
        (SELECT {cols} FROM mz_version_points WHERE session_id=$1 ORDER BY created,event_id LIMIT {GC})
        AND lease<>$2 RETURNING bytes"
    );
    let rows = sqlx::query_scalar::<_, i64>(&invalid)
        .bind(id)
        .bind(valid)
        .fetch_all(&mut *tx)
        .await?;
    if !rows.is_empty() {
        account(&mut tx, -rows.iter().sum::<i64>()).await?;
    }
    tx.commit().await?;
    if rows.is_empty() {
        return Err("no progress on invalidated version".into());
    }
    Ok((rows.len() as u64, None))
}
#[derive(Default, Debug)]
struct Scan {
    after: String,
    deadline: Option<Time>,
    sessions: usize,
    removed: u64,
}
impl Scan {
    fn earlier(&mut self, t: Option<Time>) {
        if let Some(t) = t {
            self.deadline = Some(self.deadline.map_or(t, |v| v.min(t)));
        }
    }
    async fn step(&mut self, workspace: &Workspace, db: &Pool, now: Time) -> ResultOf<bool> {
        for _ in 0..GC {
            let Some(id) = sqlx::query_scalar::<_, String>(FIRST_SESSION)
                .bind(&self.after)
                .fetch_optional(db)
                .await?
            else {
                return Ok(true);
            };
            let (removed, due) = service_session(workspace, db, &id, now).await?;
            self.removed += removed;
            if removed > 0 {
                return Ok(false);
            }
            self.sessions += 1;
            self.after = id;
            self.earlier(due);
        }
        Ok(false)
    }
}
// Coalesce invalidations independently of the bounded candidate queue.
// One scheduled wake for the earliest expiry, not a polling loop.
async fn record(
    workspace: &Workspace,
    stats: &mut Ledger,
    db: &Pool,
    first: Draft,
    rx: &mut tokio::sync::mpsc::Receiver<Draft>,
    scan: &mut Scan,
) -> bool {
    stats.highwater = stats.highwater.max(rx.len() + 1);
    let mut work = vec![first];
    let until = tokio::time::Instant::now() + std::time::Duration::from_millis(16);
    // The SQLite lock is database-wide. Amortize it; PostgreSQL already
    // has concurrent writers and need not delay a single candidate.
    if D.sqlite() {
        while work.len() < BATCH {
            match tokio::time::timeout_at(until, rx.recv()).await {
                Ok(Some(item)) => work.push(item),
                _ => break,
            }
        }
    }
    let mut sessions = std::collections::BTreeSet::new();
    let mut encoded = Vec::with_capacity(work.len());
    let count = work.len() as u64;
    stats.max_batch = stats.max_batch.max(work.len());
    for w in work {
        let r = Request {
            session: &w.session,
            principal: &w.principal,
            client: &w.client,
            event: &w.event,
            generation: LIFE,
        };
        if let Ok(p) = Prepared::encode(&r, &w) {
            encoded.push(p);
        }
        sessions.insert(w.session);
    }
    let mut saved = 0;
    let mut refresh = false;
    if !encoded.is_empty() {
        for round in 0..2 {
            stats.batches += 1;
            match publish_batch(workspace, db, &encoded, stats).await {
                Ok((n, stale, full)) => {
                    saved = n;
                    if full && round == 0 {
                        stats.retries += 1;
                        let mut cleanup = Scan::default();
                        if cleanup.step(workspace, db, Utc::now()).await.is_ok() {
                            stats.gc += cleanup.removed;
                        }
                        refresh = true;
                        continue;
                    }
                    stats.stale += stale;
                    break;
                }
                Err(_) if round == 0 => {
                    stats.retries += 1;
                    tokio::task::yield_now().await;
                }
                Err(_) => break,
            }
        }
    }
    stats.stored += saved;
    stats.unavailable += count - saved;
    if count != saved {
        tracing::warn!(
            event_code = "context.cognitive_version.candidates_unavailable",
            skipped = count - saved,
            "Cognitive version candidates unavailable"
        );
    }
    for id in sessions {
        match service_session(workspace, db, &id, Utc::now()).await {
            Ok((0, deadline)) => scan.earlier(deadline),
            Ok((n, _)) => {
                stats.gc += n;
                if n == GC as u64 {
                    refresh = true;
                    continue;
                }
                match sqlx::query_as::<_, (String, String)>(FIRST_POINT)
                    .bind(&id)
                    .fetch_optional(db)
                    .await
                {
                    Ok(Some((stamp, _))) => match due_at(&stamp) {
                        Ok(t) => scan.earlier(Some(t)),
                        Err(_) => refresh = true,
                    },
                    Ok(None) => {}
                    Err(_) => refresh = true,
                }
            }
            Err(_) => refresh = true,
        }
    }
    refresh
}
pub(super) fn spawn(db: Pool, sql: String, workspace: Workspace) -> Producer {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Draft>(SLOTS);
    let (wake, mut invalidated) = tokio::sync::watch::channel(0_u64);
    let (status, progress) = tokio::sync::watch::channel(Ledger::default());
    let worker = tokio::spawn(async move {
        let mut stats = Ledger::default();
        let mut scan = Scan::default();
        let mut scanning = true;
        let mut failures = 0;
        let mut listening = true;

        loop {
            let now = Utc::now();
            let due = scan.deadline.filter(|_| !scanning);
            let delay = due
                .map(|t| (t - now).to_std().unwrap_or_default())
                .unwrap_or_default();
            tokio::select! {
                event=invalidated.changed(),if listening=>{
                    if event.is_err(){listening=false;continue;}
                    scanning=true;
                    scan=Scan::default();
                    failures=0;
                }
                _=tokio::time::sleep(delay), if due.is_some()=>{
                    scanning=true; scan=Scan::default();failures=0;
                }
                _=tokio::task::yield_now(),if scanning=>{
                    stats.runs+=1;
                    let before=scan.removed;
                    match scan.step(&workspace, &db,Utc::now()).await{
                        Ok(done) => {
                            scanning = !done;
                            stats.gc += scan.removed - before;
                            failures = 0;
                        }
                        Err(_)=>{
                            stats.retries+=1; failures+=1;
                            if failures>2 { scanning=false;scan.deadline=None; }
                            else {tokio::time::sleep(std::time::Duration::from_millis(20)).await;}
                        }
                    }
                }
                work=rx.recv()=>{
                    let Some(work)=work else{break;};
                    if record(&workspace, &mut stats,&db,work,&mut rx,&mut scan).await{
                        scanning=true;
                        scan=Scan::default();
                    }
                }
            }
            status.send_replace(stats);
        }
        db.close().await;
        Ok::<Ledger, DynError>(stats)
    });
    Producer {
        sql: sql.into(),
        tx,
        wake,
        _worker: worker,
        progress,
    }
}
