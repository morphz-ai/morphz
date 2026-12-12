//! Bounded, read-only execution inspector. No model requests, task control,
//! history repair or full Thread-detail materialization belong in this path.
use super::*;
use crate::memory::{ExecutionJobFilter, ThreadActivityFlags};

#[derive(Debug)]
pub enum ExecutionRecordsError {
    InvalidQuery,
    NotFound,
    Forbidden,
    Conflict,
}

impl std::fmt::Display for ExecutionRecordsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidQuery => "Execution record query exceeds its bound or has invalid scope",
            Self::NotFound => "Session Thread not found",
            Self::Forbidden => "Thread source does not belong to the selected input",
            Self::Conflict => "Thread scope or generation changed during execution read",
        })
    }
}
impl std::error::Error for ExecutionRecordsError {}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ExecutionRecordsQuery {
    pub thread_id: Option<String>,
    #[serde(default)]
    pub thread_ids: Vec<String>,
    #[serde(default)]
    pub root_turn_ids: Vec<String>,
    #[serde(default)]
    pub include_descendants: bool,
    #[serde(default)]
    pub metadata_only: bool,
    #[serde(default)]
    pub headers_only: bool,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

impl ExecutionRecordsQuery {
    pub fn validate(&self) -> Result<usize, ExecutionRecordsError> {
        let limit = self.limit.unwrap_or(100);
        let ids = self
            .thread_id
            .iter()
            .chain(self.thread_ids.iter())
            .chain(self.root_turn_ids.iter());
        let mut bytes = 0;
        for id in ids {
            bytes += id.len();
            if id.is_empty() || id.len() > 1024 || bytes > 65536 {
                return Err(ExecutionRecordsError::InvalidQuery);
            }
        }
        if !(1..=100).contains(&limit)
            || self.root_turn_ids.len() > 1024
            || self.thread_ids.len() > 100
            || (self.thread_id.is_some() && !self.thread_ids.is_empty())
            || (self.include_descendants && self.thread_id.is_none())
            || (self.metadata_only && self.thread_id.is_none() && self.thread_ids.is_empty())
        {
            return Err(ExecutionRecordsError::InvalidQuery);
        }
        Ok(limit)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecutionRecordThread {
    pub wait_head: Option<crate::memory::wait_head::ThreadWaitHead>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_input_request: Option<crate::user_input::PendingUserInputRequest>,
    pub execution_model: Option<super::ExecutionModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_target: Option<super::ExecutionTargetSummary>,
    pub id: String,
    pub session_id: String,
    pub context_id: String,
    pub root_turn_id: String,
    pub initiating_principal_id: Option<String>,
    pub parent_thread_id: Option<String>,
    pub generation: u64,
    pub revision: u64,
    pub lifecycle: ThreadLifecycle,
    pub control_state: ThreadControlState,
    pub phase: ThreadPhase,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
    pub intent: Option<String>,
    pub response_annotations: Option<ThreadResponseAnnotations>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecutionRecords {
    pub session_id: String,
    pub context_id: String,
    pub selected_thread_id: Option<String>,
    /// Owner-resolved source, independent of a synthetic execution root.
    pub source_root_id: Option<String>,
    pub threads: Vec<ExecutionRecordThread>,
    pub threads_truncated: bool,
    pub jobs: Vec<ExecutionJobRecord>,
    pub job_headers: Vec<crate::memory::job_header::JobHeader>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub target_summaries: HashMap<String, super::ExecutionTargetSummary>,
    pub next_job_cursor: Option<String>,
    pub has_more_jobs: bool,
    pub limit: usize,
}

impl MorphzRuntime {
    pub async fn session_execution_records(
        &self,
        context_id: &str,
        session_id: &str,
        principal_id: &str,
        query: ExecutionRecordsQuery,
    ) -> Result<ExecutionRecords, RuntimeError> {
        let limit = query.validate()?;
        let mut threads = Vec::new();
        let mut threads_truncated = false;
        let mut source_root_id = None;
        if let Some(id) = query.thread_id.as_deref() {
            let family = self
                .inner
                .store
                .read_thread_family_bounded(
                    context_id,
                    session_id,
                    id,
                    if query.include_descendants { 64 } else { 1 },
                )
                .await?
                .ok_or(ExecutionRecordsError::NotFound)?;
            threads = family.threads;
            threads_truncated = query.include_descendants && family.has_more;
            source_root_id = self
                .thread_origins(context_id, &threads[..1])
                .await?
                .remove(id)
                .map(|origin| match origin {
                    ThreadOrigin::Input { source, .. } => source.root_turn_id,
                    ThreadOrigin::Schedule { source_turn_id, .. } => source_turn_id,
                });
            if !query.root_turn_ids.is_empty()
                && !source_root_id
                    .as_ref()
                    .is_some_and(|root| query.root_turn_ids.contains(root))
            {
                return Err(ExecutionRecordsError::Forbidden.into());
            }
        } else if !query.thread_ids.is_empty() {
            threads = self
                .inner
                .store
                .read_thread_headers(context_id, &query.thread_ids)
                .await?;
            if threads.len() != query.thread_ids.iter().collect::<HashSet<_>>().len()
                || threads.iter().any(|thread| thread.session_id != session_id)
            {
                return Err(ExecutionRecordsError::NotFound.into());
            }
        }
        let selected_ids = threads
            .iter()
            .map(|thread| thread.id.clone())
            .collect::<Vec<_>>();
        let filter = ExecutionJobFilter {
            context_id: Some(context_id.to_owned()),
            session_id: Some(session_id.to_owned()),
            thread_ids: selected_ids,
            root_turn_ids: if query.thread_id.is_some() {
                Vec::new()
            } else {
                query.root_turn_ids.clone()
            },
            visible_principal_id: Some(principal_id.to_owned()),
            include_legacy_principal: self.identity().principal_id == principal_id,
            include_terminal: true,
            newest_first: true,
            limit: Some(limit + 1),
            ..Default::default()
        };
        let header_page = if query.headers_only && !query.metadata_only {
            self.inner
                .store
                .read_job_header_page(filter.clone(), query.cursor.as_deref(), limit)
                .await?
        } else {
            Default::default()
        };
        let mut job_headers = header_page.items;
        let mut jobs = if query.metadata_only || query.headers_only {
            Vec::new()
        } else {
            self.inner.store.list_execution_jobs(filter).await?
        };
        let has_more_jobs = header_page.has_more || jobs.len() > limit;
        let next_job_cursor = header_page.next_cursor;
        jobs.truncate(limit);
        if query.thread_id.is_none() && query.thread_ids.is_empty() {
            let ids = jobs
                .iter()
                .map(|job| job.thread_id.clone())
                .chain(job_headers.iter().map(|job| job.thread_id.clone()))
                .collect::<HashSet<_>>();
            threads = self
                .inner
                .store
                .read_thread_headers(context_id, &ids.into_iter().collect::<Vec<_>>())
                .await?;
            threads.retain(|thread| thread.session_id == session_id);
        }
        let ids = threads
            .iter()
            .map(|thread| thread.id.clone())
            .collect::<Vec<_>>();
        let flags = self
            .inner
            .store
            .thread_activity_flags(context_id, &ids)
            .await?
            .into_iter()
            .map(|flags| (flags.thread_id.clone(), flags))
            .collect::<HashMap<_, _>>();
        let outcomes = if query.headers_only || query.metadata_only {
            HashMap::new()
        } else {
            self.inner
                .store
                .list_thread_outcomes(&ids)
                .await?
                .into_iter()
                .map(|outcome| (outcome.thread_id.clone(), outcome))
                .collect::<HashMap<_, _>>()
        };
        let roots = threads
            .iter()
            .map(|thread| thread.root_turn_id.clone())
            .collect::<Vec<_>>();
        let intents = if query.metadata_only || ids.is_empty() {
            HashMap::new()
        } else {
            self.inner
                .store
                .event_input_previews(context_id, &roots)
                .await?
                .into_iter()
                .collect::<HashMap<_, _>>()
        };
        // Keep the authoritative Goal-primary fallback, bounded by returned
        // Thread IDs rather than a Context objective/history scan.
        let mut objective_intents = HashMap::new();
        if !query.metadata_only {
            for thread in &threads {
                if thread.supervision.supervisor_kind
                    == crate::memory::ThreadSupervisorKind::Objective
                    && thread.supervision.origin_evaluation_id.is_none()
                {
                    if let Some(id) = thread.supervision.supervisor_id.as_deref() {
                        if !objective_intents.contains_key(id) {
                            let intent = self
                                .inner
                                .store
                                .get_objective_preview(id)
                                .await?
                                .filter(|objective| objective.context_id == context_id)
                                .map(|objective| {
                                    objective
                                        .stated_objective
                                        .chars()
                                        .take(1000)
                                        .collect::<String>()
                                });
                            objective_intents.insert(id.to_owned(), intent);
                        }
                    }
                }
            }
        }
        let activation_ids = jobs
            .iter()
            .map(|job| job.activation_id.clone())
            .chain(job_headers.iter().map(|job| job.activation_id.clone()))
            .collect::<HashSet<_>>();
        let activations = self
            .inner
            .store
            .list_thread_activations_by_ids(
                context_id,
                &activation_ids.into_iter().collect::<Vec<_>>(),
            )
            .await?;
        let owners = threads
            .iter()
            .filter(|thread| {
                thread.lifecycle == ThreadLifecycle::Open
                    && thread.control_state == ThreadControlState::Active
            })
            .map(|thread| (thread.id.clone(), thread.generation, thread.revision))
            .collect::<Vec<_>>();
        let mut wait_heads = self
            .inner
            .store
            .thread_wait_heads(context_id, &owners)
            .await?
            .into_iter()
            .map(|head| (head.thread_id.clone(), head))
            .collect::<HashMap<_, _>>();
        let mut snapshots = threads
            .into_iter()
            .map(|thread| {
                let activity = flags
                    .get(&thread.id)
                    .cloned()
                    .unwrap_or_else(ThreadActivityFlags::default);
                let phase = crate::scheduler::snapshot::thread_phase_from_activity(
                    &thread,
                    activity.running,
                    activity.runnable,
                    activity.waiting,
                );
                let thread_activations: Vec<SchedulerActivationSnapshot> = activations
                    .iter()
                    .filter(|activation| activation.root_turn_id == thread.root_turn_id)
                    .map(|activation| SchedulerActivationSnapshot {
                        activation: activation.clone(),
                        signals: Vec::new(),
                        jobs: jobs
                            .iter()
                            .filter(|job| job.activation_id == activation.id)
                            .map(|job| SchedulerJobSnapshot {
                                job: job.clone(),
                                approval: None,
                                result: None,
                            })
                            .collect(),
                    })
                    .collect();
                SchedulerThreadSnapshot {
                    dependencies_loaded: false,
                    wait_head: None,
                    dependencies: None,
                    user_input_request: None,
                    execution_model: None,
                    execution_target: None,
                    source: None,
                    response_annotations: None,
                    intent: intents
                        .get(&thread.root_turn_id)
                        .cloned()
                        .or_else(|| {
                            thread
                                .supervision
                                .supervisor_id
                                .as_ref()
                                .and_then(|id| objective_intents.get(id))
                                .cloned()
                                .flatten()
                        })
                        .or(activity.schedule_intent),
                    outcome: outcomes.get(&thread.id).cloned(),
                    job_count: activity
                        .job_count
                        .max(thread_activations.iter().map(|a| a.jobs.len()).sum()),
                    thread,
                    phase,
                    pending_signals: Vec::new(),
                    activations: thread_activations,
                    schedules: Vec::new(),
                }
            })
            .collect::<Vec<_>>();
        self.attach_execution_models(context_id, &mut snapshots)
            .await?;
        let latest_job_targets = flags
            .iter()
            .map(|(thread_id, flag)| (thread_id.clone(), flag.latest_job_target_id.clone()))
            .collect::<HashMap<_, _>>();
        let target_summaries = self
            .attach_execution_record_targets(
                &mut snapshots,
                &latest_job_targets,
                &mut job_headers,
                &jobs,
            )
            .await?;
        if !query.metadata_only && !job_headers.is_empty() {
            self.attach_job_header_command_previews(&mut job_headers)
                .await?;
        }
        self.attach_user_input_requests(context_id, &mut snapshots)
            .await?;
        if !query.metadata_only {
            self.attach_response_annotations_with_headers(context_id, &mut snapshots, &job_headers)
                .await?;
        }
        // Job revisions may change during the read. Immutable scope and
        // generation may not: never combine old annotations with a new Thread.
        let current = self
            .inner
            .store
            .read_thread_headers(context_id, &ids)
            .await?
            .into_iter()
            .map(|thread| (thread.id.clone(), thread))
            .collect::<HashMap<_, _>>();
        if snapshots.iter().any(|snapshot| {
            current.get(&snapshot.thread.id).is_none_or(|now| {
                now.session_id != snapshot.thread.session_id
                    || now.root_turn_id != snapshot.thread.root_turn_id
                    || now.generation != snapshot.thread.generation
                    || now.supervision != snapshot.thread.supervision
                    || now.initiating_principal_id != snapshot.thread.initiating_principal_id
            })
        }) {
            return Err(ExecutionRecordsError::Conflict.into());
        }
        Ok(ExecutionRecords {
            session_id: session_id.to_owned(),
            context_id: context_id.to_owned(),
            selected_thread_id: query.thread_id,
            source_root_id,
            threads_truncated,
            jobs,
            has_more_jobs,
            job_headers,
            target_summaries,
            next_job_cursor,
            limit,
            threads: snapshots
                .into_iter()
                .map(|snapshot| {
                    let thread = snapshot.thread;
                    ExecutionRecordThread {
                        wait_head: wait_heads.remove(&thread.id),
                        user_input_request: snapshot.user_input_request,
                        execution_model: snapshot.execution_model,
                        execution_target: snapshot.execution_target,
                        id: thread.id,
                        session_id: thread.session_id,
                        context_id: thread.context_id,
                        root_turn_id: thread.root_turn_id,
                        initiating_principal_id: thread.initiating_principal_id,
                        parent_thread_id: thread.supervision.parent_thread_id,
                        generation: thread.generation,
                        revision: thread.revision,
                        lifecycle: thread.lifecycle,
                        control_state: thread.control_state,
                        phase: snapshot.phase,
                        created_at: thread.created_at,
                        updated_at: thread.updated_at,
                        intent: snapshot.intent,
                        response_annotations: snapshot.response_annotations,
                    }
                })
                .collect(),
        })
    }

    async fn attach_job_header_command_previews(
        &self,
        headers: &mut [crate::memory::job_header::JobHeader],
    ) -> Result<(), RuntimeError> {
        let mut preview_budget = 1024 * 1024usize;
        let mut cache = HashMap::<String, Option<Value>>::new();
        let authorized_exec_parents = headers
            .iter()
            .filter(|header| header.tool_name == "exec")
            .map(|header| (header.id.clone(), header.clone()))
            .collect::<HashMap<_, _>>();

        for header in headers {
            let tool_name = header.tool_name.as_str();
            if !matches!(
                tool_name,
                "exec"
                    | "exec/background"
                    | "exec_command"
                    | "terminal"
                    | crate::computer_use::TOOL
                    | crate::host_tools::BROWSER_USE
            ) {
                continue;
            }
            let request = read_bounded_job_request_cached(
                &*self.inner.store,
                &mut cache,
                &mut preview_budget,
                &header.context_id,
                &header.session_id,
                &header.thread_id,
                &header.id,
            )
            .await?;
            let Some(request) = request.as_ref() else {
                continue;
            };
            if matches!(
                tool_name,
                crate::computer_use::TOOL | crate::host_tools::BROWSER_USE
            ) {
                header.interaction_action =
                    interaction_action(tool_name, request).map(str::to_owned);
                if tool_name == crate::computer_use::TOOL
                    && crate::browser_edge::is_browser_edge(&header.target_id)
                {
                    continue;
                }
                if tool_name == crate::host_tools::BROWSER_USE {
                    header.computer_tab = observed_tab_key(request);
                }
                if let Some(surface) = crate::computer_use::surface(tool_name, request) {
                    use sha2::{Digest, Sha256};
                    header.computer_action = Some(
                        if tool_name == crate::computer_use::TOOL {
                            "observe"
                        } else {
                            "tab"
                        }
                        .to_string(),
                    );
                    let mut identity = Sha256::new();
                    identity.update(surface.as_bytes());
                    if tool_name == crate::host_tools::BROWSER_USE {
                        // Same tab, new document. Its former capture handle is invalid.
                        if let Some(epoch) = request["epoch"].as_str() {
                            identity.update([0]);
                            identity.update(epoch.as_bytes());
                        }
                    }
                    header.computer_surface = Some(format!("{:x}", identity.finalize()));
                } else if tool_name == crate::computer_use::TOOL && request["action"] == "release" {
                    header.computer_action = Some("release".into());
                }
                continue;
            }
            let mut raw = extract_job_command_text(tool_name, request).map(str::to_owned);
            if raw.is_none() && tool_name == "exec/background" {
                let parent_job_id = request
                    .get("parent_job_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty());
                // A payload reference is not provenance. Use only an exec
                // parent already authorized in this bounded page, with the
                // same Activation, principal, Thread and physical target.
                let parent = parent_job_id.and_then(|id| authorized_exec_parents.get(id));
                if let Some(parent) = parent.filter(|parent| {
                    parent.context_id == header.context_id
                        && parent.session_id == header.session_id
                        && parent.thread_id == header.thread_id
                        && parent.activation_id == header.activation_id
                        && parent.initiating_principal_id == header.initiating_principal_id
                        && parent.target_id == header.target_id
                }) {
                    let parent_request = read_bounded_job_request_cached(
                        &*self.inner.store,
                        &mut cache,
                        &mut preview_budget,
                        &parent.context_id,
                        &parent.session_id,
                        &parent.thread_id,
                        &parent.id,
                    )
                    .await?;
                    if let Some(parent_req) = parent_request.as_ref() {
                        raw = extract_job_command_text("exec", parent_req).map(str::to_owned);
                    }
                }
            }
            if let Some(raw_command) = raw {
                let preview = bounded_command_preview(&raw_command);
                if !preview.is_empty() {
                    header.command_preview = Some(preview);
                }
            }
        }
        Ok(())
    }
}

async fn read_bounded_job_request_cached(
    store: &dyn crate::memory::RuntimeStore,
    cache: &mut HashMap<String, Option<Value>>,
    total_budget: &mut usize,
    context_id: &str,
    session_id: &str,
    thread_id: &str,
    job_id: &str,
) -> Result<Option<Value>, RuntimeError> {
    if let Some(cached) = cache.get(job_id) {
        return Ok(cached.clone());
    }
    let budget = (*total_budget).min(256 * 1024);
    if budget == 0 {
        return Ok(None);
    }
    let loaded = store
        .read_job_projection_request(context_id, session_id, thread_id, job_id, budget)
        .await?;
    *total_budget = total_budget.saturating_sub(loaded.bytes_read);
    let request = if loaded.truncated {
        None
    } else {
        loaded.request
    };
    cache.insert(job_id.to_owned(), request.clone());
    Ok(request)
}

fn interaction_action(tool: &str, request: &Value) -> Option<&'static str> {
    let (name, allowed) = match tool {
        crate::host_tools::BROWSER_USE => (
            request["command"]["type"].as_str()?,
            crate::browser_use::ACTIONS,
        ),
        crate::computer_use::TOOL => (request["action"].as_str()?, crate::computer_use::ACTIONS),
        _ => return None,
    };
    allowed.iter().copied().find(|&action| action == name)
}

// The tab is stable across navigation, the displayed document is not.
// Retire prior observations on close or navigation until a fresh capture.
fn observed_tab_key(request: &Value) -> Option<String> {
    use sha2::{Digest, Sha256};
    if request.get("frame").is_some()
        || request["command"].get("cursor").is_some()
        || !matches!(
            request["command"]["type"].as_str()?,
            "snapshot" | "navigate" | "close"
        )
    {
        return None;
    }
    let id = request["pageId"].as_str()?;
    crate::browser_use::page_id(id)
        .then(|| format!("{:x}", Sha256::digest(format!("tab:{id}").as_bytes())))
}

fn extract_job_command_text<'a>(tool_name: &str, request: &'a Value) -> Option<&'a str> {
    let map = request.as_object()?;
    if tool_name == "terminal" {
        if map.get("action").and_then(Value::as_str) != Some("write") {
            return None;
        }
        return map
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty());
    }
    map.get("command")
        .or_else(|| map.get("cmd"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn contains_secret_key_name(ident_lower: &str) -> bool {
    [
        "api_key",
        "apikey",
        "api-key",
        "token",
        "secret",
        "password",
        "passwd",
        "credential",
    ]
    .iter()
    .any(|kw| ident_lower.contains(kw))
}

fn scan_value_end(bytes: &[u8], start: usize) -> usize {
    if start >= bytes.len() {
        return start;
    }
    let quote = bytes[start];
    if quote == b'"' || quote == b'\'' {
        let mut i = start + 1;
        while i < bytes.len() {
            if quote == b'"' && bytes[i] == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if bytes[i] == quote {
                return i + 1;
            }
            i += 1;
        }
        return bytes.len();
    }
    let mut i = start;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i].is_ascii_whitespace() || matches!(bytes[i], b';' | b'|' | b'&') {
            break;
        }
        i += 1;
    }
    i
}

pub(crate) fn mask_command_secrets(input: &str) -> String {
    let s = input;
    let bytes = s.as_bytes();
    let lower = s.to_ascii_lowercase();
    let lbytes = lower.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;

    while i < bytes.len() {
        // 1. https://user:pass@ or http://user:pass@
        if lbytes[i..].starts_with(b"https://") || lbytes[i..].starts_with(b"http://") {
            let scheme_len = if lbytes[i..].starts_with(b"https://") {
                8
            } else {
                7
            };
            let after_scheme = i + scheme_len;
            let mut j = after_scheme;
            let mut found_at = None;
            while j < bytes.len() && !bytes[j].is_ascii_whitespace() && bytes[j] != b'/' {
                if bytes[j] == b'@' {
                    found_at = Some(j);
                    break;
                }
                j += 1;
            }
            if let Some(at_pos) = found_at {
                if at_pos > after_scheme {
                    out.push_str(&s[i..after_scheme]);
                    out.push_str("[已隐藏]@");
                    i = at_pos + 1;
                    continue;
                }
            }
        }

        // 2. Authorization: ... / Cookie: ...
        if i == 0 || !is_ident_byte(bytes[i - 1]) {
            let hdr_len = if lbytes[i..].starts_with(b"authorization") {
                Some(13)
            } else if lbytes[i..].starts_with(b"cookie") {
                Some(6)
            } else {
                None
            };
            if let Some(hlen) = hdr_len {
                let mut k = i + hlen;
                while k < bytes.len() && matches!(bytes[k], b' ' | b'\t') {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b':' {
                    k += 1;
                    while k < bytes.len() && matches!(bytes[k], b' ' | b'\t') {
                        k += 1;
                    }
                    let mut end = k;
                    while end < bytes.len() && bytes[end] != b'\n' && bytes[end] != b'\r' {
                        end += 1;
                    }
                    out.push_str(&s[i..k]);
                    out.push_str("[已隐藏]");
                    i = end;
                    continue;
                }
            }
        }

        // 3. --api-key / --access-token / --token / --secret / --password / --passwd / --credential / --cookie / --authorization
        if bytes[i..].starts_with(b"--") && (i == 0 || !is_ident_byte(bytes[i - 1])) {
            let matched_flag = [
                "--authorization",
                "--access-token",
                "--access_token",
                "--credential",
                "--password",
                "--api-key",
                "--api_key",
                "--apikey",
                "--passwd",
                "--secret",
                "--cookie",
                "--token",
            ]
            .iter()
            .find(|flag| lbytes[i..].starts_with(flag.as_bytes()));
            if let Some(flag) = matched_flag {
                let after = i + flag.len();
                if after < bytes.len()
                    && (bytes[after] == b'=' || bytes[after].is_ascii_whitespace())
                {
                    let mut k = after + 1;
                    while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                        k += 1;
                    }
                    let end = scan_value_end(bytes, k);
                    if end > k {
                        out.push_str(&s[i..k]);
                        out.push_str("[已隐藏]");
                        i = end;
                        continue;
                    }
                }
            }
        }

        // 4. KEY=... environment / variable assignment
        if is_ident_byte(bytes[i]) && (i == 0 || !is_ident_byte(bytes[i - 1])) {
            let mut id_end = i;
            while id_end < bytes.len() && is_ident_byte(bytes[id_end]) {
                id_end += 1;
            }
            if contains_secret_key_name(&lower[i..id_end]) {
                let mut k = id_end;
                while k < bytes.len() && matches!(bytes[k], b' ' | b'\t') {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b'=' {
                    k += 1;
                    while k < bytes.len() && matches!(bytes[k], b' ' | b'\t') {
                        k += 1;
                    }
                    let end = scan_value_end(bytes, k);
                    if end > k {
                        out.push_str(&s[i..k]);
                        out.push_str("[已隐藏]");
                        i = end;
                        continue;
                    }
                }
            }
        }

        // 5. sk-... / sk-proj-...
        if (bytes[i..].starts_with(b"sk-proj-") || bytes[i..].starts_with(b"sk-"))
            && (i == 0 || !is_ident_byte(bytes[i - 1]))
        {
            let prefix_len = if bytes[i..].starts_with(b"sk-proj-") {
                8
            } else {
                3
            };
            let mut k = i + prefix_len;
            while k < bytes.len()
                && (bytes[k].is_ascii_alphanumeric() || matches!(bytes[k], b'_' | b'-'))
            {
                k += 1;
            }
            if k - (i + prefix_len) >= 12 && (k == bytes.len() || !is_ident_byte(bytes[k])) {
                out.push_str("[已隐藏]");
                i = k;
                continue;
            }
        }

        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn bounded_command_preview(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let bounded_input: String = trimmed.chars().take(12_000).collect();
    let masked = mask_command_secrets(&bounded_input);
    masked.chars().take(600).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppConfig;
    use crate::llm::{Client, Message, Response, ToolDefinition};
    use crate::memory::{
        ExecutionRetrySafety, ExecutionTargetKind, ExecutionTargetRegistration,
        ExecutionTargetStatus, NewExecutionJob, NewSession, NewThread, NewThreadActivation,
        SessionMountKind, ThreadKind, ThreadSupervision,
    };
    use std::sync::Arc;

    struct DummyClient;

    #[async_trait::async_trait]
    impl Client for DummyClient {
        async fn create_completion(
            &self,
            _messages: Vec<Message>,
            _tools: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            Ok(Response {
                content: "ok".to_string(),
                tool_calls: Vec::new(),
            })
        }
    }

    #[test]
    fn tab_header_groups_observations_without_disclosing_input_or_control_handles() {
        let id = "b1b4ece3-9ed1-4be8-bfcb-6901967ac3d9";
        let mut req = serde_json::json!({"pageId":id,"command":{"type":"snapshot"},"epoch":"v1"});
        let k = super::observed_tab_key(&req).unwrap();
        assert_eq!(k.len(), 64);
        assert!(!k.contains(id));
        req["epoch"] = "v2".into();
        assert_eq!(super::observed_tab_key(&req), Some(k.clone()));
        for name in ["navigate", "close"] {
            req["command"]["type"] = name.into();
            assert_eq!(super::observed_tab_key(&req), Some(k.clone()));
        }
        req["command"]["type"] = "fill".into();
        assert!(super::observed_tab_key(&req).is_none());
        assert_eq!(
            super::interaction_action(crate::host_tools::BROWSER_USE, &req),
            Some("fill")
        );
        req["command"]["type"] = "private".into();
        assert!(super::interaction_action(crate::host_tools::BROWSER_USE, &req).is_none());
        assert!(super::interaction_action(crate::computer_use::TOOL, &req).is_none());
        req["command"]["type"] = "snapshot".into();
        req["frame"] = "child".into();
        assert!(super::observed_tab_key(&req).is_none());
    }

    #[test]
    fn command_preview_masks_credentials_and_respects_unicode_bound() {
        let cmd = "API_KEY='secret-one' curl --token \"secret-two\" https://u:pass@example.com/a -H 'Authorization: Bearer secret-three' sk-proj-abcdefghijkl1234";
        let preview = bounded_command_preview(cmd);
        for s in [
            "secret-one",
            "secret-two",
            "pass",
            "secret-three",
            "abcdefghijkl1234",
        ] {
            assert!(
                !preview.contains(s),
                "expected secret '{s}' masked in {preview}"
            );
        }
        assert!(preview.contains("curl"));
        let long = format!("echo {}", "🙂".repeat(700));
        assert_eq!(bounded_command_preview(&long).chars().count(), 600);
    }

    #[test]
    fn command_preview_masks_quoted_and_continued_values() {
        let quoted = r#"echo --token="fixture\"private-suffix" hello"#;
        assert_eq!(
            bounded_command_preview(quoted),
            "echo --token=[已隐藏] hello"
        );
        let multiline = "API_KEY='fixture\nprivate-suffix' echo ready";
        assert_eq!(
            bounded_command_preview(multiline),
            "API_KEY=[已隐藏] echo ready"
        );
        assert_eq!(
            bounded_command_preview(r"echo --password hello\ private-suffix done"),
            "echo --password [已隐藏] done"
        );
    }

    #[tokio::test]
    async fn session_execution_records_populates_targets_and_masked_command_preview_headers_only() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("records.db");
        let mut config = AppConfig::default();
        config.background_task.artifact_dir =
            dir.path().join("stages").to_string_lossy().into_owned();
        let runtime = MorphzRuntime::builder(config, Arc::new(DummyClient))
            .database_path(db.to_string_lossy())
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let store = &runtime.inner.store;
        let id = runtime.identity();
        let session = runtime
            .create_session(NewSession {
                id: "sess-1".into(),
                agent_id: id.agent_id.clone(),
                context_id: id.context_id.clone(),
                parent_session_id: None,
                title: "test".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        store
            .register_execution_target(ExecutionTargetRegistration {
                id: "node-edge-1".into(),
                owner_principal_id: Some(id.principal_id.clone()),
                provider_node_id: None,
                kind: ExecutionTargetKind::EdgeNode,
                name: "mini-m4.local".into(),
                status: ExecutionTargetStatus::Online,
                platform: Some("macos".into()),
                workspace_root: Some("/Users/test".into()),
                capabilities: vec!["exec".into()],
                metadata: json!({}),
                policy_digest: "p".into(),
                last_seen_at: None,
            })
            .await
            .unwrap();
        store
            .ensure_thread(NewThread {
                id: "thread-1".into(),
                agent_id: id.agent_id.clone(),
                context_id: id.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(id.principal_id.clone()),
                root_turn_id: "root-1".into(),
                kind: ThreadKind::Execution,
                executor_kind: "plan".into(),
                executor_id: None,
                target_id: Some("node-edge-1".into()),
                model_alias: None,
                reasoning_effort: None,
                response_annotations: crate::response_annotations::Protocol::Off,
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        store
            .ensure_thread_activation(NewThreadActivation {
                id: "act-1".into(),
                agent_id: id.agent_id.clone(),
                context_id: id.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(id.principal_id.clone()),
                trigger_event_id: "root-1".into(),
                trigger_sequence: 1,
                trigger_kind: "chat/user".into(),
                parent_activation_id: None,
                root_turn_id: "root-1".into(),
            })
            .await
            .unwrap();
        let parent_job = store
            .create_execution_job(NewExecutionJob {
                id: "job-parent".into(),
                activation_id: "act-1".into(),
                thread_id: "thread-1".into(),
                agent_id: id.agent_id.clone(),
                context_id: id.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(id.principal_id.clone()),
                target_id: "node-edge-1".into(),
                tool_call_id: "call-1".into(),
                tool_name: "exec".into(),
                request: json!({"command": "API_KEY=secret123 mo disk --all", "cwd": "/tmp"}),
                retry_safety: ExecutionRetrySafety::Idempotent,
                requires_approval: false,
            })
            .await
            .unwrap();
        store
            .claim_execution_job(
                &parent_job.id,
                parent_job.revision,
                "worker-edge-1",
                "claim-parent",
                chrono::Utc::now() + chrono::Duration::seconds(60),
                None,
            )
            .await
            .unwrap();
        // Verify Edge reserve_edge_background_execution propagates command & cwd from parent
        let reserved_bg = runtime
            .reserve_edge_background_execution(
                "node-edge-1",
                "job-parent",
                "worker-edge-1",
                "claim-tok-1",
                60,
                "edge",
            )
            .await
            .unwrap();
        assert_eq!(
            reserved_bg.request.get("command").and_then(Value::as_str),
            Some("API_KEY=secret123 mo disk --all")
        );
        assert_eq!(
            reserved_bg.request.get("cwd").and_then(Value::as_str),
            Some("/tmp")
        );

        // Legacy Edge exec/background without command directly stored in request
        store
            .create_execution_job(NewExecutionJob {
                id: "job-legacy-bg".into(),
                activation_id: "act-1".into(),
                thread_id: "thread-1".into(),
                agent_id: id.agent_id.clone(),
                context_id: id.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(id.principal_id.clone()),
                target_id: "node-edge-1".into(),
                tool_call_id: "call-1:background-legacy".into(),
                tool_name: "exec/background".into(),
                request: json!({"kind": "background_exec", "parent_job_id": "job-parent"}),
                retry_safety: ExecutionRetrySafety::ReconcileRequired,
                requires_approval: false,
            })
            .await
            .unwrap();

        let records = runtime
            .session_execution_records(
                &id.context_id,
                &session.id,
                &id.principal_id,
                ExecutionRecordsQuery {
                    thread_id: Some("thread-1".into()),
                    headers_only: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert!(records.jobs.is_empty());
        assert_eq!(
            records.threads[0].execution_target.as_ref().unwrap().name,
            "mini-m4.local"
        );
        for bg_id in [&reserved_bg.id, "job-legacy-bg"] {
            let bg = records.job_headers.iter().find(|h| h.id == bg_id).unwrap();
            assert!(!bg.request_loaded);
            assert_eq!(bg.execution_target.as_ref().unwrap().name, "mini-m4.local");
            let preview = bg.command_preview.as_deref().unwrap();
            assert!(preview.contains("mo disk --all"), "preview was: {preview}");
            assert!(!preview.contains("secret123"), "secret leaked in {preview}");
        }
        let mut cursor = None;
        let mut found_legacy = false;
        for _ in 0..records.job_headers.len() {
            let page = runtime
                .session_execution_records(
                    &id.context_id,
                    &session.id,
                    &id.principal_id,
                    ExecutionRecordsQuery {
                        thread_id: Some("thread-1".into()),
                        headers_only: true,
                        limit: Some(1),
                        cursor: cursor.clone(),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            assert_eq!(page.job_headers.len(), 1);
            if page.job_headers[0].id == "job-legacy-bg" {
                assert!(page.job_headers[0].command_preview.is_none());
                found_legacy = true;
                break;
            }
            assert!(page.has_more_jobs && page.next_job_cursor.is_some());
            assert_ne!(page.next_job_cursor, cursor);
            cursor = page.next_job_cursor;
        }
        assert!(found_legacy);
    }
}
