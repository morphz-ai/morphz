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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evaluation: Option<EvaluationBoundary>,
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
    pub counts: [usize; 4],
    pub info: CognitiveSnapshotRef,
    pub body: String,
    pub sources: BTreeMap<String, String>,
}

// One bounded immutable baseline per version recorder. Never cache an
// authorization or an observation. Verify the owner, epochs and sources on
// hits as well as misses, and preserve the reconstruction budget on a hit.
pub(super) struct Basis {
    pub mind: Arc<MindState>,
    pub inbox: BTreeMap<i64, String>,
    pub events: Vec<Event>,
    // The message enters *after* the pre-admission cut, never its Recall index.
    pub pending_input: Option<Event>,
    pub frozen: Frozen,
}
type Entry = (String, Arc<MindState>, Budget);
#[derive(Default)]
pub(super) struct Cache(std::sync::Mutex<Option<Entry>>);
impl Cache {
    pub(super) fn get(&self, key: &str) -> Option<(Arc<MindState>, Budget)> {
        let g = self.0.lock().ok()?;
        let (id, m, b) = g.as_ref()?;
        (id == key).then(|| (Arc::clone(m), b.clone()))
    }
    pub(super) fn remember(&self, key: &str, m: Arc<MindState>, b: &Budget) {
        if let Ok(mut value) = self.0.lock() {
            *value = Some((key.to_string(), m, b.clone()));
        }
    }
    fn release(&self) {
        if let Ok(mut value) = self.0.lock() {
            *value = None;
        }
    }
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
    Sources,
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
    Inputs {
        cursor: Option<String>,
        limit: Option<usize>,
    },
    Evaluations {
        cursor: Option<String>,
        limit: Option<usize>,
    },
    BeforeEvaluation {
        call_event_id: String,
    },
    BeforeInput {
        input_event_id: String,
    },
    Result {
        delegation_id: String,
        cursor: Option<String>,
        limit: Option<usize>,
    },
    Capabilities,
    Audit {
        delegation_id: String,
        collection: ForkAuditCollection,
        cursor: Option<String>,
        limit: Option<usize>,
    },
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

pub(super) const BLOCK: usize = 16;
impl SnapshotCollection {
    fn slot(self) -> usize {
        match self {
            Self::Mind => 0,
            Self::Inbox => 1,
            Self::Relations => 2,
            Self::Sources => 3,
        }
    }
    pub(super) fn page(self, id: &str, index: usize) -> String {
        format!("fork_{id}_directory_{}", self.slot() * 4096 + index / BLOCK)
    }
}
pub(super) fn directory(m: &MindState, inbox: &BTreeMap<i64, String>) -> [Vec<Value>; 4] {
    [m.frames.iter().map(|f|json!({"id":f.id,"revision":f.revision,"retired":m.retired.contains(&f.id),"protected":m.protected.contains(&f.id)})).collect(),
     inbox.iter().map(|(seq,id)|json!({"id":id,"sequence":seq,"protected":m.protected.contains(id)})).collect(),
     m.relations.iter().map(|e|json!({"from":e.subject,"type":e.relation,"to":e.object})).collect(),
     m.frames.iter().enumerate().flat_map(|(i,f)|f.sources.iter().map(move|source|json!({"ordinal":i,"id":f.id,"source":source}))).collect()]
}

macro_rules! with_native {
    ($v:expr, $kind:ident,$db:ident,$ledger:ident,$body:block) => {
        match &$v.reader {
            Reader::Sqlite {
                original: $db,
                ledger: $ledger,
            } => {
                use super::sqlite as $kind;
                $body
            }
            Reader::Pg {
                original: $db,
                ledger: $ledger,
            } => {
                use super::pg as $kind;
                $body
            }
        }
    };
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
    pub(in crate::orchestrator::context) async fn resolve_writable_seed(
        &self,
        context: &str,
        seed: &mut Event,
    ) -> ResultOf<()> {
        with_native!(self, k, db, { k::restore_seed(db, context, seed).await })
    }
    #[cfg(test)]
    pub(crate) async fn test_bytes(&self) -> ResultOf<(i64, i64, i64)> {
        with_native!(self, k, db, { k::test_bytes(db).await })
    }
    #[cfg(test)]
    pub(crate) async fn check_private_store(&self) -> ResultOf<()> {
        with_native!(self, k, db, { k::check_store(db).await })
    }
    pub(crate) async fn capture_snapshot(
        &self,
        o: &Owner,
        view: Option<&ContextViewManifest>,
        call: Option<&str>,
    ) -> ResultOf<CognitiveSnapshotRef> {
        self.freeze(o, view, call, None).await
    }

    pub(crate) async fn capture_before_evaluation(
        &self,
        o: &Owner,
        event: &str,
        call: Option<&str>,
    ) -> ResultOf<CognitiveSnapshotRef> {
        historical::validate_call_id(event)?;
        self.freeze(o, None, call, Some(historical::Anchor::Evaluation(event)))
            .await
    }

    pub(crate) async fn capture_before_input(
        &self,
        o: &Owner,
        event: &str,
        call: Option<&str>,
    ) -> ResultOf<CognitiveSnapshotRef> {
        validated_id(event)?;
        self.freeze(o, None, call, Some(historical::Anchor::Input(event)))
            .await
    }

    async fn freeze(
        &self,
        o: &Owner,
        view: Option<&ContextViewManifest>,
        call: Option<&str>,
        historical: Option<historical::Anchor<'_>>,
    ) -> ResultOf<CognitiveSnapshotRef> {
        let id = format!(
            "snap_{}",
            match call {
                Some(id) => digest(&("snapshot/v1", o, id))?,
                None => storage::nonce()?,
            }
        );
        with_native!(self, k, db, ledger, {
            // Resolve the cut and build its directory in one read snapshot.
            // Never reserve the SQLite writer while replaying historical Mind.
            let mut reader = k::begin_read(if historical.is_some() { ledger } else { db }).await?;
            let prepared = if call.is_some()
                && k::fact(&self.workspace, &mut reader, o, &id)
                    .await?
                    .is_some()
            {
                None
            } else if let Some(event) = historical {
                Some(
                    k::capture_historical(
                        &self.workspace,
                        &mut reader,
                        o,
                        &id,
                        &self.generation,
                        event,
                    )
                    .await?,
                )
            } else {
                Some(
                    k::capture(&self.workspace, &mut reader, o, &id, &self.generation, view)
                        .await?,
                )
            };
            reader.commit().await?;
            let mut tx = k::enter(db, o).await?;
            #[cfg(test)]
            let started = std::time::Instant::now();
            // Race with another capture of this call, a release or revocation.
            // The first committed identity wins; never refresh an old handle.
            if k::fact(&self.workspace, &mut tx, o, &id).await?.is_some() {
                let f =
                    k::snapshot(&self.workspace, &mut tx, o, &id, &self.generation, false).await?;
                if historical != f.info.evaluation.as_ref().map(EvaluationBoundary::anchor) {
                    return Err("snapshot command conflict".into());
                }
                k::check_sources(&self.workspace, &mut tx, &f.sources, &self.generation).await?;
                return Ok(f.info);
            }
            let (f, dir) = prepared.ok_or("snapshot no longer available")?;
            k::active(&self.workspace, &mut tx, o, &self.generation, &f, None).await?;
            for collection in [
                SnapshotCollection::Mind,
                SnapshotCollection::Inbox,
                SnapshotCollection::Relations,
                SnapshotCollection::Sources,
            ] {
                for (n, chunk) in dir[collection.slot()].chunks(BLOCK).enumerate() {
                    k::write_private(
                        &mut tx,
                        o,
                        &collection.page(&id, n * BLOCK),
                        &json!(chunk),
                        f.info.expires_at.timestamp_millis(),
                    )
                    .await?;
                }
            }
            k::write_private(
                &mut tx,
                o,
                &id,
                &json!(f),
                f.info.expires_at.timestamp_millis(),
            )
            .await?;
            k::append_fact(&mut tx, &o.record(id, json!({"snapshot":f.info}))?).await?;
            tx.commit().await?;
            #[cfg(test)]
            let _ = super::sealed::TEST_TIMING.try_with(|v| v.set(started.elapsed().as_micros()));
            self.expiry.notify(f.info.expires_at.timestamp_millis());
            Ok(f.info)
        })
    }
    pub(crate) async fn release_snapshot(&self, o: &Owner, id: &str) -> ResultOf<bool> {
        validate_key(id)?;
        with_native!(self, k, db, {
            let mut tx = k::enter(db, o).await?;
            let release = format!("released_{id}");
            if k::fact(&self.workspace, &mut tx, o, &release)
                .await?
                .is_some()
            {
                return Ok(false);
            }
            let f = k::snapshot(&self.workspace, &mut tx, o, id, &self.generation, true).await?;
            k::release_private(&mut tx, o, &f).await?;
            k::append_fact(&mut tx, &o.record(release, true)?).await?;
            tx.commit().await?;
            self.expiry.notify(Utc::now().timestamp_millis());
            self.baseline.release();
            Ok(true)
        })
    }
    pub(super) async fn frozen(
        &self,
        o: &Owner,
        id: &str,
        admitted: bool,
        materialize: Option<(&CognitiveSelection, bool)>,
    ) -> ResultOf<Basis> {
        validate_key(id)?;
        with_native!(self, k, db, {
            k::resolve(
                &self.workspace,
                db,
                o,
                id,
                &self.generation,
                admitted,
                materialize,
                &self.baseline,
            )
            .await
        })
    }
    pub(super) async fn check(&self, f: &Frozen, branch: Option<&str>) -> ResultOf<()> {
        with_native!(self, k, db, {
            let mut tx = db.begin().await?;
            k::active(
                &self.workspace,
                &mut tx,
                &f.owner,
                &self.generation,
                f,
                branch,
            )
            .await?;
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
        validate_key(id)?;
        let (f, items, next, total) = with_native!(self, k, db, {
            let mut tx = db.begin().await?;
            let f = k::snapshot(&self.workspace, &mut tx, o, id, &self.generation, false).await?;
            let token = |i: usize| digest(&(id, &f.info.manifest_digest, collection, i));
            let start = if let Some(c) = cursor {
                let (n, signature) = c.split_once(':').ok_or("invalid snapshot cursor")?;
                let index = n.parse::<usize>()?;
                if token(index)? != signature {
                    return Err("wrong snapshot cursor".into());
                }
                index
            } else {
                0
            };
            let total = f.counts[collection.slot()];
            if start >= total && cursor.is_some() {
                return Err("cursor outside snapshot".into());
            }
            let mut next = start;
            let mut items = Vec::new();
            let mut used = 0;
            'pages: while next < total && items.len() < limit {
                let page = k::private(&self.workspace, &mut tx, o, &collection.page(id, next))
                    .await?
                    .ok_or("missing snapshot page")?;
                let rows = page.as_array().ok_or("bad snapshot page")?;
                if rows.len() != BLOCK.min(total - (next / BLOCK) * BLOCK) {
                    return Err("incomplete snapshot page".into());
                }
                for item in rows.iter().skip(next % BLOCK) {
                    used += serde_json::to_vec(item)?.len() + 1;
                    if items.len() == limit || used > 32 * 1024 {
                        if items.is_empty() {
                            return Err("snapshot metadata too large".into());
                        }
                        break 'pages;
                    }
                    items.push(item.clone());
                    next += 1;
                }
            }
            tx.commit().await?;
            (f, items, next, total)
        });
        self.check(&f, None).await?;
        let next_cursor = if next < total {
            Some(format!(
                "{next}:{}",
                digest(&(id, &f.info.manifest_digest, collection, next))?
            ))
        } else {
            None
        };
        Ok(SnapshotPage { items, next_cursor })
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
        crate::llm::ToolDefinition {
            name: self.name().into(),
            description: "delegate.initial_context: capture now, inputs → before_input(input_event_id), or evaluations → before_evaluation(call_event_id). History: @original or new task. normal: live tools, delegate return. sealed: result(delegation_id). attached wakes parent. list(snapshot_id).".into(),
            parameters:json!({"type":"object","properties":{"op":{"enum":["capture","inputs","evaluations","before_input","before_evaluation","result","list","release","audit","capabilities"],"type":"string"},"input_event_id":{"type":"string"},"call_event_id":{"type":"string"},"delegation_id":{"type":"string"},"snapshot_id":{"type":"string"},"collection":{"type":"string","enum":["mind","inbox","relations","sources","summary","patch","pruned_edges","rounds"]},"cursor":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":50}},"required":["op"],"additionalProperties":false})
        }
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
            Action::Inputs { cursor, limit } => json!(
                self.0
                    .input_points(&owner, cursor.as_deref(), limit.unwrap_or(10))
                    .await?
            ),
            Action::Evaluations { cursor, limit } => json!(
                self.0
                    .evaluations(&owner, cursor.as_deref(), limit.unwrap_or(10))
                    .await?
            ),
            Action::BeforeInput { input_event_id } => {
                let key = CURRENT_FORK_CALL.try_with(Clone::clone)?;
                json!(
                    self.0
                        .capture_before_input(&owner, &input_event_id, Some(&key))
                        .await?
                )
            }
            Action::BeforeEvaluation { call_event_id } => {
                let key = CURRENT_FORK_CALL.try_with(Clone::clone)?;
                json!(
                    self.0
                        .capture_before_evaluation(&owner, &call_event_id, Some(&key))
                        .await?
                )
            }
            Action::Result {
                delegation_id,
                cursor,
                limit,
            } => json!(
                self.0
                    .historical_result(
                        &owner,
                        &delegation_id,
                        cursor.as_deref(),
                        limit.unwrap_or(8)
                    )
                    .await?
            ),
            Action::Capabilities => {
                json!({"profiles":["normal","sealed"],"historical":{"op":"before_evaluation","before_input":"input_event_id","profiles":["normal","sealed"],"task":"@original or literal input","mode":["attached","detached"],"normal":"authorized live tools and shared workspace; result via delegate","sealed":"private result via context_snapshot.result; optional execution.files: [{path,sha256}]","mind":"all or only","inbox":"all or only"},"independent":{"available":false,"workspace":["project_revision","workspace_id"]},"audit":["summary","mind","inbox","patch","pruned_edges","sources","rounds"]})
            }
            Action::Audit {
                delegation_id,
                collection,
                cursor,
                limit,
            } => json!(
                self.0
                    .audit(
                        &owner,
                        &delegation_id,
                        collection,
                        cursor.as_deref(),
                        limit.unwrap_or(32)
                    )
                    .await?
            ),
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
