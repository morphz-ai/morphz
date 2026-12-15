use super::rewind::digest;
use super::*;
use serde_json::Value;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CognitiveSnapshotRef {
    pub snapshot_id: String,
    pub mind_version: u64,
    pub event_watermark: u64,
    pub manifest_digest: String,
    pub expires_at: DateTime<Utc>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct Owner {
    pub session: String,
    pub context: String,
    pub principal: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Frozen {
    pub owner: Owner,
    pub binding: String,
    pub info: CognitiveSnapshotRef,
    pub body: String,
    pub sources: BTreeMap<String, String>,
}

impl Owner {
    pub(crate) fn for_session(s: &crate::memory::SessionRecord, principal: &str) -> Self {
        Self {
            session: s.id.clone(),
            context: s.context_id.clone(),
            principal: principal.into(),
        }
    }
    pub(super) fn record(&self, id: String, data: impl Serialize) -> ResultOf<Event> {
        let data = serde_json::to_value(data)?;
        let e = Event::new(
            id,
            "System-CognitiveFork".into(),
            "cognitive_fork".into(),
            "runtime/cognitive_fork".into(),
            [
                ("context_id".into(), json!(self.context)),
                ("session_id".into(), json!(self.session)),
                ("principal_id".into(), json!(self.principal)),
                ("data".into(), data),
            ]
            .into_iter()
            .collect(),
        );
        if serde_json::to_vec(&e.payload)?.len() > 768 * 1024 {
            return Err("cognitive journal limit".into());
        }
        Ok(e)
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotCollection {
    Mind,
    Inbox,
    Relations,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SnapshotPage {
    pub items: Vec<Value>,
    pub next_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Capture,
    List {
        snapshot_id: String,
        collection: SnapshotCollection,
        cursor: Option<String>,
        limit: Option<usize>,
    },
    Release {
        snapshot_id: String,
    },
}

macro_rules! with_native {
    ($v:expr, $kind:ident,$db:ident,$body:block) => {
        match &$v.reader {
            Reader::Sqlite { original: $db, .. } => {
                use super::sqlite as $kind;
                $body
            }
            Reader::Pg { original: $db, .. } => {
                use super::pg as $kind;
                $body
            }
        }
    };
}
pub(super) use with_native;
impl Versions {
    pub(crate) async fn capture_snapshot(
        &self,
        o: &Owner,
        view: Option<&ContextViewManifest>,
        call: Option<&str>,
    ) -> ResultOf<CognitiveSnapshotRef> {
        let id = format!(
            "snap_{}",
            match call {
                Some(id) => digest(&("snapshot/v1", o, id))?,
                None => storage::nonce()?,
            }
        );
        with_native!(self, k, db, {
            let mut tx = k::enter(db, o).await?;
            if k::fact(&mut tx, o, &id).await?.is_some() {
                return Ok(k::snapshot(&mut tx, o, &id, &self.generation, false)
                    .await?
                    .info);
            }
            let f = k::capture(&mut tx, o, &id, &self.generation, view).await?;
            k::active(&mut tx, o, &self.generation, &f, None).await?;
            k::append_fact(&mut tx, &o.record(id, &f)?).await?;
            tx.commit().await?;
            Ok(f.info)
        })
    }
    pub(crate) async fn release_snapshot(&self, o: &Owner, id: &str) -> ResultOf<bool> {
        validate_key(id)?;
        with_native!(self, k, db, {
            let mut tx = k::enter(db, o).await?;
            k::snapshot(&mut tx, o, id, &self.generation, true).await?;
            let release = format!("released_{id}");
            if k::fact(&mut tx, o, &release).await?.is_some() {
                return Ok(false);
            }
            k::append_fact(&mut tx, &o.record(release, true)?).await?;
            tx.commit().await?;
            Ok(true)
        })
    }
    pub(super) async fn frozen(
        &self,
        o: &Owner,
        id: &str,
        admitted: bool,
        materialize: Option<&CognitiveSelection>,
    ) -> ResultOf<Verified> {
        validate_key(id)?;
        with_native!(self, k, db, {
            k::resolve(db, o, id, &self.generation, admitted, materialize).await
        })
    }
    pub(super) async fn check(&self, f: &Frozen, branch: Option<&str>) -> ResultOf<()> {
        with_native!(self, k, db, {
            let mut tx = db.begin().await?;
            k::active(&mut tx, &f.owner, &self.generation, f, branch).await?;
            tx.commit().await?;
            Ok(())
        })
    }
    pub(crate) async fn list_snapshot(
        &self,
        o: &Owner,
        id: &str,
        collection: SnapshotCollection,
        cursor: Option<&str>,
        limit: usize,
    ) -> ResultOf<SnapshotPage> {
        if !(1..=50).contains(&limit) {
            return Err("snapshot limit must be 1..50".into());
        }
        let p = self.frozen(o, id, false, None).await?;
        let f = p.frozen.as_ref().ok_or("no snapshot")?;
        let token = |i: usize| -> ResultOf<String> {
            Ok(format!(
                "{i}:{}",
                digest(&(id, &p.checksum, collection, i))?
            ))
        };
        let start = if let Some(c) = cursor {
            let index: usize = c.split_once(':').ok_or("bad cursor")?.0.parse()?;
            if token(index)? != c {
                return Err("wrong snapshot cursor".into());
            }
            index
        } else {
            0
        };
        let mut items = Vec::new();
        let mind = &p.version.mind;
        let total = match collection {
            SnapshotCollection::Mind => mind.frames.len(),
            SnapshotCollection::Relations => mind.relations.len(),
            SnapshotCollection::Inbox => p.version.inbox.len(),
        };
        if start >= total && cursor.is_some() {
            return Err("cursor outside snapshot".into());
        }
        let mut used = 0;
        let mut inbox = p.version.inbox.iter().skip(start);
        for n in start..total.min(start.saturating_add(limit)) {
            let row = match collection {
                SnapshotCollection::Mind => {
                    let a = &mind.frames[n];
                    json!({"id":a.id,"revision":a.revision,"retired":mind.retired.contains(&a.id),"protected":mind.protected.contains(&a.id)})
                }
                SnapshotCollection::Relations => {
                    let a = &mind.relations[n];
                    json!({"from":a.subject,"type":a.relation,"to":a.object})
                }
                SnapshotCollection::Inbox => {
                    let (seq, k) = inbox.next().ok_or("invalid member")?;
                    json!({"id":k,"sequence":seq,"protected":mind.protected.contains(k)})
                }
            };
            used += serde_json::to_vec(&row)?.len() + 1;
            if used > 32 * 1024 {
                if items.is_empty() {
                    return Err("snapshot metadata too large".into());
                }
                break;
            }
            items.push(row);
        }
        let next = start + items.len();
        self.check(f, None).await?;
        Ok(SnapshotPage {
            items,
            next_cursor: (next < total).then(|| token(next)).transpose()?,
        })
    }
}
fn validate_key(id: &str) -> ResultOf<()> {
    validated_id(id)?;
    if !id.starts_with("snap_") {
        return Err("invalid snapshot identifier".into());
    }
    Ok(())
}
pub(crate) struct SnapshotTool(pub(crate) Arc<Versions>);
#[async_trait::async_trait]
impl crate::tool::Tool for SnapshotTool {
    fn name(&self) -> &str {
        "context_snapshot"
    }
    fn execution_class(&self) -> crate::tool::ToolExecutionClass {
        crate::tool::ToolExecutionClass::LogicalInline
    }
    fn definition(&self) -> crate::llm::ToolDefinition {
        crate::llm::ToolDefinition{name:self.name().into(),description:"Freeze this view for delegate.initial_context. List IDs only; release stops new forks.".into(),parameters:json!({"type":"object","properties":{"op":{"enum":["capture","list","release"],"type":"string"},"snapshot_id":{"type":"string"},"collection":{"type":"string","enum":["mind","inbox","relations"]},"cursor":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":50}},"required":["op"],"additionalProperties":false})}
    }
    async fn execute(&self, args: &str) -> ResultOf<String> {
        use crate::tool::*;
        let owner = Owner {
            session: CURRENT_SESSION_ID.try_with(Clone::clone)?,
            context: CURRENT_CONTEXT_ID.try_with(Clone::clone)?,
            principal: CURRENT_PRINCIPAL_ID
                .try_with(Clone::clone)?
                .ok_or("snapshot requires principal")?,
        };
        let result = match serde_json::from_str(args)? {
            Action::Capture => {
                let view = CURRENT_CONTEXT_VIEW_MANIFEST
                    .try_with(Clone::clone)?
                    .ok_or("missing request view")?;
                let key = CURRENT_FORK_CALL.try_with(Clone::clone)?;
                json!(
                    self.0
                        .capture_snapshot(&owner, Some(&view), Some(&key))
                        .await?
                )
            }
            Action::List {
                snapshot_id,
                collection,
                cursor,
                limit,
            } => json!(
                self.0
                    .list_snapshot(
                        &owner,
                        &snapshot_id,
                        collection,
                        cursor.as_deref(),
                        limit.unwrap_or(32)
                    )
                    .await?
            ),
            Action::Release { snapshot_id } => {
                json!({"released":self.0.release_snapshot(&owner,&snapshot_id).await?})
            }
        };
        Ok(result.to_string())
    }
}
