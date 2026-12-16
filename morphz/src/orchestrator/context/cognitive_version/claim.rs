pub(super) async fn lock_authority(tx: &mut LifeTx, p: &Verified, r: &Request<'_>) -> ResultOf<()> {
    if !D.sqlite() {
        // Revocation and changes to immutable history rotate epochs on these
        // exact rows. Hold them until the independent final authorization.
        sqlx::query("SELECT id FROM cognitive_contexts WHERE id=$1 FOR SHARE")
            .bind(&p.version.context_id)
            .fetch_one(&mut **tx)
            .await?;
        for key in std::iter::once(r.session).chain(p.sources.keys().map(String::as_str)) {
            sqlx::query("SELECT id FROM sessions WHERE id=$1 FOR SHARE")
                .bind(key)
                .fetch_one(&mut **tx)
                .await?;
        }
    }
    Ok(())
}

pub(super) async fn claim_line(
    tx: &mut LifeTx,
    p: &Verified,
    r: &Request<'_>,
    g: &rewind::Genesis,
    options: &rewind::RewindOptions,
    now: &str,
) -> ResultOf<bool> {
    let resolved_title: String = options
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or("Rewind")
        .chars()
        .take(180)
        .collect();
    let receipt = &g.receipt;
    lock_authority(tx, p, r).await?;
    let added=sqlx::query("INSERT INTO cognitive_contexts
        (id,agent_id,title,status,created_at,updated_at,seed_context_id,seed_context_version,seed_snapshot_hash,seed_projection,requested_hard_token_limit)
        SELECT $1,agent_id,$2,'active',$3,$3,id,$4,$5,$6,requested_hard_token_limit
        FROM cognitive_contexts WHERE id=$7 AND agent_id=$8 AND status='active'
        ON CONFLICT(id) DO NOTHING")
        .bind(&receipt.context_id).bind(&resolved_title).bind(now)
        .bind(i64::try_from(p.version.mind.version)?).bind(&p.version.mind_hash).bind(rewind::PROJECTION)
        .bind(&p.version.context_id).bind(&p.authority.1)
        .execute(&mut **tx).await?.rows_affected();
    if added == 0 {
        let checksum = if D.sqlite() {
            "json_extract(e.payload,'$.version_digest')"
        } else {
            "e.payload->>'version_digest'"
        };
        let q = format!(
            "SELECT 1 FROM sessions s
            JOIN cognitive_contexts c ON c.id=s.context_id AND s.agent_id=c.agent_id
            JOIN session_principal_bindings b ON b.session_id=s.id AND b.unbound_at IS NULL
            JOIN events e ON e.context_id=c.id
            WHERE s.id=$1 AND c.id=$2 AND e.id=$3 AND b.principal_id=$4
            AND s.status='active' AND c.status='active' AND c.seed_context_id=$5
            AND e.type='context_seed' AND e.topic='runtime/context_seeded'
            AND {checksum}=$6 AND c.seed_projection=$7"
        );
        if sqlx::query(&q)
            .bind(&receipt.session_id)
            .bind(&receipt.context_id)
            .bind(&g.seed.id)
            .bind(r.principal)
            .bind(&p.version.context_id)
            .bind(&p.checksum)
            .bind(rewind::PROJECTION)
            .fetch_optional(&mut **tx)
            .await?
            .is_none()
        {
            return Err("rewind command conflict or unavailable line".into());
        }
        return Ok(false);
    }
    let mount = if D.sqlite() {
        ""
    } else {
        ",mount_kind,attention_state,attention_revision"
    };
    let kind = if D.sqlite() {
        ""
    } else {
        ",'new_context_from_mind','active',0"
    };
    let q=format!("INSERT INTO sessions
        (id,agent_id,context_id,title,status,created_at,updated_at,last_activity_at,model_alias,reasoning_effort,context_sharing,permission_mode,sandbox_mode,default_target_id{mount})
        SELECT $1,agent_id,$2,$3,'active',$4,$4,$4,model_alias,reasoning_effort,'shared','request_approval','workspace-write',default_target_id{kind}
        FROM sessions WHERE id=$5 AND context_id=$6 AND status='active'
        AND model_alias IS NOT DISTINCT FROM $7 AND reasoning_effort IS NOT DISTINCT FROM $8
        AND EXISTS(SELECT 1 FROM cognitive_contexts WHERE id=$6 AND token_budget_revision=$9)");
    if sqlx::query(&q)
        .bind(&receipt.session_id)
        .bind(&receipt.context_id)
        .bind(&resolved_title)
        .bind(now)
        .bind(r.session)
        .bind(&p.version.context_id)
        .bind(&g.model)
        .bind(&g.effort)
        .bind(g.budget_revision)
        .execute(&mut **tx)
        .await?
        .rows_affected()
        != 1
    {
        return Err("source session changed".into());
    }
    if D.sqlite() {
        sqlx::query("INSERT INTO session_mounts(session_id,generation,context_id,mount_kind,mounted_at) VALUES($1,1,$2,'new_context_from_mind',$3)")
            .bind(&receipt.session_id).bind(&receipt.context_id).bind(now).execute(&mut **tx).await?;
    }
    sqlx::query(
        "INSERT INTO session_principal_bindings(session_id,principal_id,bound_at) VALUES($1,$2,$3)",
    )
    .bind(&receipt.session_id)
    .bind(r.principal)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    Ok(true)
}
