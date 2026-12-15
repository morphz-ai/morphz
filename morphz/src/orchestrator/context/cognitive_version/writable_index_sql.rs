use super::writable_index as lexical;
use crate::memory::{RecallDocumentSearchRequest, RecallSearchCandidate};
#[derive(Serialize, Deserialize)]
struct IndexRoot {
    root: Root,
    // An unreachable page is dropped on the next update, without
    // enumerating any historical revision or scanning the shared store.
    pins: Vec<String>,
    hash: String,
}
impl IndexRoot {
    fn check(&self, context: &str, kind: &str) -> ResultOf<()> {
        self.root.verify(context, kind)?;
        if self.pins.len() > 5000 || self.hash != rewind::digest(&(&self.root.seal, &self.pins))? {
            return Err("invalid lexical pins".into());
        }
        Ok(())
    }
}
fn index_id(context: &str, kind: &str) -> String {
    format!("!lex:{context}:{kind}")
}
async fn read_index(c: &mut Conn, ctx: &str, kind: &str) -> ResultOf<IndexRoot> {
    let q="SELECT body FROM mz_fork_records WHERE owner=$1 AND kind='directory' AND ordinal=0 AND context_id=$2 AND expires_at=9223372036854775807";
    let body: String = sqlx::query_scalar(q)
        .bind(index_id(ctx, kind))
        .bind(ctx)
        .fetch_one(c)
        .await?;
    let root: IndexRoot = serde_json::from_str(&body)?;
    root.check(ctx, kind)?;
    Ok(root)
}
async fn publish_index(
    c: &mut Conn,
    ctx: &str,
    kind: &str,
    built: &lexical::Built,
    initial: bool,
) -> ResultOf<()> {
    let old = if initial {
        None
    } else {
        Some(read_index(c, ctx, kind).await?)
    };
    let prev = old
        .as_ref()
        .map(|r| r.pins.iter().cloned().collect::<BTreeSet<_>>())
        .unwrap_or_default();
    let pins = built.pack.blocks.keys().cloned().collect::<Vec<_>>();
    let old_size = old
        .as_ref()
        .map(|v| serde_json::to_string(v).map(|s| s.len()))
        .transpose()?
        .unwrap_or_default();
    let hash = rewind::digest(&(&built.pointer.seal, &pins))?;
    let root = IndexRoot {
        root: built.pointer.clone(),
        pins,
        hash,
    };
    root.check(ctx, kind)?;
    if old.as_ref().is_some_and(|v| v.hash == root.hash) {
        return Ok(());
    }
    let next = root.pins.iter().cloned().collect::<BTreeSet<_>>();
    let delta = Pack {
        blocks: built
            .pack
            .blocks
            .iter()
            .filter(|(k, _)| !prev.contains(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    };
    pin_pages(c, ctx, &delta, false).await?;
    let data = serde_json::to_string(&root)?;
    quota(c, data.len() as i64 - old_size as i64, i64::from(initial)).await?;
    let q="INSERT INTO mz_fork_records(owner,kind,ordinal,context_id,session_id,principal_id,expires_at,body,checksum,bytes)
        VALUES($1,'directory',0,$2,'','',9223372036854775807,$3,$4,$5)
        ON CONFLICT(owner,kind,ordinal) DO UPDATE SET body=excluded.body,checksum=excluded.checksum,bytes=excluded.bytes";
    sqlx::query(q)
        .bind(index_id(ctx, kind))
        .bind(ctx)
        .bind(&data)
        .bind(&root.hash)
        .bind(data.len() as i64)
        .execute(&mut *c)
        .await?;
    let stale = prev.difference(&next).cloned().collect::<Vec<_>>();
    release_pins(c, ctx, &stale).await?;
    Ok(())
}

async fn index_block<T: serde::de::DeserializeOwned>(
    c: &mut Conn,
    ctx: &str,
    m: &Manifest,
) -> ResultOf<T> {
    if m.pages.len() > 256 || m.bytes > 16 * 1024 * 1024 {
        return Err("lexical manifest budget".into());
    }
    m.value(&read_pages(c, ctx, m).await?)
}
async fn index_matches(
    c: &mut Conn,
    request: &RecallDocumentSearchRequest,
    terms: &[String],
    query: &str,
    kind: &str,
    dir: &lexical::Directory,
) -> ResultOf<Vec<lexical::Indexed>> {
    let ctx = &request.context_id;
    let mut wanted = BTreeSet::new();
    if query.len() > 4096 || terms.len() > 128 || dir.count > 4864 {
        return Err("lexical query budget".into());
    }
    if kind == "event" {
        if lexical::inherited_event(ctx, query) {
            wanted.insert(query.rsplit('_').next().unwrap_or_default().to_owned());
        }
    } else if !query.is_empty() {
        wanted.insert(query.to_owned());
    }
    if query.is_empty() && kind == "event" {
        wanted.extend((0..dir.count).map(|i| i.to_string()))
    } else {
        let mut keys = BTreeMap::<usize, BTreeSet<String>>::new();
        for t in terms {
            keys.entry(lexical::bucket(t))
                .or_default()
                .insert(lexical::term_key(t));
        }
        for (n, keys) in keys {
            if let Some(m) = dir.shards.get(&n) {
                let mut shard: lexical::Entries = index_block(c, ctx, m).await?;
                for k in keys {
                    if let Some(hits) = shard.remove(&k) {
                        wanted.extend(hits)
                    }
                }
            }
        }
    }
    let excluded = request.excluded_frame_ids.iter().collect::<HashSet<_>>();
    let mut matches = Vec::new();
    for n in wanted
        .iter()
        .map(|s| lexical::bucket(s))
        .collect::<BTreeSet<_>>()
    {
        if let Some(m) = dir.docs.get(&n) {
            let entries: Vec<lexical::Indexed> = index_block(c, ctx, m).await?;
            matches.extend(entries.into_iter().filter(|d| {
                wanted.contains(&d.id)
                    && (kind == "event"
                        || (!excluded.contains(&d.id)
                            && request.through_mind_version.is_none_or(|v| d.sequence <= v)
                            && request.before_sequence.is_none_or(|v| d.sequence < v)))
            }));
        }
    }
    Ok(matches)
}

async fn local_observations(
    c: &mut Conn,
    r: &RecallDocumentSearchRequest,
    docs: Vec<lexical::Indexed>,
) -> ResultOf<Vec<(lexical::Indexed, Option<Event>)>> {
    let ctx = &r.context_id;
    let suffix = ctx
        .strip_prefix("delegate-context-")
        .ok_or("missing local route")?;
    let mut selected = docs
        .into_iter()
        .map(|d| (format!("fork_event_{suffix}_{}", d.id), d))
        .collect::<BTreeMap<_, _>>();
    for id in &r.excluded_event_ids {
        selected.remove(id);
    }
    if selected.is_empty() {
        return Ok(vec![]);
    }
    if selected.len() > 768 {
        return Err("fork recall observation budget".into());
    }
    let visible = if D.sqlite() {
        "$7 IS NULL"
    } else {
        "(CAST($7 AS TEXT) IS NULL OR (e.append_xid<>'0'::xid8 AND pg_visible_in_snapshot(e.append_xid,CAST(CAST($7 AS text) AS pg_snapshot))))"
    };
    let seq = D.seq();
    let join = if D.sqlite() {
        "json_each($1) k CROSS JOIN events e ON e.id=k.value".to_owned()
    } else {
        format!("jsonb_array_elements_text(CAST($1 AS jsonb)) k(id) CROSS JOIN LATERAL
        (SELECT id,{seq},timestamp,context_id,topic,actor,append_xid FROM events WHERE id=k.id OFFSET 0) e")
    };
    let q=format!("SELECT e.id,e.{seq},e.timestamp FROM {join}
        WHERE e.context_id=$2 AND e.topic='context/projected_observation' AND e.actor='System-ContextProjection'
        AND e.{seq}<$3 AND e.{seq}<=$4 AND e.timestamp>=$5 AND e.timestamp<$6 AND {visible}
        ORDER BY e.{seq} DESC LIMIT 768");
    let time = |t: DateTime<Utc>| t.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let obs = sqlx::query_as::<_, (String, i64, String)>(&q)
        .bind(serde_json::to_string(&selected.keys().collect::<Vec<_>>())?)
        .bind(ctx)
        .bind(
            r.before_sequence
                .map(i64::try_from)
                .transpose()?
                .unwrap_or(i64::MAX),
        )
        .bind(
            r.through_sequence
                .map(i64::try_from)
                .transpose()?
                .unwrap_or(i64::MAX),
        )
        .bind(r.start_time.map(time).unwrap_or_default())
        .bind(r.end_time.map(time).unwrap_or_else(|| "Z".to_owned()))
        .bind(r.event_visibility_snapshot.as_deref())
        .fetch_all(c)
        .await?;
    let mut out = vec![];
    for (id, n, t) in obs {
        let d = selected.remove(&id).ok_or("invalid fork event hit")?;
        let mut e = Event::new(
            id,
            "System-ContextProjection".into(),
            crate::event::TYPE_AGENT_CALL.into(),
            "context/projected_observation".into(),
            Default::default(),
        );
        e.timestamp = t.parse()?;
        e.sequence = Some(n.try_into()?);
        out.push((d, Some(e)));
    }
    Ok(out)
}

pub(crate) async fn branch_candidates(
    pool: &Pool,
    r: &RecallDocumentSearchRequest,
    terms: &[String],
    phrase: bool,
    query: &str,
    limit: usize,
) -> ResultOf<Vec<RecallSearchCandidate>> {
    let ctx = &r.context_id;
    let mut tx = begin_read(pool).await?;
    let ev = read_index(&mut tx, ctx, "event").await?;
    let ed = index_block::<lexical::Directory>(&mut tx, ctx, &ev.root.data).await?;
    let fr = read_index(&mut tx, ctx, "frame").await?;
    let fd = index_block::<lexical::Directory>(&mut tx, ctx, &fr.root.data).await?;
    let mut observations = index_matches(&mut tx, r, terms, query, "event", &ed).await?;
    for doc in &mut observations {
        doc.retired = fd.retired_inbox.contains(&doc.id.parse::<u16>()?);
    }
    let mut selected = local_observations(&mut tx, r, observations).await?;
    if r.start_time.is_none() && r.end_time.is_none() && !query.is_empty() {
        selected.extend(
            index_matches(&mut tx, r, terms, query, "frame", &fd)
                .await?
                .into_iter()
                .map(|d| (d, None)),
        );
    }
    let order = |(doc, ev): &(lexical::Indexed, Option<Event>)| {
        let id = ev.as_ref().map_or(&doc.id, |e| &e.id);
        (
            id != query,
            std::cmp::Reverse(ev.as_ref().and_then(|e| e.sequence).unwrap_or(doc.sequence)),
            id.clone(),
        )
    };
    selected.sort_by_key(order);
    let mut remaining = 16usize * 1024 * 1024;
    let mut out = vec![];
    if limit == 0 {
        return Ok(vec![]);
    }
    let mut cache = BTreeMap::<String, Vec<(String, String)>>::new();
    let mut seen = BTreeSet::new();
    'batches: for chunk in selected.chunks(8) {
        let mut pages = BTreeSet::new();
        let mut bytes = 0;
        for (doc, _) in chunk {
            if doc.text.pages.is_empty() || doc.text.pages.len() > 256 {
                return Err("fork lexical manifest budget".into());
            }
            let key = rewind::digest(&doc.text)?;
            if seen.insert(key) {
                remaining = remaining
                    .checked_sub(doc.text.bytes)
                    .ok_or("fork lexical read budget")?;
                bytes += doc.text.bytes;
                pages.extend(doc.text.pages.iter().cloned());
            }
        }
        let blocks = read_pages(
            &mut tx,
            ctx,
            &Manifest {
                scope: String::new(),
                pages: pages.into_iter().collect(),
                bytes,
            },
        )
        .await?;
        for (d, e) in chunk {
            let key = rewind::digest(&d.text)?;
            let group = match cache.entry(key) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    let docs: Vec<(String, String)> = d.text.value(&blocks)?;
                    if docs.len() > 32 {
                        return Err("invalid fork search batch".into());
                    }
                    entry.insert(docs)
                }
            };
            let text = group
                .get(d.slot)
                .cloned()
                .ok_or("missing fork search entry")?;
            if let Some(hit) = lexical::candidate(d, e.as_ref(), text, terms, phrase, query) {
                out.push(hit);
                if out.len() == limit {
                    break 'batches;
                }
            }
        }
    }
    tx.commit().await?;
    Ok(out)
}
pub(crate) async fn branch_counts(pool: &Pool, ctx: &str) -> ResultOf<(u64, u64)> {
    let mut tx = begin_read(pool).await?;
    let mut counts = vec![];
    for kind in ["event", "frame"] {
        let r = read_index(&mut tx, ctx, kind).await?;
        let d: lexical::Directory = index_block(&mut tx, ctx, &r.root.data).await?;
        counts.push(d.count as u64)
    }
    tx.commit().await?;
    Ok((counts[0], counts[1]))
}
