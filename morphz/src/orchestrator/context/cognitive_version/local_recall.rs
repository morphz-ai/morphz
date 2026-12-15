//! A branch-local projection. No handle to Runtime, SQL, or the source
//! context is available to this resolver. Build once per private revision.
use super::fork::{local_observation, Projection};
use super::rewind::digest;
use super::*;
use crate::memory::normalize_recall_text as normalize;
use serde_json::Value;
#[derive(Deserialize, Serialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Lookup {
    id: Option<String>,
    event_id: Option<String>,
    frame_id: Option<String>,
    query: Option<String>,
    json_pointer: Option<String>,
    start_time: Option<DateTime<Utc>>,
    end_time: Option<DateTime<Utc>>,
    offset: Option<usize>,
    limit: Option<usize>,
    depth: Option<usize>,
    direction: Option<FrameRecallDirection>,
    include_bodies: Option<bool>,
    include_events: Option<bool>,
    max_nodes: Option<usize>,
    cursor: Option<String>,
}
pub(super) fn schema() -> Value {
    let s = json!({"type":"string"});
    json!({"id":s,"frame_id":s,"event_id":s,"query":s,"json_pointer":s,
        "start_time":s,"end_time":s,"cursor":s,
        "offset":{"type":"integer","minimum":0},"limit":{"type":"integer","minimum":1},
        "depth":{"type":"integer","minimum":0,"maximum":4},
        "direction":{"type":"string","enum":["ancestors","descendants","both"]},
        "include_bodies":{"type":"boolean"},"include_events":{"type":"boolean"},
        "max_nodes":{"type":"integer","minimum":1,"maximum":128}})
}
struct Doc {
    id: String,
    normalized: String,
    timestamp: Option<DateTime<Utc>>,
    retired: bool,
    parents: Vec<(usize, String)>,
    children: Vec<(usize, String)>,
}
pub(super) struct Index {
    version: u64,
    docs: Vec<Doc>,
    ids: HashMap<String, usize>,
    by_time: BTreeMap<(DateTime<Utc>, usize), usize>,
}
impl Index {
    pub(super) fn build(p: &Projection) -> ResultOf<Self> {
        let mut index = Self {
            version: p.mind.version,
            docs: vec![],
            ids: HashMap::new(),
            by_time: BTreeMap::new(),
        };
        let mut add = |id: String, text: &str, time| -> ResultOf<()> {
            let ordinal = index.docs.len();
            if index.ids.insert(id.clone(), ordinal).is_some() {
                return Err("ambiguous local reference".into());
            }
            if let Some(at) = time {
                index.by_time.insert((at, ordinal), ordinal);
            }
            index.docs.push(Doc {
                retired: p.mind.retired.contains(&id),
                id,
                normalized: normalize(text),
                timestamp: time,
                parents: vec![],
                children: vec![],
            });
            Ok(())
        };
        for f in &p.mind.frames {
            add(f.id.clone(), &f.body, None)?;
        }
        for (n, e) in p.inbox.iter().enumerate() {
            add(local_observation(n), &e.text, e.timestamp)?;
        }
        for (n, text) in p.simulated.iter().enumerate() {
            add(local_observation(n + p.inbox.len()), text, None)?;
        }
        let mut connect = |from: &str, to: &str, kind: &str| {
            if let (Some(&i), Some(&j)) = (index.ids.get(from), index.ids.get(to)) {
                index.docs[i].parents.push((j, kind.to_owned()));
                index.docs[j].children.push((i, kind.to_owned()));
            }
        };
        for f in &p.mind.frames {
            for source in &f.sources {
                connect(&f.id, source, "source");
            }
        }
        for r in &p.mind.relations {
            connect(&r.subject, &r.object, &r.relation);
        }
        Ok(index)
    }
    fn render(&self, p: &Projection, i: usize, body: bool) -> Value {
        let doc = &self.docs[i];
        let f = p.mind.frames.get(i);
        let n = i.saturating_sub(p.mind.frames.len());
        let constructed = if f.is_some() {
            p.constructed.contains(&doc.id)
        } else {
            n >= p.inbox.len()
        };
        let mut v = json!({"id":doc.id,"revision":f.map(|f|f.revision),"constructed":constructed,"retired":doc.retired,"timestamp":doc.timestamp});
        if body {
            v["text"] = json!(self.text(p, i));
        }
        v
    }
    fn text<'a>(&self, p: &'a Projection, i: usize) -> &'a str {
        if let Some(f) = p.mind.frames.get(i) {
            return &f.body;
        }
        let n = i - p.mind.frames.len();
        if let Some(e) = p.inbox.get(n) {
            return &e.text;
        }
        &p.simulated[n - p.inbox.len()]
    }
    fn graph(&self, p: &Projection, root: usize, q: &Lookup) -> ResultOf<Vec<usize>> {
        let depth = q.depth.unwrap_or_default();
        if depth > 4 {
            return Err("invalid depth".into());
        }
        let mut order = vec![root];
        let mut seen = HashSet::from([root]);
        let mut start = 0;
        let mut remaining = 16384usize;
        for _ in 0..depth {
            let end = order.len();
            for i in start..end {
                let doc = &self.docs[order[i]];
                let dir = q.direction.unwrap_or_default();
                let mut visit = |edges: &[(usize, String)]| -> ResultOf<()> {
                    remaining = remaining
                        .checked_sub(edges.len())
                        .ok_or("branch graph budget exceeded")?;
                    for (j, _) in edges {
                        if (*j < p.mind.frames.len() || q.include_events.unwrap_or(false))
                            && seen.insert(*j)
                        {
                            order.push(*j);
                        }
                    }
                    Ok(())
                };
                if dir != FrameRecallDirection::Descendants {
                    visit(&doc.parents)?;
                }
                if dir != FrameRecallDirection::Ancestors {
                    visit(&doc.children)?;
                }
            }
            start = end;
            if start == order.len() {
                break;
            }
        }
        Ok(order)
    }
    pub(super) fn lookup(&self, p: &Projection, scope: &str, args: &str) -> ResultOf<Value> {
        let mut q: Lookup = serde_json::from_str(args)?;
        let cursor = q.cursor.take();
        let key = digest(&(scope, self.version, &q))?;
        let token = |n: usize| -> ResultOf<String> { Ok(format!("{n}:{}", digest(&(&key, n))?)) };
        let start = if let Some(c) = &cursor {
            let n = c
                .split_once(':')
                .ok_or("invalid cursor")?
                .0
                .parse::<usize>()?;
            if c != &token(n)? {
                return Err("stale recall cursor".into());
            }
            n
        } else {
            0
        };
        let query = normalize(q.query.as_deref().unwrap_or("").trim());
        if query.len() > 512 || q.query.is_some() && query.is_empty() {
            return Err("invalid query".into());
        }
        let graph = q.depth.is_some()
            || q.direction.is_some()
            || q.include_bodies.is_some()
            || q.include_events.is_some()
            || q.max_nodes.is_some();
        let timed = q.start_time.is_some() || q.end_time.is_some();
        let fields = [&q.id, &q.event_id, &q.frame_id];
        let mut keys = fields.iter().filter_map(|x| x.as_deref());
        let exact = keys.next();
        if keys.next().is_some()
            || exact.is_some() && timed
            || q.json_pointer.is_some() && q.query.is_some()
        {
            return Err("mixed recall modes".into());
        }
        let mut route = None;
        if let Some(name) = exact {
            let alias = name
                .strip_prefix("@e")
                .and_then(|n| n.parse::<usize>().ok())
                .and_then(|n| n.checked_sub(1))
                .map(local_observation);
            let Some(&idx) = self.ids.get(alias.as_deref().unwrap_or(name)) else {
                return Ok(json!({"items":[],"cursor":null,"next_cursor":null}));
            };
            let frame = idx < p.mind.frames.len();
            if frame && q.event_id.is_some() || !frame && q.frame_id.is_some() {
                return Err("wrong local reference type".into());
            }
            if graph {
                if !frame || q.query.is_some() || q.offset.is_some() || q.json_pointer.is_some() {
                    return Err("invalid graph request".into());
                }
                route = Some(self.graph(p, idx, &q)?);
            } else {
                if cursor.is_some() {
                    return Err("use offset for direct lookup".into());
                }
                let limit = q.limit.unwrap_or(4096);
                if !(1..=8192).contains(&limit) {
                    return Err("invalid chunk limit".into());
                }
                let mut item = self.render(p, idx, false);
                let raw = self.text(p, idx);
                let pointer;
                let text = if let Some(path) = q.json_pointer.as_deref() {
                    if frame {
                        return Err("expected local observation".into());
                    }
                    // The local observation is text, never an upstream Event envelope.
                    let view =
                        json!({"text":raw,"constructed":item["constructed"],"id":item["id"]});
                    let part = view.pointer(path).ok_or("unknown local field")?;
                    pointer = part
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| part.to_string());
                    &pointer
                } else {
                    raw
                };
                let pos = q.offset.unwrap_or(0);
                let begin = text
                    .char_indices()
                    .nth(pos)
                    .map(|(n, _)| n)
                    .unwrap_or(text.len());
                let hit = if let Some(term) = q.query.as_deref() {
                    let Some(n) = text[begin..].find(term) else {
                        return Ok(json!({"items":[],"next_offset":null}));
                    };
                    begin + n
                } else {
                    begin
                };
                let chunk = text[hit..].chars().take(limit).collect::<String>();
                let next = (hit + chunk.len() < text.len())
                    .then(|| text[..hit].chars().count() + chunk.chars().count());
                item["text"] = json!(chunk);
                return Ok(
                    json!({"items":[item],"next_offset":next,"cursor":null,"next_cursor":null}),
                );
            }
        } else if !timed && query.is_empty()
            || graph
            || q.offset.is_some()
            || q.json_pointer.is_some()
        {
            return Err("invalid context search".into());
        }
        let limit = q
            .max_nodes
            .or(q.limit)
            .unwrap_or(if graph { 32 } else { 8 });
        if limit == 0 || limit > if graph { 128 } else { 50 } {
            return Err("invalid page limit".into());
        }
        if timed {
            let a = q.start_time.unwrap_or(DateTime::<Utc>::MIN_UTC);
            let b = q.end_time.unwrap_or(DateTime::<Utc>::MAX_UTC);
            if a >= b {
                return Err("invalid time range".into());
            }
            route = Some(
                self.by_time
                    .range((a, 0)..(b, 0))
                    .map(|(_, i)| *i)
                    .collect(),
            );
        }
        let length = route.as_ref().map_or(self.docs.len(), Vec::len);
        if cursor.is_some() && start >= length {
            return Err("cursor outside branch".into());
        }
        let mut bytes = 0;
        let mut items = vec![];
        let mut next = start;
        let mut edges = vec![];
        while next < length && items.len() < limit && next - start < 128 {
            let i = route.as_ref().map_or(next, |r| r[next]);
            let doc = &self.docs[i];
            if !graph
                && (!doc.retired && i < p.mind.frames.len() || !doc.normalized.contains(&query))
            {
                next += 1;
                continue;
            }
            let mut item = self.render(p, i, false);
            if q.include_bodies.unwrap_or(true) {
                let text = self.text(p, i);
                let brief = text.chars().take(2048).collect::<String>();
                if brief.len() < text.len() {
                    item["next_offset"] = json!(2048);
                }
                item["text"] = json!(brief);
            }
            bytes += serde_json::to_vec(&item)?.len() + 1;
            if bytes > 32 * 1024 {
                break;
            }
            items.push(item);
            next += 1;
        }
        if graph {
            let path = route.as_ref().unwrap();
            let nodes = path.iter().copied().collect::<HashSet<_>>();
            for i in &path[start..next] {
                let doc = &self.docs[*i];
                for (j, kind) in &doc.parents {
                    if nodes.contains(j) {
                        let edge = json!({"from":doc.id,"to":self.docs[*j].id,"type":kind});
                        bytes += serde_json::to_vec(&edge)?.len() + 1;
                        if bytes > 60 * 1024 || edges.len() >= 256 {
                            return Err("graph edge budget; reduce depth or max_nodes".into());
                        }
                        edges.push(edge);
                    }
                }
            }
        }
        let cursor = if next < length {
            Some(token(next)?)
        } else {
            None
        };
        Ok(json!({"items":items,"edges":edges,"cursor":cursor,"next_cursor":cursor}))
    }
}
