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

// An activation may contain many retries. Both backends index the exact
// (session, root, physical attempt); unrelated attempts never spend this budget.
fn request_shape_sql() -> String {
    let (index, attempt, state) = if D.sqlite() {
        (
            "INDEXED BY idx_events_session_root_attempt",
            "json_extract(payload,'$.attempt_id')",
            "json_extract(payload,'$.state')",
        )
    } else {
        ("", "payload->>'attempt_id'", "payload->>'state'")
    };
    let bytes = D.bytes("payload");
    let seq = D.seq();
    format!(
        "SELECT CASE WHEN {bytes}<=65536 THEN CAST(payload AS TEXT) END
        FROM events {index} WHERE session_id=$1 AND root_turn_id=$2 AND {attempt}=$3
        AND {seq}<$4 AND context_id=$5 AND activation_id=$6 AND lane_id IS NULL
        AND topic='runtime/model_attempt_state' AND actor='Runtime-Orchestrator'
        AND type='runtime_control' AND CASE WHEN {bytes}<=65536 THEN {state}='queued' ELSE TRUE END
        ORDER BY {seq} DESC LIMIT 2"
    )
}

async fn request_shape(
    c: &mut Conn,
    o: &Owner,
    input: &str,
    activation: &str,
    attempt: &str,
    through: i64,
) -> ResultOf<serde_json::Value> {
    let rows = sqlx::query_scalar::<_, Option<String>>(&request_shape_sql())
        .bind(&o.session)
        .bind(input)
        .bind(attempt)
        .bind(through)
        .bind(&o.context)
        .bind(activation)
        .fetch_all(c)
        .await?;
    let body = match rows.as_slice() {
        [] => return Err("HISTORY_REQUEST_UNAVAILABLE: missing physical request evidence".into()),
        [Some(body)] => body,
        [None] => return Err("HISTORY_REQUEST_OVER_BUDGET".into()),
        _ => return Err("HISTORY_AMBIGUOUS_REQUEST".into()),
    };
    let v: serde_json::Value = serde_json::from_str(body)?;
    if v["session_id"] != o.session
        || v["context_id"] != o.context
        || v["principal_id"] != o.principal
        || v["activation_id"] != activation
        || v["attempt_id"] != attempt
        || v["state"] != "queued"
    {
        return Err("HISTORY_REQUEST_ROUTE_MISMATCH".into());
    }
    Ok(v)
}

fn admission_sql() -> String {
    let client_expr = if D.sqlite() {
        "json_extract(payload,'$.client_message_id')"
    } else {
        "payload->>'client_message_id'"
    };
    format!(
        "SELECT {},CASE WHEN {}<={MAX_EVENT_BYTES} THEN {client_expr} END
        FROM events WHERE id=$1 AND session_id=$2 AND context_id=$3 AND lane_id IS NULL
        AND topic='chat/user_message'",
        D.seq(),
        D.bytes("payload")
    )
}

// Resolve by the accepted message itself, not by an activation's latest call.
// The owner/retention/generation checks are the same as for Cognitive Rewind.
async fn admission(
    workspace: &Workspace,
    c: &mut Conn,
    o: &Owner,
    input: &str,
    lease: &str,
) -> ResultOf<(Point, u64)> {
    let sql = admission_sql();
    let (seq, client) = sqlx::query_as::<_, (i64, Option<String>)>(&sql)
        .bind(input)
        .bind(&o.session)
        .bind(&o.context)
        .fetch_optional(&mut *c)
        .await?
        .ok_or("HISTORY_INPUT_UNAVAILABLE")?;
    let request = Request {
        session: &o.session,
        principal: &o.principal,
        client: &client.ok_or("HISTORY_INPUT_UNAVAILABLE: missing or oversized receipt")?,
        event: input,
        generation: LIFE,
    };
    let auth = permit(workspace, c, &request, Utc::now()).await?;
    let (point, _) = load_point(c, &request, &auth).await?;
    if point.cut.binding != lease || seq <= 0 || point.live.keys().any(|n| *n >= seq || *n <= 0) {
        return Err("HISTORY_ANCHOR_MISMATCH".into());
    }
    Ok((point, seq.try_into()?))
}

// The receipt does not yet exist in the pre-admission PostgreSQL snapshot.
// Only this exact, authorized event is read in the newer visibility window.
async fn pending_event(
    workspace: &Workspace,
    c: &mut Conn,
    cut: &Cut,
    input: &str,
    seq: u64,
    budget: &mut Budget,
) -> ResultOf<Event> {
    let mut current = cut.clone();
    if !D.sqlite() {
        current.visibility = sqlx::query_scalar("SELECT pg_current_snapshot()::text")
            .fetch_one(&mut *c)
            .await?;
    }
    let e = event(workspace, c, &current, input, budget)
        .await?
        .ok_or("HISTORY_INPUT_UNAVAILABLE")?;
    if e.sequence != Some(seq)
        || event_session(&e) != Some(&cut.session)
        || event_principal(&e) != Some(&cut.principal)
    {
        return Err("HISTORY_INPUT_MISMATCH".into());
    }
    Ok(e)
}

async fn check_legacy_signals(
    c: &mut Conn,
    activation: &str,
    trigger: &str,
    members: &BTreeSet<String>,
    count: u64,
) -> ResultOf<()> {
    let q = format!(
        "SELECT CASE WHEN {}<={MAX_KEY} THEN s.event_id END
        FROM activation_signals a JOIN thread_signals s ON s.id=a.signal_id
        WHERE a.activation_id=$1 ORDER BY a.ordinal LIMIT $2",
        D.bytes("s.event_id")
    );
    let signals = sqlx::query_scalar::<_, Option<String>>(&q)
        .bind(activation)
        .bind(i64::try_from(count)? + 1)
        .fetch_all(c)
        .await?;
    if signals.len() as u64 != count
        || signals.iter().any(|v| {
            v.as_ref()
                .is_none_or(|id| id != trigger && !members.contains(id))
        })
    {
        return Err(
            "HISTORY_SIGNAL_SET_UNAVAILABLE: use before_input for the original message".into(),
        );
    }
    Ok(())
}

pub(super) async fn capture_historical(
    workspace: &Workspace,
    c: &mut Conn,
    o: &Owner,
    id: &str,
    gen: &str,
    anchor: historical::Anchor<'_>,
) -> ResultOf<(Frozen, [Vec<serde_json::Value>; 4])> {
    let lease = authenticated(workspace, c, o, gen)
        .await
        .map_err(|_| historical::SCOPE_ERROR)?;
    let call = match anchor {
        historical::Anchor::Evaluation(call) => call,
        historical::Anchor::Input(input) => {
            let (point, seq) = admission(workspace, c, o, input, &lease).await?;
            let mut budget = Budget {
                generation: Some(gen.to_owned()),
                ..Default::default()
            };
            let (state, _) = mind(workspace, c, &point.cut, &mut budget).await?;
            for (at, item) in &point.live {
                let e = event(workspace, c, &point.cut, item, &mut budget)
                    .await?
                    .ok_or("HISTORY_OBSERVATION_UNAVAILABLE")?;
                if e.sequence != Some((*at).try_into()?)
                    || event_session(&e) != Some(o.session.as_str())
                    || !is_observation(&e)
                    || state.retired.contains(item)
                {
                    return Err("HISTORY_INBOX_MISMATCH: invalid admission member".into());
                }
                historical::visible_text(&e)?;
            }
            let pending = pending_event(workspace, c, &point.cut, input, seq, &mut budget).await?;
            let original = historical::Original::from_event(None, &pending)?;
            let evaluation = EvaluationBoundary {
                call_event_id: String::new(),
                model_attempt_id: String::new(),
                input_event_id: input.to_owned(),
                input_sequence: seq,
                trigger_event_id: input.to_owned(),
                trigger_sequence: seq,
                input_digest: rewind::digest(&original.text)?,
                projection: "before_input_text_v1".into(),
                differences: vec!["pre_admission_not_evaluation".into()],
            };
            return freeze_history(o, id, point, state, budget, evaluation, None);
        }
    };
    let q=format!("SELECT e.{},{}
        FROM events e WHERE e.id=$1 AND e.context_id=$2 AND e.session_id=$3 AND e.lane_id IS NULL
        AND e.actor='Agent-Morphz' AND e.topic='chat/assistant_call' AND e.type='agent_call'
        AND EXISTS(SELECT 1 FROM thread_activations a WHERE a.id=e.activation_id AND a.session_id=e.session_id
        AND a.context_id=e.context_id AND a.root_turn_id=e.root_turn_id AND a.initiating_principal_id=$4)",
        D.seq(),schema::call_payload(D, 1024 * 1024));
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

    let queued = request_shape(c, o, input, activation, attempt, n).await?;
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
    let evidence = shape
        .get("history")
        .map(|value| serde_json::from_value::<historical::Evidence>(value.clone()))
        .transpose()
        .map_err(|_| "HISTORY_VIEW_INCOMPLETE: missing bounded membership evidence")?;
    let mut members = view
        .resident_event_ids
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>();
    let mut expected = members.len();
    if let Some(proof) = &evidence {
        if proof.previews.contains_key(input) {
            return Err(
                "HISTORY_ORIGINAL_INPUT_NOT_VISIBLE: preview only; use before_input".into(),
            );
        }
        for id in proof.previews.keys() {
            if !members.insert(id.clone()) {
                return Err("HISTORY_VIEW_INCOMPLETE: ambiguous preview".into());
            }
        }
        if !proof.routed.is_subset(&members) {
            return Err("HISTORY_VIEW_INCOMPLETE: missing routed member".into());
        }
        expected = members.len() - proof.routed.len();
    }
    if shape["observation_count"] != expected
        || members.len() > MAX_LIVE
        || !view.resident_event_ids.windows(2).all(|w| w[0] < w[1])
    {
        return Err("HISTORY_VIEW_INCOMPLETE: missing observation or preview evidence; use before_input to replay the message".into());
    }
    // Signals are execution wakeups, not extra user messages. An older
    // merged request is recoverable when all its inputs are accounted for.
    let count = shape["input_signal_count"]
        .as_u64()
        .ok_or("HISTORY_SIGNAL_COUNT_MISSING")?;
    if count > MAX_LIVE as u64 {
        return Err("HISTORY_SIGNAL_BUDGET".into());
    }
    if let Some(proof) = &evidence {
        if proof.signals.len() as u64 != count
            || proof
                .signals
                .iter()
                .any(|s| s != trigger && !members.contains(s))
        {
            return Err("HISTORY_SIGNAL_SET_UNAVAILABLE".into());
        }
    } else if count > 1 {
        check_legacy_signals(c, activation, trigger, &members, count).await?;
    }
    // Match the exact queued attempt to the committed view, not to the
    // activation's name. A retry is another physical request, not a gap.
    let (point, input_seq) = admission(workspace, c, o, input, &lease).await?;
    let mut cut = point.cut;
    if cut.revision > view.mind_version
        || input_seq > seq
        || (trigger == input) != (input_seq == seq)
    {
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
    if trigger != input {
        let e = event(workspace, c, &cut, trigger, &mut budget)
            .await?
            .ok_or("HISTORY_TRIGGER_UNAVAILABLE")?;
        if e.sequence != Some(seq)
            || event_session(&e) != Some(o.session.as_str())
            || e.payload
                .get("root_turn_id")
                .and_then(serde_json::Value::as_str)
                != Some(input)
            || e.payload.get("thread_id") != Some(&p["thread_id"])
            || !((e.event_type == TYPE_TOOL_OUTPUT && e.topic == "chat/tool_output")
                || (e.event_type == "runtime_control"
                    && e.actor == "Runtime-ActionScheduler"
                    && e.topic == "runtime/action_group_settled"))
        {
            return Err("HISTORY_TRIGGER_MISMATCH".into());
        }
    }
    let (state, _) = mind(workspace, c, &cut, &mut budget).await?;
    let mut live = BTreeMap::new();
    let mut input_digest = None;
    for item in &members {
        let mut e = event(workspace, c, &cut, item, &mut budget)
            .await?
            .ok_or("HISTORY_OBSERVATION_UNAVAILABLE")?;
        let at = e.sequence.ok_or("missing sequence")?;
        if at > view.event_sequence_upper_bound
            || !is_observation(&e)
            || state.retired.contains(item)
            || live.insert(i64::try_from(at)?, item.clone()).is_some()
        {
            return Err("HISTORY_INBOX_MISMATCH: outside recorded view".into());
        }
        historical::project_observation(&mut e, evidence.as_ref())?;
        historical::visible_text(&e)?;
        if item == input && at == input_seq && event_session(&e) == Some(o.session.as_str()) {
            input_digest = Some(rewind::digest(&historical::input_text(&e)?)?);
        }
    }
    let input_digest = input_digest.ok_or("HISTORY_ORIGINAL_INPUT_NOT_VISIBLE")?;
    let evaluation = EvaluationBoundary {
        call_event_id: call.into(),
        model_attempt_id: attempt.into(),
        input_event_id: input.into(),
        input_sequence: input_seq,
        trigger_event_id: trigger.into(),
        trigger_sequence: seq,
        input_digest,
        projection: if trigger == input {
            "sealed_text_v1"
        } else {
            "continuation_text_v1"
        }
        .into(),
        differences: if trigger == input {
            vec![]
        } else {
            vec!["resident_state_without_provider_continuation".into()]
        },
    };
    freeze_history(
        o,
        id,
        Point {
            cut,
            live,
            evidence,
        },
        state,
        budget,
        evaluation,
        Some(&view),
    )
}

fn freeze_history(
    o: &Owner,
    id: &str,
    point: Point,
    mut state: MindState,
    budget: Budget,
    mut evaluation: EvaluationBoundary,
    view: Option<&ContextViewManifest>,
) -> ResultOf<(Frozen, [Vec<serde_json::Value>; 4])> {
    let Point {
        mut cut,
        live,
        evidence,
    } = point;
    let revision = cut.revision;
    let lease = cut.binding.clone();
    let watermark = view.map_or(evaluation.input_sequence.saturating_sub(1), |v| {
        v.event_sequence_upper_bound
    });
    let edges = state.relations.len();
    let sources = |m: &MindState| m.frames.iter().map(|f| f.sources.len()).sum::<usize>();
    let references = sources(&state);
    historical::visible_mind(&mut state, &live, view)?;
    evaluation.differences.extend([
        "sealed_system_and_local_tools".to_owned(),
        "no_personalization_scheduler_or_provider_history".into(),
        "branch_local_references_and_text_not_wire_replay".into(),
        "no_retired_history_or_checkpoints".into(),
    ]);
    if edges != state.relations.len() || references != sources(&state) {
        evaluation
            .differences
            .push("nonresident_edges_or_sources_omitted".into());
    }
    cut.client = rewind::digest(&evaluation)?;
    cut.input = id.into();
    cut.members = live.len() as i64;
    cut.through = i64::try_from(watermark)?;
    cut.format = 5; // older binaries must never treat historical handles as writable
    let dir = snapshot::directory(&state, &live);
    if serde_json::to_vec(&live)?.len() > MAX_PACK
        || serde_json::to_vec(&cut)?.len() > MAX_ANCHOR_BYTES
    {
        return Err("HISTORY_MANIFEST_OVER_BUDGET".into());
    }
    let body = serde_json::to_string(&Point {
        cut,
        live,
        evidence,
    })?;
    if body.len() > LIMIT {
        return Err("HISTORY_MANIFEST_OVER_BUDGET".into());
    }
    let info = CognitiveSnapshotRef {
        snapshot_id: id.into(),
        mind_version: revision,
        event_watermark: watermark,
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
