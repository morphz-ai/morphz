//! Construct the view *before* a child exists. No writes, jobs or tool calls
//! are allowed while compiling an untrusted selection and patch.
use super::*;
const MAX_MEMBERS: usize = 4096;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CognitiveFork {
    pub mind: CognitiveSelection,
    pub inbox: CognitiveSelection,
    #[serde(default)]
    pub patch: Vec<CognitivePatch>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "base", rename_all = "snake_case", deny_unknown_fields)]
pub enum CognitiveSelection {
    All {
        #[serde(default)]
        exclude: Vec<String>,
    },
    Only {
        include: Vec<String>,
    },
}

impl CognitiveSelection {
    pub(super) fn select<'a>(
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
pub enum CognitivePatch {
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
pub(crate) struct Inherited {
    pub id: String,
    pub text: String,
    pub protected: bool,
    pub timestamp: Option<DateTime<Utc>>,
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
        plan: &CognitiveFork,
    ) -> Result<Self, DynError> {
        if source.frames.len() + source.relations.len() + inbox.len() > MAX_MEMBERS {
            return Err("Cognitive snapshot exceeds member budget".into());
        }
        if plan.patch.len() > 256 || serde_json::to_vec(&plan)?.len() > 2 * 1024 * 1024 {
            return Err("Cognitive fork patch exceeds budget".into());
        }
        let frames = plan
            .mind
            .select(source.frames.iter().map(|f| f.id.as_str()))?;
        let observations = plan.inbox.select(inbox.iter().map(|e| e.id.as_str()))?;
        let mut allocated: HashSet<_> = source.frames.iter().map(|f| f.id.clone()).collect();
        if allocated.len() != source.frames.len()
            || allocated.iter().any(|id| id.is_empty())
            || inbox
                .iter()
                .any(|o| o.id.is_empty() || !allocated.insert(o.id.clone()))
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
    fn apply(
        &mut self,
        step: &CognitivePatch,
        allocated: &mut HashSet<String>,
    ) -> Result<(), DynError> {
        let mind = &mut self.mind;
        match step {
            CognitivePatch::AddFrame { id, body } => {
                validated_id(id)?;
                if id.starts_with("fork_obs_") || !allocated.insert(id.clone()) {
                    return Err("Conflicting or reserved cognitive identifier".into());
                }
                mind.frames.push(ContextFrame {
                    id: id.clone(),
                    body: checked_body(body)?,
                    sources: Vec::new(),
                    provenance: Default::default(),
                    revision: 1,
                    created_version: 0,
                    updated_version: 0,
                });
                self.constructed.insert(id.clone());
            }
            CognitivePatch::ReplaceFrame {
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
                frame.revision = frame
                    .revision
                    .checked_add(1)
                    .ok_or("Frame revision overflow")?;
                self.constructed.insert(id.clone());
            }
            CognitivePatch::RemoveFrame { id } => {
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
            CognitivePatch::Relate { from, relation, to }
            | CognitivePatch::Unrelate { from, relation, to } => {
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
                if matches!(step, CognitivePatch::Relate { .. }) {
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
            CognitivePatch::AppendObservation { text } => {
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
