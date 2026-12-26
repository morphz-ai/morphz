//! Sealed read has no resolver for live events, URLs, plugin sources or
//! unconstrained files. Only the bytes behind this projection are eligible.
use super::*;
use crate::tool::resource_read as read;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Pin {
    pub path: String,
    pub sha256: String,
}

pub(super) fn validate(e: &Execution) -> ResultOf<()> {
    if e.files.is_empty() {
        return Ok(());
    }
    if e.profile != "sealed" {
        return Err("execution.files requires sealed".into());
    }
    let mut paths = HashSet::new();
    for pin in &e.files {
        if pin.path.trim() != pin.path
            || pin.path.len() > 1024
            || pin.path.contains(['\\', ':'])
            || pin.path.chars().any(char::is_control)
            || pin.path.split('/').any(|p| matches!(p, "" | "." | ".."))
            || !paths.insert(&pin.path)
            || pin.sha256.len() != 64
            || !pin.sha256.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err("expected unique workspace-relative files with SHA-256".into());
        }
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct Materials {
    files: BTreeMap<String, String>,
    attachments: BTreeMap<String, Value>,
    results: HashMap<String, Value>,
    // Only immutable read results, reconstructed from this branch's steps.
    // No extra journal copies and no replay of live resources or media bytes.
    pages: std::collections::VecDeque<(String, String)>,
    bytes: usize,
    pub(super) evicted: u64,
    pub(super) media: Vec<crate::llm::ModelAttachment>,
}

impl Materials {
    // Keep repeated admission attempts logarithmic in the retained byte count.
    pub(super) fn evict_for_budget(&mut self) -> bool {
        if self.pages.is_empty() {
            return false;
        }
        let target = self.bytes / 2;
        while self.bytes > target && self.evict_oldest() {}
        true
    }

    pub(super) fn evict_oldest(&mut self) -> bool {
        let Some((_, page)) = self.pages.pop_front() else {
            return false;
        };
        self.bytes -= page.len();
        self.evicted += 1;
        true
    }

    pub(super) fn remember(&mut self, feedback: &mut Vec<Value>) -> ResultOf<()> {
        for item in feedback.drain(..) {
            let result = &item["outcome"]["result"];
            if item["name"] != "read" || result["kind"] != "resource_read" {
                continue;
            }
            let key = digest(result)?;
            if self.pages.iter().any(|(k, _)| k == &key) {
                continue;
            }
            let page = serde_json::to_string(result)?;
            self.bytes += page.len();
            self.pages.push_back((key, page));
            while self.bytes > MAX_BASE_BYTES && self.evict_oldest() {}
        }
        Ok(())
    }

    pub(super) fn deduplicate(&mut self, latest: &[Value]) -> ResultOf<()> {
        let mut seen = HashSet::new();
        for item in latest.iter().filter(|i| i["name"] == "read") {
            seen.insert(digest(&item["outcome"]["result"])?);
        }
        self.pages.retain(|(key, page)| {
            if !seen.contains(key) {
                return true;
            }
            self.bytes -= page.len();
            false
        });
        Ok(())
    }

    pub(super) fn append_reads(&self, messages: &mut Vec<Message>) -> ResultOf<()> {
        if !self.pages.is_empty() || self.evicted != 0 {
            let pages = self
                .pages
                .iter()
                .map(|(_, p)| p.as_str())
                .collect::<Vec<_>>()
                .join(",");
            messages.push(message(
                "user",
                format!(
                    r#"{{"previous_reads":[{}],"evicted_pages":{}}}"#,
                    pages, self.evicted
                ),
            ));
        }
        Ok(())
    }

    pub(super) fn into_attachments(self) -> BTreeMap<String, Value> {
        self.attachments
    }

    pub(super) fn selected(s: &Start, p: &snapshot::Basis) -> Self {
        let mut m = Self::default();
        for pin in &s.spec.execution.files {
            m.files.insert(
                pin.path.clone(),
                format!("sha256:{}", pin.sha256.to_ascii_lowercase()),
            );
        }
        if p.frozen.info.evaluation.is_some() {
            for e in p.events.iter().chain(p.pending_input.iter()) {
                m.include(e, &s.owner);
            }
        }
        m
    }

    fn include(&mut self, e: &Event, o: &Owner) {
        if event_session(e) != Some(o.session.as_str())
            || e.payload.get("principal_id").and_then(Value::as_str) != Some(&o.principal)
        {
            return;
        }
        let key = if e.event_type == TYPE_TOOL_OUTPUT {
            "model_attachments"
        } else if crate::event::is_input_event(e) {
            "attachments"
        } else {
            return;
        };
        for item in e
            .payload
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(id) = item["id"].as_str() else {
                continue;
            };
            let Some(uri) = crate::model_input::attachment_uri(&e.id, id) else {
                continue;
            };
            if let Ok(meta) = crate::model_input::attachment_metadata_in_event(
                e,
                Some(&o.session),
                Some(&o.principal),
                id,
            ) {
                self.attachments.insert(uri, meta);
            }
        }
    }

    pub(super) fn tool(&self) -> Option<ToolDefinition> {
        if self.files.is_empty() && self.attachments.is_empty() {
            return None;
        }
        let allowed = self
            .files
            .keys()
            .chain(self.attachments.keys())
            .collect::<Vec<_>>();
        Some(ToolDefinition {
            name:"read".into(),
            description:"Read one listed immutable resource. Use path initially; follow next with ref, view and select.".into(),
            parameters:json!({"type":"object","properties":{
                "path":{"type":"string","enum":allowed},"ref":{"type":"object"},
                "view":{"type":"string"},"select":{"type":"object"}
            },"additionalProperties":false}),
        })
    }

    pub(super) fn take(&mut self, id: &str) -> ResultOf<Value> {
        self.results
            .remove(id)
            .ok_or_else(|| "READ_FORBIDDEN: use a listed resource".into())
    }

    async fn read(&mut self, s: &Start, c: &ToolCallRepr, m: &Meter<'_>) -> ResultOf<()> {
        let Ok(req) = read::ReadRequest::parse(&c.arguments) else {
            return Ok(());
        };
        let mut reference = req.reference();
        let (name, bytes, mime) = match reference.source.as_str() {
            "file" => {
                let Some(rev) = self.files.get(&reference.id) else {
                    return Ok(());
                };
                reference
                    .check_revision(rev)
                    .map_err(|_| "FORK_READ_VERSION_CHANGED")?;
                reference = reference.pinned(rev);
                let (name, data) = m
                    .runtime
                    .fork_file(s, &reference.id)
                    .await
                    .map_err(|_| "FORK_READ_UNAVAILABLE")?;
                (name, data, None)
            }
            "attachment" => {
                let Some(meta) = self.attachments.get(&reference.id) else {
                    return Ok(());
                };
                let a = crate::model_input::read_stored_attachment_with_budget(
                    m.root,
                    meta,
                    read::INPUT_BUDGET,
                )
                .await
                .map_err(|_| "FORK_READ_UNAVAILABLE")?;
                (a.name, a.data, Some(a.media_type))
            }
            _ => return Ok(()),
        };
        let limit = m.limits.max_attachment_bytes.unwrap_or(read::INPUT_BUDGET);
        let result = read::run_blocking(move || {
            read::read_bytes(
                &reference,
                &name,
                mime.as_deref(),
                &req,
                bytes,
                limit,
                &Default::default(),
            )
        })
        .await;
        let result = match result {
            Ok(r) => r,
            Err(e) if e.to_string().starts_with("READ_VERSION_CHANGED") => {
                return Err("FORK_READ_VERSION_CHANGED".into())
            }
            Err(_) => {
                self.results.insert(
                    c.id.clone(),
                    json!({"error":"READ_FAILED: check view and selection"}),
                );
                return Ok(());
            }
        };
        let mut value: Value = serde_json::from_str(&result.text)?;
        // A recovered step must hash the same bytes, not a new read time.
        if let Some(map) = value.as_object_mut() {
            map.remove("observed_at");
        }
        self.results.insert(c.id.clone(), value);
        self.media.extend(result.model_attachments);
        Ok(())
    }
}

impl Local {
    pub(super) async fn apply(
        &mut self,
        calls: &[ToolCallRepr],
        s: &Start,
        m: &Meter<'_>,
    ) -> ResultOf<String> {
        self.materials.media.clear();
        if calls.iter().any(|c| c.func_name == "read") {
            let mut seen = HashSet::new();
            if serde_json::to_vec(calls)?.len() > 64 * 1024
                || calls.iter().any(|c| {
                    c.r#type != "function"
                        || c.id.is_empty()
                        || !seen.insert(&c.id)
                        || !matches!(c.func_name.as_str(), "read" | "recall" | "context_tx")
                })
            {
                return Err("invalid fork tool batch".into());
            }
            let mut result_bytes = 0;
            for c in calls.iter().filter(|c| c.func_name == "read") {
                self.materials.read(s, c, m).await?;
                if let Some(value) = self.materials.results.get(&c.id) {
                    result_bytes += serde_json::to_vec(value)?.len();
                }
                if result_bytes > MAX_BASE_BYTES
                    || self
                        .materials
                        .media
                        .iter()
                        .map(|a| a.data_base64.len())
                        .sum::<usize>()
                        > MAX_SNAPSHOT_READ_BYTES
                {
                    return Err("INPUT_TOO_LARGE".into());
                }
            }
        }
        self.step(calls)
    }
}

pub(super) async fn verify_media(
    client: &dyn Client,
    binding: &mut ModelAttemptBinding,
    messages: &[Message],
    limits: crate::llm::ModelInputLimits,
) -> ResultOf<()> {
    let host = crate::model_input::inspect_model_input_messages(messages)?;
    client.bind_media_inputs(binding).await?;
    crate::model_input::validate_model_input_usage(
        host,
        limits.stricter(binding.model_input_limits),
        "sealed read",
    )?;
    if client.bound_model_input_usage(binding, messages, host)? != host {
        return Err("FORK_MEDIA_UNSUPPORTED".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cognitive_fork_only_eligible_receipts_grant_attachment_reads() -> ResultOf<()> {
        let owner = Owner {
            session: "s".into(),
            principal: "me".into(),
            context: "c".into(),
        };
        let mut event=Event::new("observation".into(),"System-Executor".into(),TYPE_TOOL_OUTPUT.into(),"chat/tool_output".into(),
            json!({"session_id":"s","principal_id":"me","tool_name":"read","tool_status":"success",
                "text":"HISTORIC_IMAGE","model_attachments":[{"id":"image","storage_path":"NOT_PUBLIC"}]}).as_object().unwrap().clone());
        assert_eq!(historical::visible_text(&event)?, "HISTORIC_IMAGE");
        let mut m = Materials::default();
        m.include(&event, &owner);
        let args = m.tool().unwrap().parameters.to_string();
        assert!(args.contains("morphz://attachment/observation/image"));
        assert!(!args.contains("NOT_PUBLIC"));
        for (key, bad) in [
            ("session_id", "other"),
            ("principal_id", "other"),
            ("tool_status", "failed"),
        ] {
            let mut other = event.clone();
            other.payload.insert(key.into(), json!(bad));
            let mut m = Materials::default();
            m.include(&other, &owner);
            assert!(m.tool().is_none());
        }
        let mut proof = historical::Evidence::default();
        proof.routed.insert(event.id.clone());
        proof.tool_limit = 3;
        historical::project_observation(&mut event, Some(&proof))?;
        let mut m = Materials::default();
        m.include(&event, &owner);
        assert!(m.tool().is_none());
        Ok(())
    }

    #[test]
    fn cognitive_fork_pins_reject_substitution_and_traversal() -> ResultOf<()> {
        let pin = json!({"path":"paper.md","sha256":"0".repeat(64)});
        let spec = |files: Value| {
            Spec::parse(&json!({"execution":{"profile":"sealed","files":files}}).to_string())
        };
        assert!(spec(json!([pin])).is_ok());
        assert!(spec(json!([pin, pin])).is_err());
        for path in [
            "../secret",
            "/outside",
            "a//b",
            "https://example.org",
            "a/./b",
        ] {
            assert!(spec(json!([{"path":path,"sha256":"0".repeat(64)}])).is_err());
        }
        let req = read::ReadRequest::parse(r#"{"path":"paper.md"}"#)?;
        let r = req.reference().pinned(format!("sha256:{}", "0".repeat(64)));
        let failure = read::read_bytes(
            &r,
            "paper.md",
            None,
            &req,
            b"another version".to_vec(),
            1024,
            &Default::default(),
        )
        .err()
        .unwrap();
        assert!(failure.to_string().starts_with("READ_VERSION_CHANGED"));
        Ok(())
    }
}
