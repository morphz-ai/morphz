//! A rewind starts an ordinary, independently owned line. Never move the
//! source mount and never enqueue an input while installing its genesis.
use super::*;

pub(in crate::orchestrator::context) const PROJECTION: &str = "cognitive_rewind_v1";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RewindOptions {
    pub title: Option<String>,
    pub summarize_external_material: bool,
}

pub(in crate::orchestrator::context) fn replay(e: &Event) -> Result<MindState, String> {
    let state: MindState = serde_json::from_value(
        e.payload
            .get("state_after")
            .ok_or("missing rewind seed")?
            .clone(),
    )
    .map_err(|e| e.to_string())?;
    if state.version != 0
        || !state.checkpoints.is_empty()
        || !state.retiring.is_empty()
        || e.payload.contains_key("source_state")
        || e.payload
            .get("version_digest")
            .and_then(|v| v.as_str())
            .is_none_or(|d| d.len() != 64 || !d.bytes().all(|b| b.is_ascii_hexdigit()))
        || e.payload.get("projected_hash").and_then(|v| v.as_str())
            != Some(mind_state_hash(&state)?.as_str())
    {
        return Err("invalid cognitive rewind genesis".into());
    }
    Ok(state)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CognitiveRewindReceipt {
    pub context_id: String,
    pub session_id: String,
    pub input_event_id: String,
    pub version_digest: String,
    pub projected_hash: String,
    pub observations: usize,
    pub duplicate: bool,
}

pub(crate) struct Genesis {
    pub(super) model: Option<String>,
    pub(super) effort: Option<String>,
    pub(super) budget_revision: i64,
    pub(crate) seed: Event,
    pub(crate) state: MindState,
    pub(crate) commitment: ContextStateCommitment,
    pub(crate) events: Vec<Event>,
    pub(crate) recall: Vec<RecallDocument>,
    pub(crate) receipt: CognitiveRewindReceipt,
}

pub(super) fn digest(value: &impl Serialize) -> ResultOf<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(value)?)))
}

impl Verified {
    pub(super) async fn recheck(&self, versions: &Versions, r: &Request<'_>) -> ResultOf<()> {
        match &versions.reader {
            Reader::Sqlite { ledger, .. } => {
                sqlite::final_check(
                    &versions.workspace,
                    ledger,
                    r,
                    Utc::now(),
                    &self.authority,
                    &self.checksum,
                    &self.sources,
                )
                .await
            }
            Reader::Pg { ledger, .. } => {
                pg::final_check(
                    &versions.workspace,
                    ledger,
                    r,
                    Utc::now(),
                    &self.authority,
                    &self.checksum,
                    &self.sources,
                )
                .await
            }
        }
    }
}

// Import only historical content, never a user action, a tool continuation,
// a file handle or a live routing address. Unsupported material fails closed.
pub(super) fn material(e: &Event) -> ResultOf<String> {
    material_with_options(e, false)
}

fn summarize_external_text(e: &Event, extracted_text: Option<&str>) -> String {
    let raw = extracted_text
        .or_else(|| e.payload.get("text").and_then(|x| x.as_str()))
        .unwrap_or("")
        .trim();
    let suffix = "[历史外部附件/引用已省略，请以当前工作区状态为准]";
    if raw.is_empty() {
        suffix.to_owned()
    } else {
        let mut clipped: String = raw.chars().take(4000).collect();
        clipped.push('\n');
        clipped.push_str(suffix);
        clipped
    }
}

fn session_message_plain_text(msg: &crate::session_io::Message) -> Option<&str> {
    match &msg.content {
        crate::session_io::Content::Utf8 { value } => Some(value.as_str()),
        crate::session_io::Content::Json {
            value: crate::session_io::Data::Object(map),
        } => match map.get("text") {
            Some(crate::session_io::Data::String(s)) => Some(s.as_str()),
            _ => None,
        },
        _ => None,
    }
}

pub(super) fn material_with_options(e: &Event, summarize_external: bool) -> ResultOf<String> {
    if ["attachments", "references", "model_inputs", "io_resources"]
        .iter()
        .any(|k| {
            e.payload
                .get(*k)
                .is_some_and(|x| !x.is_null() && !x.as_array().is_some_and(Vec::is_empty))
        })
    {
        if summarize_external {
            return Ok(summarize_external_text(e, None));
        }
        return Err("external material cannot be inherited".into());
    }
    // Use the original binding, not today's registry. A typed message can
    // carry resources without a legacy top-level attachment list.
    let typed = if let Some(input) = e.payload.get("session_io") {
        let input: crate::session_io::AcceptedInput = serde_json::from_value(input.clone())?;
        if !input.binding.resources.is_empty() || e.payload.contains_key("io_message") {
            if summarize_external && !e.payload.contains_key("io_message") {
                return Ok(summarize_external_text(
                    e,
                    session_message_plain_text(&input.request.message),
                ));
            }
            return Err("ambiguous or external historical input".into());
        }
        Some((input.request.message, Some(input.binding.input)))
    } else if let Some(output) = e.payload.get("io_message") {
        let binding = e
            .payload
            .get("io_format_binding")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?;
        Some((serde_json::from_value(output.clone())?, binding))
    } else {
        None
    };
    if let Some((message, binding)) = typed {
        let paths = binding
            .as_ref()
            .and_then(|b| b.definition.as_ref())
            .map(|d| d.resource_paths.as_slice())
            .unwrap_or_default();
        let inputs = crate::session_io::resources::declared_inputs(&message, paths)?;
        if !inputs.resources.is_empty()
            || !inputs.stages.is_empty()
            || !inputs.references.is_empty()
        {
            if summarize_external {
                return Ok(summarize_external_text(
                    e,
                    session_message_plain_text(&message),
                ));
            }
            return Err("external material cannot be inherited".into());
        }
        return Ok(message.wire_data().json());
    }
    let text = e.payload.get("text").and_then(|x| x.as_str()).unwrap_or("");
    let calls = e
        .payload
        .get("tool_calls")
        .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()));
    if let Some(calls) = calls {
        return Ok(serde_json::to_string(
            &json!({"text":text,"tool_calls":calls}),
        )?);
    }
    if text.is_empty() {
        return Err("missing historical observation content".into());
    }
    Ok(text.to_owned())
}

impl Genesis {
    async fn build(
        point: &Verified,
        r: &Request<'_>,
        command: &str,
        options: &RewindOptions,
        engine: &ContextEngine,
        session_config: &crate::memory::SessionRecord,
    ) -> ResultOf<Self> {
        validated_id(command)?;
        let key = digest(&("rewind-v1", r.principal, r.session, command))?;
        let context = format!("rewind_ctx_{key}");
        let session = format!("rewind_session_{key}");
        let v = &point.version;
        let mut state = project_mind_seed(&v.mind);
        if state.frames.len() + state.relations.len() > 4096 {
            return Err("rewind exceeds member budget".into());
        }
        let ids = state
            .frames
            .iter()
            .map(|f| f.id.as_str())
            .collect::<HashSet<_>>();
        let mut events = Vec::new();
        let mut aliases = HashMap::new();
        for (n, old) in point.events.iter().enumerate() {
            let id = format!("rewind_obs_{key}_{n}");
            if ids.contains(old.id.as_str()) || ids.contains(id.as_str()) {
                return Err("ambiguous historical reference".into());
            }
            if v.mind.protected.contains(&old.id) {
                state.protected.insert(id.clone());
            }
            aliases.insert(old.id.as_str(), id.clone());
            events.push(Event::new(
                id,
                "System-ContextProjection".into(),
                crate::event::TYPE_AGENT_CALL.into(),
                "context/projected_observation".into(),
                [
                    ("session_id".into(), json!(session)),
                    ("context_id".into(), json!(context)),
                    ("projection".into(), json!(PROJECTION)),
                    ("source_topic".into(), json!(old.topic)),
                    (
                        "source_timestamp".into(),
                        json!(old
                            .timestamp
                            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)),
                    ),
                    (
                        "text".into(),
                        json!(material_with_options(
                            old,
                            options.summarize_external_material
                        )?),
                    ),
                ]
                .into_iter()
                .collect(),
            ));
        }
        let resolve = |id: &String| {
            if ids.contains(id.as_str()) {
                Some(id.clone())
            } else {
                aliases.get(id.as_str()).cloned()
            }
        };
        let sources = v
            .mind
            .frames
            .iter()
            .map(|f| f.sources.iter().filter_map(resolve).collect::<Vec<_>>())
            .collect::<Vec<_>>();
        state.relations = v
            .mind
            .relations
            .iter()
            .filter_map(|edge| {
                Some(ContextRelation {
                    subject: resolve(&edge.subject)?,
                    object: resolve(&edge.object)?,
                    relation: edge.relation.clone(),
                    created_version: 0,
                })
            })
            .collect();
        for (frame, sources) in state.frames.iter_mut().zip(sources) {
            frame.sources = sources;
            frame.provenance = Default::default();
        }
        if serde_json::to_vec(&state)?.len() > MAX_BASE_BYTES {
            return Err("rewind exceeds Mind budget".into());
        }
        let budget = engine
            .context_token_budget_for_model(&v.context_id, session_config.model_alias.as_deref())
            .await?;
        let tokens = estimate_active_mind_tokens(&state)
            .saturating_add(
                events
                    .iter()
                    .map(|e| estimate_observation_event_tokens(e, &engine.config))
                    .sum::<usize>(),
            )
            .saturating_add(1000);
        if tokens
            > budget
                .effective_hard_token_limit
                .saturating_sub(budget.maintenance_reserve_tokens)
        {
            return Err("insufficient space for rewind".into());
        }
        let commitment = crate::context_store::context_state_commitment(&state)?;
        let receipt = CognitiveRewindReceipt {
            context_id: context.clone(),
            session_id: session,
            input_event_id: r.event.into(),
            version_digest: point.checksum.clone(),
            projected_hash: commitment.state_hash().into(),
            observations: events.len(),
            duplicate: false,
        };
        let seed = Event::new(
            format!("rewind_seed_{key}"),
            "System-ContextSeed".into(),
            TYPE_CONTEXT_SEED.into(),
            "runtime/context_seeded".into(),
            [
                ("context_id".into(), json!(context)),
                ("projection".into(), json!(PROJECTION)),
                ("version_digest".into(), json!(point.checksum)),
                ("projected_hash".into(), json!(receipt.projected_hash)),
                ("state_after".into(), json!(state)),
            ]
            .into_iter()
            .collect(),
        );
        let recall = all_frame_recall_documents(&context, &state);
        Ok(Self {
            model: session_config.model_alias.clone(),
            effort: session_config.reasoning_effort.clone(),
            budget_revision: i64::try_from(budget.token_budget_revision)?,
            seed,
            state,
            commitment,
            events,
            recall,
            receipt,
        })
    }
}

impl Versions {
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn rewind_with_options(
        &self,
        session: &crate::memory::SessionRecord,
        principal: &str,
        client: &str,
        event: &str,
        command: &str,
        options: &RewindOptions,
        engine: &ContextEngine,
    ) -> ResultOf<CognitiveRewindReceipt> {
        let r = Request {
            session: &session.id,
            principal,
            client,
            event,
            generation: "morphz-v1",
        };
        let p = self.read_point(&r, true).await?;
        if session.context_id != p.version.context_id {
            return Err("session moved".into());
        }
        let g = Genesis::build(&p, &r, command, options, engine, session).await?;
        let now = g
            .seed
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let duplicate = match &self.reader {
            Reader::Sqlite { original, .. } => {
                let mut tx =
                    crate::memory::sqlite::begin_immediate_sqlite_transaction(original).await?;
                let fresh = sqlite::claim_line(&mut tx, &p, &r, &g, options, &now).await?;
                if fresh {
                    crate::memory::sqlite::install_rewind(original, &mut tx, &g, &now).await?;
                }
                p.recheck(self, &r).await?;
                tx.commit().await?;
                !fresh
            }
            Reader::Pg { original, .. } => {
                let mut tx = original.begin().await?;
                let fresh = pg::claim_line(&mut tx, &p, &r, &g, options, &now).await?;
                if fresh {
                    crate::memory::postgres::install_rewind(original, &mut tx, &g, &now).await?;
                }
                p.recheck(self, &r).await?;
                tx.commit().await?;
                !fresh
            }
        };
        Ok(CognitiveRewindReceipt {
            duplicate,
            ..g.receipt
        })
    }
}

#[cfg(test)]
mod cognitive_versions {
    use super::*;

    #[test]
    fn rewind_only_imports_self_contained_messages() {
        let mut e = Event::new(
            "history".into(),
            "Agent".into(),
            crate::event::TYPE_AGENT_CALL.into(),
            "session/io_output".into(),
            Default::default(),
        );
        let plain = crate::session_io::Message::chat("ordinary".into());
        e.payload.insert("io_message".into(), json!(plain));
        assert_eq!(material(&e).unwrap(), plain.wire_data().json());
        for content in [
            json!({"encoding":"resource","resource_id":"original"}),
            json!({"encoding":"json","value":{"attachments":[{"stage_id":"local"}]}}),
            json!({"encoding":"json","value":{"references":[{"kind":"session","session_id":"other"}]}}),
        ] {
            e.payload["io_message"]["content"] = content;
            assert!(material(&e).is_err());
        }
        e.payload.insert("io_message".into(), json!(plain));
        e.payload
            .insert("io_resources".into(), json!([{"resource_id":"original"}]));
        assert!(material(&e).is_err());
        e.payload.remove("io_resources");
        e.payload
            .insert("text".into(), json!("incomplete fallback"));
        e.payload.insert("io_message".into(), json!({}));
        assert!(material(&e).is_err());
    }
}
