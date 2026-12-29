// One feature-owned table. Never touch events to expire a branch: event
// mutation revokes historical readers in the entire source Context.
const CAP: i64 = 256 * 1024 * 1024;
const MAX_RECORDS: i64 = 131072;

pub(super) async fn install_records(c: &mut Conn) -> ResultOf<bool> {
    let exists:i64=sqlx::query_scalar(if D.sqlite(){
        "SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name='mz_fork_records'"
    }else{"SELECT COUNT(*) FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='mz_fork_records' AND relkind='r'"}).fetch_one(&mut *c).await?;
    if exists == 1 {
        sqlx::query("SELECT bytes,entries FROM mz_fork_records WHERE owner='!fork-account' AND kind='quota' AND ordinal=0").fetch_one(c).await?;
        return Ok(false);
    }
    let bytes = D.bytes("body");
    sqlx::query(&format!("CREATE TABLE mz_fork_records(
        owner TEXT NOT NULL, kind TEXT NOT NULL, ordinal BIGINT NOT NULL CHECK(ordinal>=0),
        context_id TEXT NOT NULL,session_id TEXT NOT NULL,principal_id TEXT NOT NULL,
        expires_at BIGINT NOT NULL,body TEXT NOT NULL,checksum TEXT NOT NULL,
        bytes BIGINT NOT NULL CHECK(bytes>=0),entries BIGINT NOT NULL DEFAULT 0 CHECK(entries>=0),
        PRIMARY KEY(owner,kind,ordinal),
        CHECK((kind='quota' AND owner='!fork-account' AND ordinal=0 AND bytes<={CAP} AND entries<={MAX_RECORDS}) OR
        (owner<>'!fork-account' AND kind IN ('snapshot','start','step','request','result','directory','audit') AND entries=0 AND bytes={bytes} AND bytes BETWEEN 1 AND 786432)))"))
        .execute(&mut *c).await?;
    sqlx::query("CREATE INDEX mz_fork_expiry ON mz_fork_records(expires_at,owner,kind,ordinal)")
        .execute(&mut *c)
        .await?;
    sqlx::query("INSERT INTO mz_fork_records(owner,kind,ordinal,context_id,session_id,principal_id,expires_at,body,checksum,bytes) VALUES ('!fork-account','quota',0,'','','',9223372036854775807,'','',0)").execute(c).await?;
    Ok(true)
}

fn record_key(id: &str) -> ResultOf<(&str, &str, i64)> {
    if id.starts_with("snap_") {
        return Ok((id, "snapshot", 0));
    }
    let (stem, n) = id
        .strip_prefix("fork_")
        .ok_or("bad fork record")?
        .rsplit_once('_')
        .ok_or("missing ordinal")?;
    let (id, kind) = stem.rsplit_once('_').ok_or("missing record kind")?;
    Ok((id, kind, n.parse()?))
}

pub(super) async fn quota(c: &mut Conn, bytes: i64, entries: i64) -> ResultOf<()> {
    if sqlx::query("UPDATE mz_fork_records SET bytes=bytes+$1, entries=entries+$2 WHERE owner='!fork-account' AND kind='quota' AND ordinal=0 AND bytes+$1 BETWEEN 0 AND 268435456 AND entries+$2 BETWEEN 0 AND 131072")
        .bind(bytes).bind(entries).execute(c).await?.rows_affected()!=1{return Err("FORK_QUOTA_EXCEEDED".into())}
    Ok(())
}
pub(super) async fn write_private(
    c: &mut Conn,
    o: &Owner,
    id: &str,
    data: &serde_json::Value,
    deadline: i64,
) -> ResultOf<()> {
    let (key, kind, n) = record_key(id)?;
    let body = serde_json::to_string(data)?;
    if body.len() > 768 * 1024 {
        return Err("fork record budget".into());
    }
    let checksum = rewind::digest(&("private/v1", o, id, &body))?;
    quota(c, body.len() as i64, 1).await?;
    sqlx::query("INSERT INTO mz_fork_records(owner,kind,ordinal,context_id,session_id,principal_id,expires_at,body,checksum,bytes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")
    .bind(key).bind(kind).bind(n).bind(&o.context).bind(&o.session).bind(&o.principal).bind(deadline)
    .bind(&body).bind(checksum).bind(body.len() as i64).execute(c).await?;
    Ok(())
}

pub(super) async fn private(
    workspace: &Workspace,
    c: &mut Conn,
    o: &Owner,
    id: &str,
) -> ResultOf<Option<serde_json::Value>> {
    let (key, kind, n) = record_key(id)?;
    let sql=format!("SELECT f.body,f.checksum FROM mz_fork_records f WHERE f.owner=$1 AND f.kind=$2 AND f.ordinal=$3 AND f.context_id=$4 AND f.session_id=$5 AND f.principal_id=$6 AND f.expires_at>$7 AND EXISTS(SELECT 1 {} AND s.id=f.session_id AND c.id=f.context_id AND b.principal_id=f.principal_id)",scope(D, workspace));
    let Some((body, sum)) = sqlx::query_as::<_, (String, String)>(&sql)
        .bind(key)
        .bind(kind)
        .bind(n)
        .bind(&o.context)
        .bind(&o.session)
        .bind(&o.principal)
        .bind(Utc::now().timestamp_millis())
        .fetch_optional(c)
        .await?
    else {
        return Ok(None);
    };
    if sum != rewind::digest(&("private/v1", o, id, &body))? {
        return Err("invalid private record".into());
    }
    Ok(Some(serde_json::from_str(&body)?))
}

pub(super) fn latest_private_ordinal_sql(workspace: &Workspace) -> String {
    let hint = if D.sqlite() {
        " INDEXED BY sqlite_autoindex_mz_fork_records_1"
    } else {
        ""
    };
    format!(
        "SELECT f.ordinal FROM mz_fork_records f{hint} WHERE f.owner=$1 AND f.kind=$2 AND f.ordinal>=$3 AND f.ordinal<=$4 AND f.context_id=$5 AND f.session_id=$6 AND f.principal_id=$7 AND f.expires_at>$8 AND EXISTS(SELECT 1 {} AND s.id=f.session_id AND c.id=f.context_id AND b.principal_id=f.principal_id) ORDER BY f.ordinal DESC LIMIT 1",
        scope(D, workspace)
    )
}

pub(super) async fn latest_private_ordinal(
    workspace: &Workspace,
    c: &mut Conn,
    o: &Owner,
    owner_key: &str,
    kind: &str,
    min_ordinal: i64,
    max_ordinal: i64,
) -> ResultOf<Option<i64>> {
    if min_ordinal > max_ordinal {
        return Ok(None);
    }
    let sql = latest_private_ordinal_sql(workspace);
    Ok(sqlx::query_scalar::<_, i64>(&sql)
        .bind(owner_key)
        .bind(kind)
        .bind(min_ordinal)
        .bind(max_ordinal)
        .bind(&o.context)
        .bind(&o.session)
        .bind(&o.principal)
        .bind(Utc::now().timestamp_millis())
        .fetch_optional(c)
        .await?)
}

pub(super) fn list_private_range_sql(workspace: &Workspace) -> String {
    let hint = if D.sqlite() {
        " INDEXED BY sqlite_autoindex_mz_fork_records_1"
    } else {
        ""
    };
    format!(
        "SELECT f.ordinal,f.body,f.checksum FROM mz_fork_records f{hint} WHERE f.owner=$1 AND f.kind=$2 AND f.ordinal>=$3 AND f.ordinal<=$4 AND f.context_id=$5 AND f.session_id=$6 AND f.principal_id=$7 AND f.expires_at>$8 AND EXISTS(SELECT 1 {} AND s.id=f.session_id AND c.id=f.context_id AND b.principal_id=f.principal_id) ORDER BY f.ordinal ASC LIMIT $9",
        scope(D, workspace)
    )
}

pub(super) async fn list_private_range(
    workspace: &Workspace,
    c: &mut Conn,
    o: &Owner,
    owner_key: &str,
    kind: &str,
    ordinals: std::ops::RangeInclusive<i64>,
    limit: i64,
) -> ResultOf<Vec<(i64, serde_json::Value)>> {
    if ordinals.is_empty() || limit <= 0 {
        return Ok(Vec::new());
    }
    let sql = list_private_range_sql(workspace);
    let rows = sqlx::query_as::<_, (i64, String, String)>(&sql)
        .bind(owner_key)
        .bind(kind)
        .bind(*ordinals.start())
        .bind(*ordinals.end())
        .bind(&o.context)
        .bind(&o.session)
        .bind(&o.principal)
        .bind(Utc::now().timestamp_millis())
        .bind(limit.min(64))
        .fetch_all(c)
        .await?;
    let mut out = Vec::with_capacity(rows.len());
    for (ordinal, body, sum) in rows {
        let id = format!("fork_{owner_key}_{kind}_{ordinal}");
        if sum != rewind::digest(&("private/v1", o, &id, &body))? {
            return Err("invalid private record".into());
        }
        out.push((ordinal, serde_json::from_str(&body)?));
    }
    Ok(out)
}
pub(super) async fn retain_snapshot(c: &mut Conn, o: &Owner, id: &str, until: i64) -> ResultOf<()> {
    if sqlx::query_scalar::<_, i64>(
        "SELECT expires_at FROM mz_fork_records WHERE owner=$1 AND kind='snapshot' AND ordinal=0",
    )
    .bind(id)
    .fetch_one(&mut *c)
    .await?
        >= until
    {
        return Ok(());
    }
    if sqlx::query("UPDATE mz_fork_records SET expires_at=CASE WHEN expires_at<$1 THEN $1 ELSE expires_at END WHERE owner=$2 AND kind IN ('snapshot','directory') AND context_id=$3 AND session_id=$4 AND principal_id=$5 AND expires_at>$6")
    .bind(until).bind(id).bind(&o.context).bind(&o.session).bind(&o.principal).bind(Utc::now().timestamp_millis()).execute(c).await?.rows_affected()==0{return Err("snapshot expired".into())}
    Ok(())
}
pub(super) async fn collect(db: &Pool, now: i64) -> ResultOf<Option<i64>> {
    let next="SELECT expires_at FROM mz_fork_records WHERE expires_at<9223372036854775807 ORDER BY expires_at,owner,kind,ordinal LIMIT 1";
    let due = sqlx::query_scalar::<_, i64>(next)
        .fetch_optional(db)
        .await?;
    if due.is_none_or(|t| t > now) {
        return Ok(due);
    }
    let mut tx = db.begin().await?;
    quota(&mut tx, 0, 0).await?;
    let bytes=sqlx::query_scalar::<_,i64>("DELETE FROM mz_fork_records WHERE (expires_at,owner,kind,ordinal) IN (SELECT expires_at,owner,kind,ordinal FROM mz_fork_records WHERE expires_at<=$1 AND expires_at<9223372036854775807 ORDER BY expires_at,owner,kind,ordinal LIMIT 16) RETURNING bytes")
        .bind(now).fetch_all(&mut *tx).await?;
    quota(&mut tx, -bytes.iter().sum::<i64>(), -(bytes.len() as i64)).await?;
    let due = sqlx::query_scalar::<_, i64>(next)
        .fetch_optional(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(due)
}

pub(super) async fn release_private(c: &mut Conn, o: &Owner, f: &Frozen) -> ResultOf<()> {
    // Expires_at has already been extended if there are admitted branches.
    quota(c, 0, 0).await?;
    sqlx::query("UPDATE mz_fork_records SET expires_at=$1 WHERE owner=$2 AND kind IN ('snapshot','directory') AND expires_at=$3 AND context_id=$4 AND session_id=$5 AND principal_id=$6")
        .bind(Utc::now().timestamp_millis()).bind(&f.info.snapshot_id).bind(f.info.expires_at.timestamp_millis())
        .bind(&o.context).bind(&o.session).bind(&o.principal).execute(c).await?;
    Ok(())
}

#[cfg(test)]
pub(super) async fn check_store(db: &Pool) -> ResultOf<()> {
    let mut tx = if D.sqlite() {
        db.begin_with("BEGIN IMMEDIATE").await?
    } else {
        db.begin().await?
    };
    let triggers:i64=sqlx::query_scalar(if D.sqlite(){
        "SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND tbl_name='mz_fork_records'"
    }else{"SELECT COUNT(*) FROM pg_trigger WHERE tgrelid='mz_fork_records'::regclass AND NOT tgisinternal"})
        .fetch_one(&mut *tx).await?;
    assert_eq!(triggers, if D.sqlite() { 3 } else { 1 });
    let sum="SELECT bytes,entries FROM mz_fork_records WHERE owner='!fork-account' AND kind='quota' AND ordinal=0";
    let before: (i64, i64) = sqlx::query_as(sum).fetch_one(&mut *tx).await?;
    assert!(before.0 > 0 && before.1 > 0);
    // The immutable page survives the first release. The final release
    // must remove both the page and its byte/row charges, not just its pin.
    let a = format!("delegate-context-cow_{}", "b".repeat(64));
    let b = format!("delegate-context-cow_{}", "c".repeat(64));
    let mut shared = Pack::default();
    let m = shared.value(&"a".repeat(64), &"only here")?;
    assert_eq!(m.pages.len(), 1);
    pin_pages(&mut tx, &a, &shared, false).await?;
    pin_pages(&mut tx, &b, &shared, false).await?;
    let pinned: (i64, i64) = sqlx::query_as(sum).fetch_one(&mut *tx).await?;
    assert_eq!(
        pinned,
        (before.0 + i64::try_from(m.bytes)? + 2, before.1 + 3)
    );
    release_pins(&mut tx, &a, &m.pages).await?;
    assert!(read_pages(&mut tx, &a, &m).await?.is_empty());
    assert_eq!(
        m.value::<String>(&read_pages(&mut tx, &b, &m).await?)?,
        "only here"
    );
    release_pins(&mut tx, &b, &m.pages).await?;
    let reclaimed: (i64, i64) = sqlx::query_as(sum).fetch_one(&mut *tx).await?;
    assert_eq!(reclaimed, before);
    assert!(quota(&mut tx, CAP, 1).await.is_err());
    assert!(quota(&mut tx, 1, MAX_RECORDS).await.is_err());
    sqlx::query(
        "UPDATE mz_fork_records SET expires_at=4000000000000 WHERE expires_at<9223372036854775807",
    )
    .execute(&mut *tx)
    .await?;
    let seed = if D.sqlite() {
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<12000)"
    } else {
        "WITH n(i) AS (SELECT generate_series(1,12000))"
    };
    sqlx::query(&format!("{seed} INSERT INTO mz_fork_records(owner,kind,ordinal,context_id,session_id,principal_id,expires_at,body,checksum,bytes)
        SELECT 'history','audit',i,'ctx','a','p',CASE WHEN i<=33 THEN 3999999999999 ELSE 4000000000000 END,'1','',1 FROM n"))
        .execute(&mut *tx).await?;
    quota(&mut tx, 12000, 12000).await?;
    sqlx::query("ANALYZE mz_fork_records")
        .execute(&mut *tx)
        .await?;
    let explain = if D.sqlite() {
        "EXPLAIN QUERY PLAN"
    } else {
        "EXPLAIN"
    };
    let rows = sqlx::query(&format!("{explain} {}", page_read_query()))
        .bind(serde_json::to_string(&m.pages)?)
        .bind(slot(&b)?)
        .bind(&b)
        .fetch_all(&mut *tx)
        .await?;
    let plan = rows
        .iter()
        .map(|r| r.get::<String, _>(if D.sqlite() { 3usize } else { 0usize }))
        .collect::<Vec<_>>()
        .join(" ");
    eprintln!("fork plan: pages {plan}");
    assert!(
        (if D.sqlite() {
            plan.contains("SEARCH p ")
                && plan.contains("SEARCH r ")
                && plan.matches("owner=? AND kind=? AND ordinal=?").count() == 2
        } else {
            plan.matches("Index Cond:").count() >= 2 && plan.matches("owner = ").count() >= 2
        }) && !plan.contains("Seq Scan")
            && !plan.contains("SCAN p")
            && !plan.contains("SCAN r"),
        "{plan}"
    );
    let pk_hint = if D.sqlite() {
        " INDEXED BY sqlite_autoindex_mz_fork_records_1"
    } else {
        ""
    };
    let latest_plan_sql = format!("SELECT ordinal FROM mz_fork_records{pk_hint} WHERE owner='history' AND kind='audit' AND ordinal>=1 AND ordinal<=64 AND context_id='ctx' AND session_id='a' AND principal_id='p' AND expires_at>0 ORDER BY ordinal DESC LIMIT 1");
    let range_plan_sql = format!("SELECT ordinal,body,checksum FROM mz_fork_records{pk_hint} WHERE owner='history' AND kind='audit' AND ordinal>=1 AND ordinal<=64 AND context_id='ctx' AND session_id='a' AND principal_id='p' AND expires_at>0 ORDER BY ordinal ASC LIMIT 64");
    for (stmt,key) in [
        ("SELECT expires_at,owner,kind,ordinal FROM mz_fork_records WHERE expires_at<=3999999999999 ORDER BY expires_at,owner,kind,ordinal LIMIT 16","mz_fork_expiry"),
        ("SELECT body FROM mz_fork_records WHERE owner='history' AND kind='audit' AND ordinal=11999","mz_fork_records"),
        (latest_plan_sql.as_str(),"mz_fork_records"),
        (range_plan_sql.as_str(),"mz_fork_records")
    ]{
        let explain=if D.sqlite(){"EXPLAIN QUERY PLAN"}else{"EXPLAIN"};
        let rows=sqlx::query(&format!("{explain} {stmt}")).fetch_all(&mut *tx).await?;
        let plan=rows.iter().map(|r|r.get::<String,_>(if D.sqlite(){3usize}else{0usize})).collect::<Vec<_>>().join(" ");
        eprintln!("fork plan: {plan}");
        assert!(plan.contains(key)&&!plan.contains("TEMP B-TREE")&&!plan.contains("Seq Scan")&&!plan.contains("Sort "),"{plan}");
    }
    tx.commit().await?;
    for (i, n) in [16, 32, 33].iter().enumerate() {
        let next = collect(db, 3999999999999).await?.unwrap();
        assert_eq!(next == 3999999999999, i < 2);
        let now: (i64, i64) = sqlx::query_as(sum).fetch_one(db).await?;
        assert_eq!(now, (before.0 + 12000 - n, before.1 + 12000 - n));
    }
    Ok(())
}

#[cfg(test)]
pub(super) async fn test_bytes(db: &Pool) -> ResultOf<(i64, i64, i64)> {
    let failed:i64=sqlx::query_scalar("SELECT COUNT(*) FROM thread_activations WHERE session_id='fork-parent' AND status='failed'").fetch_one(db).await?;
    assert_eq!(failed, 0, "no failed parent deliveries in the load fixture");
    let sizes = if D.sqlite() {
        "(SELECT page_count FROM pragma_page_count)*(SELECT page_size FROM pragma_page_size)"
    } else {
        "(SELECT coalesce(sum(pg_total_relation_size(oid)),0)::bigint FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind='r')"
    };
    Ok(sqlx::query_as(&format!("SELECT bytes,entries,{sizes} FROM mz_fork_records WHERE owner='!fork-account' AND kind='quota' AND ordinal=0")).fetch_one(db).await?)
}
