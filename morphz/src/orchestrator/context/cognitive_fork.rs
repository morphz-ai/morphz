//! Construct the view *before* a child exists. No writes, jobs or tool calls
//! are allowed while compiling an untrusted selection and patch.
use super::*;
use crate::memory::cognitive_snapshot::{Member, Snapshot, MAX_MEMBERS};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct InitialContext {
    pub snapshot_id: String,
    pub mind: Selection,
    pub inbox: Selection,
    #[serde(default)]
    pub patch: Vec<Patch>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "base", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Selection {
    All {
        #[serde(default)]
        exclude: Vec<String>,
    },
    Only {
        include: Vec<String>,
    },
}

impl Selection {
    fn select<'a>(
        &self,
        available: impl Iterator<Item = &'a str>,
    ) -> Result<HashSet<&'a str>, DynError> {
        let (invert, targets) = match self {
            Self::All { exclude } => (true, exclude),
            Self::Only { include } => (false, include),
        };
        let mut requested = HashSet::new();
        for id in targets {
            if id.is_empty() || !requested.insert(id.as_str()) {
                return Err("Empty or duplicate cognitive selection".into());
            }
        }
        let mut chosen = HashSet::new();
        for id in available {
            if requested.remove(id) != invert {
                chosen.insert(id);
            }
        }
        if !requested.is_empty() {
            return Err("Unknown cognitive selection".into());
        }
        Ok(chosen)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Patch {
    AddFrame {
        id: String,
        body: String,
    },
    ReplaceFrame {
        id: String,
        expected_revision: u64,
        body: String,
    },
    RemoveFrame {
        id: String,
    },
    Relate {
        from: String,
        #[serde(rename = "type")]
        relation: String,
        to: String,
    },
    Unrelate {
        from: String,
        #[serde(rename = "type")]
        relation: String,
        to: String,
    },
    AppendObservation {
        text: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "profile", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Execution {
    Normal {},
    Sealed {},
    Independent {
        workspace_ref: String,
        #[serde(default)]
        network: Network,
    },
}

#[derive(Clone, Copy, Default, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Network {
    #[default]
    Off,
    Pinned,
    Restricted,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct Inherited {
    pub id: String,
    pub sequence: u64,
    pub content_digest: String,
    pub protected: bool,
}

#[derive(Debug)]
pub(crate) struct Projection {
    pub mind: MindState,
    // Parent-side locators. Never serialize these into the child View.
    pub inbox: Vec<Inherited>,
    pub simulated: Vec<String>,
    pub constructed: BTreeSet<String>,
    pub constructed_edges: BTreeSet<String>,
    pub pruned_edges: Vec<String>,
}

fn checked_body(body: &str) -> Result<String, DynError> {
    let expr = parse(body)?;
    transaction::reject_nested_context_operations(std::slice::from_ref(&expr))?;
    if matches!(&expr,SExpr::List(items) if matches!(items.first(),Some(SExpr::Atom(head)) if head=="context-tx"))
    {
        return Err("Cannot embed a context transaction".into());
    }
    Ok(canonical_body(&expr)?)
}

pub(crate) fn local_observation(ordinal: usize) -> String {
    format!("fork_obs_{}", ordinal + 1)
}

impl Projection {
    /// Parent IDs are resolved against the frozen sets before generating
    /// branch-local aliases. An excluded record cannot become a new one.
    pub(crate) fn compile(
        source: &MindState,
        inbox: &[Inherited],
        plan: &InitialContext,
    ) -> Result<Self, DynError> {
        if plan.patch.len() > 256 || serde_json::to_vec(&plan)?.len() > 2 * 1024 * 1024 {
            return Err("Cognitive fork patch exceeds budget".into());
        }
        let frames = plan
            .mind
            .select(source.frames.iter().map(|f| f.id.as_str()))?;
        let observations = plan.inbox.select(inbox.iter().map(|e| e.id.as_str()))?;
        let mut allocated: HashSet<_> = source.frames.iter().map(|f| f.id.clone()).collect();
        if allocated.len() != source.frames.len()
            || inbox.iter().any(|o| !allocated.insert(o.id.clone()))
        {
            return Err("Ambiguous cognitive snapshot identifiers".into());
        }
        let mut mind = MindState {
            mutation_clocks: ContextMutationClocks {
                tracking_started_version: Some(0),
                ..Default::default()
            },
            ..Default::default()
        };
        let inbox: Vec<_> = inbox
            .iter()
            .filter(|o| observations.contains(o.id.as_str()))
            .cloned()
            .collect();
        let mut aliases = HashMap::new();
        for (n, obs) in inbox.iter().enumerate() {
            let alias = local_observation(n);
            if allocated.contains(&alias) {
                return Err("Local observation reference conflicts with snapshot".into());
            }
            if obs.protected {
                mind.protected.insert(alias.clone());
            }
            aliases.insert(obs.id.as_str(), alias);
        }
        let remap = |id: &String| {
            if frames.contains(id.as_str()) {
                Some(id.clone())
            } else {
                aliases.get(id.as_str()).cloned()
            }
        };
        for f in source
            .frames
            .iter()
            .filter(|f| frames.contains(f.id.as_str()))
        {
            if source.retired.contains(&f.id) {
                mind.retired.insert(f.id.clone());
            }
            if source.protected.contains(&f.id) {
                mind.protected.insert(f.id.clone());
            }
            mind.frames.push(ContextFrame {
                id: f.id.clone(),
                body: f.body.clone(),
                revision: f.revision,
                sources: f.sources.iter().filter_map(remap).collect(),
                created_version: 0,
                updated_version: 0,
                provenance: Default::default(),
            });
        }
        let mut pruned_edges = Vec::new();
        for edge in &source.relations {
            match (remap(&edge.subject), remap(&edge.object)) {
                (Some(subject), Some(object)) => mind.relations.push(ContextRelation {
                    subject,
                    relation: edge.relation.clone(),
                    object,
                    created_version: 0,
                }),
                _ => pruned_edges.push(edge_id(edge)),
            }
        }
        let mut result = Self {
            mind,
            inbox,
            pruned_edges,
            simulated: Vec::new(),
            constructed: BTreeSet::new(),
            constructed_edges: BTreeSet::new(),
        };
        for step in &plan.patch {
            result.apply(step, &mut allocated)?;
        }
        if result.mind.frames.len()
            + result.mind.relations.len()
            + result.inbox.len()
            + result.simulated.len()
            > MAX_MEMBERS
        {
            return Err("Cognitive branch exceeds member budget".into());
        }
        Ok(result)
    }
    fn apply(&mut self, step: &Patch, allocated: &mut HashSet<String>) -> Result<(), DynError> {
        let mind = &mut self.mind;
        match step {
            Patch::AddFrame { id, body } => {
                validated_id(id)?;
                if id.starts_with("fork_obs_") || !allocated.insert(id.clone()) {
                    return Err("Conflicting or reserved cognitive identifier".into());
                }
                mind.frames.push(ContextFrame {
                    id: id.clone(),
                    body: checked_body(body)?,
                    sources: Vec::new(),
                    provenance: crate::context_state::FrameIdentityProvenance {
                        state: FrameProvenanceState::ParentConstructed,
                        ..Default::default()
                    },
                    revision: 1,
                    created_version: 0,
                    updated_version: 0,
                });
                self.constructed.insert(id.clone());
            }
            Patch::ReplaceFrame {
                id,
                expected_revision,
                body,
            } => {
                if mind.protected.contains(id) {
                    return Err("Protected frame".into());
                }
                let frame = mind
                    .frames
                    .iter_mut()
                    .find(|f| &f.id == id)
                    .ok_or("Unknown frame")?;
                if frame.revision != *expected_revision {
                    return Err("Stale frame revision".into());
                }
                frame.body = checked_body(body)?;
                frame.sources.clear();
                frame.provenance = Default::default();
                frame.provenance.state = FrameProvenanceState::ParentConstructed;
                frame.revision = frame
                    .revision
                    .checked_add(1)
                    .ok_or("Frame revision overflow")?;
                self.constructed.insert(id.clone());
            }
            Patch::RemoveFrame { id } => {
                if mind.protected.contains(id) {
                    return Err("Protected frame".into());
                }
                let pos = mind
                    .frames
                    .iter()
                    .position(|f| &f.id == id)
                    .ok_or("Unknown frame")?;
                mind.frames.remove(pos);
                mind.retired.remove(id);
                self.constructed.remove(id);
                for frame in &mut mind.frames {
                    frame.sources.retain(|source| source != id);
                }
                mind.relations.retain(|r| {
                    if &r.subject == id || &r.object == id {
                        let key = edge_id(r);
                        self.constructed_edges.remove(&key);
                        self.pruned_edges.push(key);
                        false
                    } else {
                        true
                    }
                });
            }
            Patch::Relate { from, relation, to } | Patch::Unrelate { from, relation, to } => {
                validated_id(relation)?;
                for id in [from, to] {
                    validated_id(id)?;
                    if !mind.frames.iter().any(|f| &f.id == id) {
                        return Err("Unknown relation endpoint".into());
                    }
                }
                let edge = ContextRelation {
                    subject: from.clone(),
                    relation: relation.clone(),
                    object: to.clone(),
                    created_version: 0,
                };
                let pos = mind.relations.iter().position(|r| r == &edge);
                let key = edge_id(&edge);
                if matches!(step, Patch::Relate { .. }) {
                    if pos.is_some() {
                        return Err("Duplicate relation".into());
                    }
                    self.constructed_edges.insert(key);
                    mind.relations.push(edge);
                } else {
                    mind.relations.remove(pos.ok_or("Missing relation")?);
                    self.constructed_edges.remove(&key);
                }
            }
            Patch::AppendObservation { text } => {
                if text.trim().is_empty()
                    || allocated
                        .contains(&local_observation(self.inbox.len() + self.simulated.len()))
                {
                    return Err("Invalid simulated observation".into());
                }
                self.simulated.push(text.clone());
            }
        }
        Ok(())
    }
}

fn edge_id(edge: &ContextRelation) -> String {
    relation_logical_id(&edge.subject, &edge.relation, &edge.object)
}

#[derive(Debug)]
pub(crate) struct DelegatePlan {
    pub scope: crate::memory::cognitive_snapshot::Scope,
    pub context: InitialContext,
    pub execution: Execution,
    pub command: String,
    pub task: String,
    pub success_when: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub mode: String,
    pub active_limit: usize,
    pub parent_route: crate::memory::cognitive_branch::ParentFence,
}

impl ContextEngine {
    pub(super) async fn authorize_branch(&self, ctx: &str) -> Result<(), DynError> {
        if ctx.starts_with("fork-ctx-") {
            self.snapshot_store()?
                .cognitive_branch_policy(ctx)
                .await?
                .ok_or("Branch unavailable")?;
        }
        Ok(())
    }

    pub(crate) async fn branch_policy(
        &self,
        ctx: &str,
        sid: &str,
    ) -> Result<Option<crate::memory::cognitive_branch::BranchPolicy>, DynError> {
        if !ctx.starts_with("fork-ctx-") {
            return Ok(None);
        }
        let policy = self
            .snapshot_store()?
            .cognitive_branch_policy(ctx)
            .await?
            .ok_or("Branch unavailable")?;
        if policy.context_id != ctx || policy.session_id != sid {
            return Err("Branch route mismatch".into());
        }
        crate::memory::fork_workspace::check(&policy.execution)?;
        Ok(Some(policy))
    }

    pub(crate) async fn prepare_branch(
        &self,
        plan: DelegatePlan,
    ) -> Result<crate::memory::cognitive_branch::Commission, DynError> {
        use crate::memory::cognitive_branch::{Commission, Material};
        let (pinned, projection, base) = self.compile_snapshot(&plan.scope, &plan.context).await?;
        let (config, _) = self
            .effective_budget_config(&plan.scope.context_id, plan.model.as_deref())
            .await?;
        let mut observations = Vec::new();
        let mut budget = 16 * 1024 * 1024usize;
        for chunk in projection.inbox.chunks(16) {
            let refs = chunk.iter().map(|o| o.id.as_str()).collect::<Vec<_>>();
            let mut events = self
                .find_events_by_ids(&plan.scope.context_id, &refs)
                .await?;
            for obs in chunk {
                let event = events
                    .remove(&obs.id)
                    .ok_or("Missing snapshot observation")?;
                if event.sequence != Some(obs.sequence)
                    || crate::memory::cognitive_snapshot::observation_version(
                        &event.actor,
                        &event.event_type,
                        &event.topic,
                        &event.payload,
                    )? != obs.content_digest
                    || event_session(&event) != Some(plan.scope.session_id.as_str())
                    || !is_observation(&event)
                    || event.topic == "context/fork_observation"
                {
                    return Err("Snapshot observation version is unavailable".into());
                }
                for kind in ["attachments", "references", "io_resources"] {
                    if event
                        .payload
                        .get(kind)
                        .is_some_and(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))
                    {
                        return Err(
                            "UNSUPPORTED_INPUT: external references cannot be frozen".into()
                        );
                    }
                }
                let text = if let Some(message) = crate::session_io::event_message(&event) {
                    message.wire_data().json()
                } else if event.topic == "chat/assistant_call" {
                    serde_json::to_string(
                        &json!({"text":event.payload.get("text"),"tool_calls":event.payload.get("tool_calls")}),
                    )?
                } else {
                    event
                        .payload
                        .get("text")
                        .and_then(|v| v.as_str())
                        .ok_or("UNSUPPORTED_INPUT: unrepresentable observation")?
                        .to_owned()
                };
                budget = budget.checked_sub(text.len()).ok_or("INPUT_TOO_LARGE")?;
                observations.push(Material {
                    text,
                    constructed: false,
                });
            }
        }

        for text in projection.simulated {
            budget = budget.checked_sub(text.len()).ok_or("INPUT_TOO_LARGE")?;
            observations.push(Material {
                text,
                constructed: true,
            });
        }
        let estimate = observations
            .iter()
            .map(|o| estimate_text_tokens(&o.text) + 64)
            .sum::<usize>()
            .saturating_add(estimate_active_mind_tokens(&projection.mind))
            .saturating_add(estimate_text_tokens(&plan.task))
            .saturating_add(1000);
        if estimate
            > config
                .context_hard_token_limit
                .saturating_sub(config.context_maintenance_reserve_tokens)
        {
            return Err("INPUT_TOO_LARGE".into());
        }
        Ok(Commission {
            pinned,
            base,
            state: projection.mind,
            observations,
            plan: plan.context,
            execution: plan.execution,
            pruned_edges: projection.pruned_edges,
            constructed: projection.constructed.into_iter().collect(),
            constructed_edges: projection.constructed_edges.into_iter().collect(),
            task: plan.task,
            success_when: plan.success_when,
            model: plan.model,
            reasoning_effort: plan.reasoning_effort,
            mode: plan.mode,
            command: plan.command,
            active_limit: plan.active_limit,
            parent_route: plan.parent_route,
        })
    }
}

impl ContextEngine {
    /// Explicit construction is bounded by the manifest quota, not the
    /// lifetime of the source Session. No body is read by directory paging.
    #[cfg(test)]
    pub(crate) async fn project_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        plan: &InitialContext,
    ) -> Result<(Snapshot, Projection), DynError> {
        let (snapshot, projection, _) = self.compile_snapshot(scope, plan).await?;
        Ok((snapshot, projection))
    }

    async fn compile_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        plan: &InitialContext,
    ) -> Result<(Snapshot, Projection, MindState), DynError> {
        use crate::memory::cognitive_snapshot::{manifest_key, Collection, Directory};
        let store = self.snapshot_store()?;
        let pinned = store
            .read_cognitive_snapshot(scope, &plan.snapshot_id)
            .await?;
        let source = self
            .resolve_captured_mind(&pinned.head, pinned.receipt.event_watermark)
            .await?;
        let (frames, relations) = Self::describe_mind(&source);
        let mut inbox = Vec::with_capacity(pinned.counts[2]);
        let mut request = Directory {
            collection: Collection::Inbox,
            snapshot_id: plan.snapshot_id.clone(),
            cursor: None,
            limit: 100,
        };
        while inbox.len() < pinned.counts[2] {
            let page = store.list_cognitive_snapshot(scope, &request).await?;
            if page.items.is_empty() || page.items.len() > pinned.counts[2] - inbox.len() {
                return Err("Incomplete cognitive snapshot".into());
            }
            inbox.extend(page.items);
            request.cursor = page.next_cursor;
            if request.cursor.is_none() {
                break;
            }
        }
        if pinned.counts != [frames.len(), relations.len(), inbox.len()]
            || manifest_key(&pinned.head, &scope.session_id, &frames, &relations, &inbox)?
                != pinned.receipt.manifest_digest
        {
            return Err("Inconsistent cognitive snapshot".into());
        }
        let inherited = inbox
            .into_iter()
            .map(|o| match o {
                Member::Observation {
                    id,
                    sequence,
                    content_digest,
                    protected,
                } => Ok(Inherited {
                    id,
                    sequence,
                    content_digest,
                    protected,
                }),
                _ => Err("Unexpected snapshot member"),
            })
            .collect::<Result<Vec<_>, _>>()?;
        let projection = Projection::compile(&source, &inherited, plan)?;
        let base = Projection::compile(
            &source,
            &inherited,
            &InitialContext {
                snapshot_id: plan.snapshot_id.clone(),
                mind: Selection::All { exclude: vec![] },
                inbox: Selection::All { exclude: vec![] },
                patch: Vec::new(),
            },
        )?
        .mind;
        Ok((pinned, projection, base))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Fork {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_context: Option<InitialContext>,
    pub execution: Execution,
}

impl Fork {
    pub(crate) fn parse(value: &serde_json::Value) -> Result<Option<Self>, DynError> {
        let obj = value.as_object().ok_or("Expected delegate arguments")?;
        if !obj.contains_key("execution") && !obj.contains_key("initial_context") {
            return Ok(None);
        }
        if obj.values().any(serde_json::Value::is_null) {
            return Err("Omit unused cognitive delegation fields instead of passing null".into());
        }
        if obj.keys().any(|key| {
            !matches!(
                key.as_str(),
                "task"
                    | "success_when"
                    | "context_scope"
                    | "mode"
                    | "model"
                    | "model_alias"
                    | "reasoning_effort"
                    | "execution"
                    | "initial_context"
            )
        }) {
            return Err("Unknown cognitive delegation argument".into());
        }
        let execution: Execution = serde_json::from_value(
            obj.get("execution")
                .ok_or("Missing execution.profile")?
                .clone(),
        )?;
        let initial_context = if let Some(input) = obj.get("initial_context") {
            if obj.contains_key("context_scope") {
                return Err("initial_context and context_scope are mutually exclusive".into());
            }
            let plan: InitialContext = serde_json::from_value(input.clone())?;
            if plan.snapshot_id.is_empty() || plan.snapshot_id.len() > 128 || plan.patch.len() > 256
            {
                return Err("Invalid cognitive fork request".into());
            }
            Some(plan)
        } else {
            None
        };
        if let Execution::Independent { workspace_ref, .. } = &execution {
            validated_id(workspace_ref)?;
        }
        Ok(Some(Self {
            initial_context,
            execution,
        }))
    }

    pub(crate) fn command_id(
        context: &str,
        session: &str,
        principal: &str,
        activation: &str,
        attempt: &str,
        call: &str,
    ) -> Result<String, DynError> {
        let ids = [context, session, principal, activation, attempt, call];
        if ids.iter().any(|v| v.trim().is_empty() || v.len() > 512) {
            return Err("Missing trusted delegation identity".into());
        }
        let digest = crate::memory::cognitive_snapshot::hash(b"cognitive-fork-command-v1", &ids)?;
        Ok(digest
            .strip_prefix("sha256:")
            .ok_or("Unsupported command digest")?
            .to_owned())
    }
}

impl ContextEngine {
    /// A branch stores a small immutable observation stub. Load just the
    /// selected stubs after route verification. Rehydrate never imports a
    /// source Event, its permissions or a continuation from another Context.
    pub(crate) async fn hydrate_branch_events(
        &self,
        ctx: &str,
        events: &mut [Event],
    ) -> Result<(), DynError> {
        if !ctx.starts_with("fork-ctx-") {
            return Ok(());
        }
        let backend = self.snapshot_store()?;
        backend
            .cognitive_branch_policy(ctx)
            .await?
            .ok_or("Branch unavailable")?;
        let mut remaining = 16 * 1024 * 1024usize;
        for chunk in events.chunks_mut(64) {
            let ids = chunk
                .iter()
                .filter(|e| e.topic == "context/fork_observation")
                .map(|e| e.id.clone())
                .collect::<Vec<_>>();
            if ids.is_empty() {
                continue;
            }
            let mut values = backend
                .cognitive_branch_materials(ctx, &ids)
                .await?
                .into_iter()
                .collect::<HashMap<_, _>>();
            for event in chunk
                .iter_mut()
                .filter(|e| e.topic == "context/fork_observation")
            {
                let body = values.remove(&event.id).ok_or("Missing fork observation")?;
                remaining = remaining
                    .checked_sub(body.len())
                    .ok_or("Branch materials exceed byte budget")?;
                let ordinal = event
                    .payload
                    .get("material_ordinal")
                    .and_then(|v| v.as_u64())
                    .filter(|n| *n < MAX_MEMBERS as u64)
                    .ok_or("Invalid branch material")?;
                event.id = local_observation(ordinal as usize);
                event.payload.insert("text".into(), json!(body));
            }
        }
        Ok(())
    }
    pub(crate) fn physical_branch_reference(ctx: &str, id: &str) -> Result<String, DynError> {
        if let (Some(key), Some(raw)) =
            (ctx.strip_prefix("fork-ctx-"), id.strip_prefix("fork_obs_"))
        {
            let n = raw
                .parse::<usize>()
                .ok()
                .filter(|n| (1..=MAX_MEMBERS).contains(n))
                .ok_or("Invalid branch material reference")?;
            if id != local_observation(n - 1) {
                return Err("Invalid branch material reference".into());
            }
            let key = key.strip_prefix("normal-").unwrap_or(key);
            return Ok(format!("fork_material_{key}_{}", n - 1));
        }
        Ok(id.to_owned())
    }
}
