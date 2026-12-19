// Included in both native backends. Bound the physical candidate page BEFORE
// any residual visibility checks, including in an all-ineligible history.
fn evaluation_page_sql() -> String {
    let seq = D.seq();
    let seek = if D.sqlite() {
        "INDEXED BY idx_events_session_topic WHERE session_id=$1 AND topic='chat/assistant_call'
        AND rowid<$2 ORDER BY rowid DESC"
    } else {
        // A single-element ANY keeps the session sort key in the plan.
        // A plain equality lets LIMIT pick a global backward sequence
        // scan. Keep topic as equality for the full three-key seek.
        "WHERE session_id=ANY(ARRAY[$1::text]) AND topic='chat/assistant_call'
        AND sequence<$2 ORDER BY session_id,topic,sequence DESC"
    };
    format!(
        "WITH candidates AS MATERIALIZED (
        SELECT {seq} AS n,
          CASE WHEN {}<=512 THEN id END AS id,
          CASE WHEN {}<=512 THEN root_turn_id END AS input,
          CASE WHEN {}<=512 THEN activation_id END AS activation,
          substr(timestamp,1,64) AS stamp,context_id, lane_id, actor, type
        FROM events {seek} LIMIT $3),
        checked AS MATERIALIZED (
        SELECT n, input, activation, stamp, CASE WHEN context_id=$4 AND lane_id IS NULL
                AND type='agent_call' AND actor='Agent-Morphz' AND input IS NOT NULL
                AND (SELECT 1 FROM thread_activations a
                    WHERE a.id=candidates.activation AND a.session_id=$1 AND a.context_id=$4
                    AND a.root_turn_id=candidates.input AND a.initiating_principal_id=$5 LIMIT 1)=1
            THEN id END AS visible FROM candidates)
        SELECT n,visible,CASE WHEN visible IS NOT NULL THEN input END,
            CASE WHEN visible IS NOT NULL THEN activation END,
            CASE WHEN visible IS NOT NULL THEN stamp END
        FROM checked ORDER BY n DESC",
        D.bytes("id"),
        D.bytes("root_turn_id"),
        D.bytes("activation_id")
    )
}

pub(super) async fn evaluations(
    workspace: &Workspace,
    c: &mut Conn,
    o: &Owner,
    gen: &str,
    cursor: Option<&str>,
    limit: usize,
) -> ResultOf<(SnapshotPage, String)> {
    let lease = authenticated(workspace, c, o, gen)
        .await
        .map_err(|_| historical::SCOPE_ERROR)?;
    let tag = |n: i64| rewind::digest(&("evaluations/v1", o, &lease, n));
    let before = if let Some(s) = cursor {
        let (n, sig) = s.split_once(':').ok_or("invalid evaluations cursor")?;
        let n = n.parse::<i64>()?;
        if n <= 0 || tag(n)? != sig {
            return Err("wrong evaluations cursor".into());
        }
        n
    } else {
        i64::MAX
    };
    let rows = sqlx::query(&evaluation_page_sql())
        .bind(&o.session)
        .bind(before)
        .bind(i64::try_from(limit + 1)?)
        .bind(&o.context)
        .bind(&o.principal)
        .fetch_all(c)
        .await?;
    let mut items = vec![];
    let mut used = 0;
    let mut after = before;
    let mut more = false;
    for (i, row) in rows.into_iter().enumerate() {
        if i == limit {
            more = true;
            break;
        }
        let sequence: i64 = row.try_get(0)?;
        if let Some(id) = row.try_get::<Option<String>, _>(1)? {
            let item = json!({"call_event_id":id,
                "input_event_id":row.try_get::<String,_>(2)?,"activation_id":row.try_get::<String,_>(3)?,
                "timestamp":row.try_get::<String,_>(4)?,"sequence":sequence});
            used += serde_json::to_vec(&item)?.len() + 1;
            if used > 32 * 1024 {
                more = true;
                break;
            }
            items.push(item);
        }
        after = sequence;
    }
    let next_cursor = if more {
        Some(format!("{after}:{}", tag(after)?))
    } else {
        None
    };
    Ok((SnapshotPage { items, next_cursor }, lease))
}

// An activation may have several physical requests. Do not substitute its
// most recent attempt. A missing projection count cannot rule out previews.
async fn request_shape(
    c: &mut Conn,
    o: &Owner,
    activation: &str,
    attempt: &str,
    through: i64,
) -> ResultOf<serde_json::Value> {
    let seq = D.seq();
    let index = if D.sqlite() {
        "INDEXED BY idx_events_activation_topic"
    } else {
        ""
    };
    let q = format!(
        "SELECT CASE WHEN session_id=$3 AND context_id=$4 AND lane_id IS NULL
            AND actor='Runtime-Orchestrator' AND type='runtime_control'
            AND {}<=65536 THEN CAST(payload AS TEXT) END
        FROM events {index} WHERE activation_id=$1 AND topic='runtime/model_attempt_state'
        AND {seq}<$2 ORDER BY {seq} DESC LIMIT 65",
        D.bytes("payload")
    );
    let rows = sqlx::query_scalar::<_, Option<String>>(&q)
        .bind(activation)
        .bind(through)
        .bind(&o.session)
        .bind(&o.context)
        .fetch_all(c)
        .await?;
    if rows.len() == 65 {
        return Err("HISTORY_REQUEST_OVER_BUDGET".into());
    }
    let mut result = None;
    for row in rows {
        let v: serde_json::Value =
            serde_json::from_str(&row.ok_or("HISTORY_REQUEST_OVER_BUDGET")?)?;
        if v["attempt_id"] != attempt {
            continue;
        }
        if v["state"] == "queued" {
            if v["session_id"] != o.session
                || v["context_id"] != o.context
                || v["principal_id"] != o.principal
                || v["activation_id"] != activation
                || result.is_some()
            {
                return Err("HISTORY_AMBIGUOUS_REQUEST".into());
            }
            result = Some(v);
        }
    }
    Ok(result
        .ok_or("HISTORY_REQUEST_UNAVAILABLE: missing physical request evidence within bound")?)
}

pub(super) async fn capture_historical(
    workspace: &Workspace,
    c: &mut Conn,
    o: &Owner,
    id: &str,
    gen: &str,
    call: &str,
) -> ResultOf<(Frozen, [Vec<serde_json::Value>; 4])> {
    let lease = authenticated(workspace, c, o, gen)
        .await
        .map_err(|_| historical::SCOPE_ERROR)?;
    let q=format!("SELECT e.{},CASE WHEN {}<=1048576 THEN CAST(e.payload AS TEXT) END
        FROM events e WHERE e.id=$1 AND e.context_id=$2 AND e.session_id=$3 AND e.lane_id IS NULL
        AND e.actor='Agent-Morphz' AND e.topic='chat/assistant_call' AND e.type='agent_call'
        AND EXISTS(SELECT 1 FROM thread_activations a WHERE a.id=e.activation_id AND a.session_id=e.session_id
        AND a.context_id=e.context_id AND a.root_turn_id=e.root_turn_id AND a.initiating_principal_id=$4)",
        D.seq(),D.bytes("e.payload"));
    let (n, payload) = sqlx::query_as::<_, (i64, Option<String>)>(&q)
        .bind(call)
        .bind(&o.context)
        .bind(&o.session)
        .bind(&o.principal)
        .fetch_optional(&mut *c)
        .await?
        .ok_or("HISTORY_CALL_UNAVAILABLE: no authorized physical call")?;
    let p: serde_json::Value = serde_json::from_str(&payload.ok_or("HISTORY_CALL_OVER_BUDGET")?)?;
    let key = |name: &str| {
        p[name]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= MAX_KEY)
            .ok_or("HISTORY_CALL_UNAVAILABLE: missing identity")
    };
    let activation = key("activation_id")?;
    let attempt = key("model_attempt_id")?;
    let input = key("root_turn_id")?;
    let trigger = key("trigger_event_id")?;
    let seq = p["trigger_sequence"]
        .as_u64()
        .ok_or("missing trigger sequence")?;
    let view: ContextViewManifest = serde_json::from_value(p["context_view_manifest"].clone())
        .map_err(|_| "HISTORY_VIEW_UNAVAILABLE: no complete recorded view")?;
    view.validate_for_context(&o.context)?;
    if p["principal_id"] != o.principal
        || p["session_id"] != o.session
        || p["context_id"] != o.context
        || p["context_snapshot_version"] != view.mind_version
        || p["attempt_id"] != activation
        || !(call == format!("call_{attempt}")
            || (p["terminal_outcome"] == true
                && (call == format!("call_{activation}_final")
                    || call == format!("call_{activation}"))))
        || view.event_sequence_upper_bound >= u64::try_from(n)?
        || seq > view.event_sequence_upper_bound
    {
        return Err("HISTORY_CALL_MISMATCH".into());
    }

    let queued = request_shape(c, o, activation, attempt, n).await?;
    if [
        "root_turn_id",
        "trigger_event_id",
        "trigger_sequence",
        "thread_id",
        "context_snapshot_version",
    ]
    .iter()
    .any(|k| queued[*k] != p[*k])
    {
        return Err("HISTORY_REQUEST_ROUTE_MISMATCH".into());
    }
    let shape = &queued["request_shape"];
    if shape["input_signal_count"] != 1
        || trigger != input
        || !attempt.eq(activation)
        || shape["observation_count"] != view.resident_event_ids.len()
        || view.resident_event_ids.len() > MAX_LIVE
        || !view.resident_event_ids.windows(2).all(|w| w[0] < w[1])
    {
        return Err(
            "HISTORY_VIEW_INCOMPLETE: preview, merged input, retry, continuation or over budget"
                .into(),
        );
    }

    // Use the original version solely to verify the authorization generation
    // and retention window. Neither its members nor its Mind are the request.
    let client_expr = if D.sqlite() {
        "json_extract(payload,'$.client_message_id')"
    } else {
        "payload->>'client_message_id'"
    };
    let sql = format!(
        "SELECT CASE WHEN {}<={MAX_EVENT_BYTES} THEN {client_expr} END
        FROM events WHERE id=$1 AND session_id=$2 AND context_id=$3 AND {}=$4 AND lane_id IS NULL",
        D.bytes("payload"),
        D.seq()
    );
    let client = sqlx::query_scalar::<_, Option<String>>(&sql)
        .bind(input)
        .bind(&o.session)
        .bind(&o.context)
        .bind(i64::try_from(seq)?)
        .fetch_optional(&mut *c)
        .await?
        .flatten()
        .ok_or("HISTORY_INPUT_UNAVAILABLE")?;
    let request = Request {
        session: &o.session,
        principal: &o.principal,
        client: &client,
        event: input,
        generation: LIFE,
    };
    let auth = permit(workspace, c, &request, Utc::now()).await?;
    let (original, _) = load_point(c, &request, &auth).await?;
    let mut cut = original.cut;
    if cut.binding != lease || cut.revision > view.mind_version {
        return Err("HISTORY_ANCHOR_MISMATCH".into());
    }

    cut.visibility = view.event_visibility_snapshot.clone().unwrap_or_default();
    if cut.visibility.is_empty() != D.sqlite() || cut.visibility.len() > MAX_ANCHOR_BYTES {
        return Err("HISTORY_MISSING_VISIBILITY".into());
    }
    cut.revision = view.mind_version;
    let mut budget = Budget {
        generation: Some(gen.to_string()),
        ..Default::default()
    };
    if cut.revision > 0 {
        let revision = i64::try_from(cut.revision)?;
        let heads = sqlx::query_as::<_, (i64, i64, String)>(&schema::independent_page(D))
            .bind(&o.context)
            .bind(revision - 1)
            .bind(revision)
            .fetch_all(&mut *c)
            .await?;
        let [(_, head_n, head)] = heads.as_slice() else {
            return Err("HISTORY_MIND_AMBIGUOUS".into());
        };
        let head_event = event(workspace, c, &cut, head, &mut budget)
            .await?
            .ok_or("HISTORY_MIND_HEAD_MISSING")?;
        if *head_n > i64::try_from(view.event_sequence_upper_bound)?
            || head_event.sequence != Some((*head_n).try_into()?)
            || head_event.payload.get("after_version") != Some(&json!(cut.revision))
        {
            return Err("HISTORY_MIND_HEAD_MISMATCH".into());
        }
        cut.head = Some(head.clone());
        cut.hash = Some(
            head_event
                .payload
                .get("after_hash")
                .and_then(|v| v.as_str())
                .ok_or("missing Mind hash")?
                .to_owned(),
        );
        cut.base_id=sqlx::query_scalar("SELECT id FROM mind_snapshots WHERE context_id=$1 AND revision<=$2 ORDER BY revision DESC LIMIT 1")
            .bind(&o.context).bind(revision).fetch_optional(&mut *c).await?;
    }
    let (mut state, _) = mind(workspace, c, &cut, &mut budget).await?;
    let mut live = BTreeMap::new();
    let mut input_digest = None;
    for item in &view.resident_event_ids {
        let e = event(workspace, c, &cut, item, &mut budget)
            .await?
            .ok_or("HISTORY_OBSERVATION_UNAVAILABLE")?;
        let at = e.sequence.ok_or("missing sequence")?;
        if event_session(&e) != Some(o.session.as_str())
            || at > view.event_sequence_upper_bound
            || at > seq
            || !is_observation(&e)
            || state.retired.contains(item)
            || live.insert(i64::try_from(at)?, item.clone()).is_some()
        {
            return Err("HISTORY_INBOX_MISMATCH: outside input or session boundary".into());
        }
        historical::visible_text(&e)?;
        if item == input && at == seq {
            input_digest = Some(rewind::digest(&historical::input_text(&e)?)?);
        }
    }
    let input_digest = input_digest.ok_or("HISTORY_ORIGINAL_INPUT_NOT_VISIBLE")?;
    let edges = state.relations.len();
    let sources = |m: &MindState| m.frames.iter().map(|f| f.sources.len()).sum::<usize>();
    let references = sources(&state);
    historical::visible_mind(&mut state, &live, Some(&view))?;
    let mut differences = vec![
        "sealed_system_and_local_tools".into(),
        "no_personalization_scheduler_or_provider_history".into(),
        "branch_local_references_and_text_not_wire_replay".into(),
        "no_retired_history_or_checkpoints".into(),
    ];
    if edges != state.relations.len() || references != sources(&state) {
        differences.push("nonresident_edges_or_sources_omitted".into());
    }
    let evaluation = EvaluationBoundary {
        call_event_id: call.into(),
        model_attempt_id: attempt.into(),
        input_event_id: input.into(),
        input_sequence: seq,
        trigger_event_id: trigger.into(),
        trigger_sequence: seq,
        input_digest,
        projection: "sealed_text_v1".into(),
        differences,
    };
    cut.client = rewind::digest(&evaluation)?;
    cut.input = id.into();
    cut.members = live.len() as i64;
    cut.through = i64::try_from(view.event_sequence_upper_bound)?;
    cut.format = 5; // older binaries must never treat historical handles as writable
    let dir = snapshot::directory(&state, &live);
    if serde_json::to_vec(&live)?.len() > MAX_PACK
        || serde_json::to_vec(&cut)?.len() > MAX_ANCHOR_BYTES
    {
        return Err("HISTORY_MANIFEST_OVER_BUDGET".into());
    }
    let body = serde_json::to_string(&Point { cut, live })?;
    let info = CognitiveSnapshotRef {
        snapshot_id: id.into(),
        mind_version: view.mind_version,
        event_watermark: view.event_sequence_upper_bound,
        manifest_digest: rewind::digest(&body)?,
        expires_at: Utc::now() + chrono::Duration::hours(24),
        evaluation: Some(evaluation),
    };
    Ok((
        Frozen {
            owner: o.clone(),
            binding: lease,
            counts: dir.each_ref().map(Vec::len),
            info,
            body,
            sources: budget.sources,
        },
        dir,
    ))
}
