use super::*;

#[derive(Debug, Clone)]
pub(crate) struct EdgeBackgroundTaskContext {
    pub task_id: String,
}

pub(crate) async fn mark_physical_side_effect(
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let acknowledgement = match CURRENT_PHYSICAL_SIDE_EFFECT.try_with(|sender| {
        let (acknowledge, acknowledged) = tokio::sync::oneshot::channel();
        sender
            .send(acknowledge)
            .map(|_| acknowledged)
            .map_err(|_| "Physical side-effect coordinator is closed")
    }) {
        Ok(Ok(acknowledged)) => Some(acknowledged),
        Ok(Err(error)) => return Err(error.into()),
        // In-process execution already crossed the durable ExecutionJob
        // boundary before invoking the Tool. Only Edge needs this additional
        // transport acknowledgement.
        Err(_) => None,
    };
    if let Some(acknowledged) = acknowledgement {
        acknowledged
            .await
            .map_err(|_| "Physical side-effect boundary was not persisted")?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct ToolOutputChunk {
    pub stream: EdgeOutputStream,
    pub text: String,
}

/// Typed, heap-allocated result produced by one tool execution.
///
/// `text` is the durable, recallable observation. `model_attachments` are an
/// ephemeral transport payload: the Orchestrator imports them into its
/// content-addressed model-input store before the result Event is committed,
/// then only stable references remain in persisted Events. This keeps binary data
/// out of Context while allowing the next model Attempt to receive native
/// multimodal content. Keeping this result behind a `Box` also prevents rich
/// tool payload support from enlarging every nested Runtime future.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolExecutionResult {
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_attachments: Vec<ModelAttachment>,
    /// Set only by the executor that published the committed change. Never
    /// accept provenance through the generic transport envelope.
    #[serde(skip)]
    pub(crate) file_commit: Option<super::file_commit::Link>,
}

impl ToolExecutionResult {
    const TRANSPORT_VERSION: u64 = 1;

    pub fn text(text: impl Into<String>) -> Box<Self> {
        Box::new(Self {
            text: text.into(),
            model_attachments: Vec::new(),
            file_commit: None,
        })
    }

    pub fn with_attachments(
        text: impl Into<String>,
        model_attachments: Vec<ModelAttachment>,
    ) -> Box<Self> {
        Box::new(Self {
            text: text.into(),
            model_attachments,
            file_commit: None,
        })
    }

    /// Versioned wire representation used only by string-only Edge/SSH
    /// transports. Plain text remains plain text for backward compatibility.
    pub fn encode_transport(&self) -> Result<String, serde_json::Error> {
        if self.model_attachments.is_empty() {
            return Ok(self.text.clone());
        }
        serde_json::to_string(&serde_json::json!({
            "_morphz_tool_result": {
                "version": Self::TRANSPORT_VERSION,
                "text": self.text,
                "model_attachments": self.model_attachments,
            }
        }))
    }

    pub fn decode_transport(value: String) -> Box<Self> {
        let Some(envelope) = serde_json::from_str::<serde_json::Value>(&value)
            .ok()
            .and_then(|value| value.get("_morphz_tool_result").cloned())
        else {
            return Self::text(value);
        };
        if envelope.get("version").and_then(serde_json::Value::as_u64)
            != Some(Self::TRANSPORT_VERSION)
        {
            return Self::text(value);
        }
        let Some(text) = envelope.get("text").and_then(serde_json::Value::as_str) else {
            return Self::text(value);
        };
        let Some(model_attachments) = envelope
            .get("model_attachments")
            .cloned()
            .and_then(|attachments| serde_json::from_value(attachments).ok())
        else {
            return Self::text(value);
        };
        Self::with_attachments(text, model_attachments)
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(in crate::tool) enum PrincipalArgs {
    VerifyIdentity {
        claimed_principal_id: String,
    },
    ListSessions {
        cursor: Option<String>,
        limit: Option<usize>,
    },
    VerifySession {
        session_id: String,
    },
}

impl PrincipalArgs {
    pub(in crate::tool) fn action(&self) -> &'static str {
        match self {
            Self::VerifyIdentity { .. } => "verify_identity",
            Self::ListSessions { .. } => "list_sessions",
            Self::VerifySession { .. } => "verify_session",
        }
    }
}

pub struct PrincipalTool {
    pub(in crate::tool) sessions: Arc<dyn SessionStore>,
}

impl PrincipalTool {
    pub fn new(sessions: Arc<dyn SessionStore>) -> Self {
        Self { sessions }
    }

    pub(in crate::tool) async fn active_route(
        &self,
    ) -> Result<
        Option<(String, crate::memory::SessionRecord)>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        let session_id = CURRENT_SESSION_ID
            .try_with(Clone::clone)
            .map_err(|_| "principal requires an active Session route")?;
        let principal_id = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();
        let Some(principal_id) = principal_id else {
            return Ok(None);
        };
        let Some(session) = self.sessions.get_session(&session_id).await? else {
            return Err(format!("active Session '{session_id}' does not exist").into());
        };
        if !self
            .sessions
            .verify_session_principal(&session_id, &principal_id)
            .await?
        {
            return Ok(None);
        }
        Ok(Some((principal_id, session)))
    }
}

#[async_trait::async_trait]
impl Tool for PrincipalTool {
    fn name(&self) -> &str {
        "principal"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "Inspect Runtime Principal identity boundaries (active Principal is Runtime-owned). verify_identity checks a claimed Principal ID; list_sessions lists this Principal's Sessions in the Agent; verify_session checks ownership of session_id.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["verify_identity", "list_sessions", "verify_session"]
                    },
                    "claimed_principal_id": {
                        "type": "string",
                        "minLength": 1,
                        "description": "For verify_identity"
                    },
                    "cursor": {"type":"string","maxLength":2048,"description":"For list_sessions"},
                    "limit": {"type":"integer","minimum":1,"maximum":200,"description":"Default 50 (list_sessions)"},
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "description": "For verify_session"
                    }
                },
                "required": ["action"],
                "additionalProperties": false
            }),
        }
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: PrincipalArgs = serde_json::from_str(arguments)?;
        let action = args.action();
        let Some((active_principal_id, active_session)) = self.active_route().await? else {
            return Ok(serde_json::json!({
                "action": action,
                "available": false,
                "reason": "no_active_principal",
                "authority": "runtime"
            })
            .to_string());
        };
        let result = match args {
            PrincipalArgs::VerifyIdentity {
                claimed_principal_id,
            } => {
                let claimed = claimed_principal_id.trim();
                if claimed.is_empty() {
                    return Err("claimed_principal_id must not be empty".into());
                }
                serde_json::json!({
                    "action": "verify_identity",
                    "verified": claimed == active_principal_id,
                    "claimed_principal_id": claimed,
                    "active_principal_id": active_principal_id,
                    "session_binding_valid": true,
                    "authority": "runtime"
                })
            }
            PrincipalArgs::ListSessions { cursor, limit } => {
                let page = self
                    .sessions
                    .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
                        kind: crate::memory::RuntimeDirectoryKind::Sessions,
                        principal_id: Some(active_principal_id.clone()),
                        agent_id: Some(active_session.agent_id.clone()),
                        cursor,
                        limit: limit.unwrap_or(50),
                        ..Default::default()
                    })
                    .await?;
                serde_json::json!({
                    "action":"list_sessions","principal_id":active_principal_id,
                    "agent_id":active_session.agent_id,
                    "session_ids":page.sessions.into_iter().map(|session|session.id).collect::<Vec<_>>(),
                    "has_more":page.has_more,"next_cursor":page.next_cursor,
                    "authority":"runtime"
                })
            }
            PrincipalArgs::VerifySession {
                session_id: candidate_id,
            } => {
                let candidate_id = candidate_id.trim();
                if candidate_id.is_empty() {
                    return Err("session_id must not be empty".into());
                }
                let belongs = match self.sessions.get_session(candidate_id).await? {
                    Some(candidate) if candidate.agent_id == active_session.agent_id => {
                        self.sessions
                            .verify_session_principal(candidate_id, &active_principal_id)
                            .await?
                    }
                    _ => false,
                };
                serde_json::json!({
                    "action": "verify_session",
                    "session_id": candidate_id,
                    "belongs": belongs,
                    "principal_id": active_principal_id,
                    "authority": "runtime"
                })
            }
        };
        Ok(result.to_string())
    }
}

#[derive(Debug, Clone)]
pub struct ToolCausalRoute {
    pub thread_id: String,
    pub activation_id: String,
    /// Physical Provider request that selected this tool call. This remains
    /// distinct from `activation_id`, which owns persistence and recovery.
    pub model_attempt_id: Option<String>,
    pub root_turn_id: String,
    pub trigger_event_id: String,
    pub trigger_sequence: u64,
}

/// Durable identity of the physical tool invocation currently crossing the
/// reality boundary. Long-running tools may derive a child ExecutionJob from
/// this identity when ownership outlives the immediate Function Call.
#[derive(Debug, Clone)]
pub struct ToolExecutionJobContext {
    pub parent_job_id: String,
    pub activation_id: String,
    pub thread_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    pub target_id: String,
    pub tool_call_id: String,
}

pub(in crate::tool) fn extend_causal_route(
    payload: &mut serde_json::Map<String, serde_json::Value>,
    route: Option<&ToolCausalRoute>,
) {
    let Some(route) = route else {
        return;
    };
    payload.insert("thread_id".to_string(), serde_json::json!(route.thread_id));
    payload.insert(
        "activation_id".to_string(),
        serde_json::json!(route.activation_id),
    );
    payload.insert(
        "root_turn_id".to_string(),
        serde_json::json!(route.root_turn_id),
    );
    payload.insert(
        "trigger_event_id".to_string(),
        serde_json::json!(route.trigger_event_id),
    );
    payload.insert(
        "trigger_sequence".to_string(),
        serde_json::json!(route.trigger_sequence),
    );
}

pub(crate) fn current_approval_context() -> ApprovalContext {
    let route = CURRENT_CAUSAL_ROUTE.try_with(Clone::clone).ok().flatten();
    ApprovalContext {
        session_id: CURRENT_SESSION_ID
            .try_with(Clone::clone)
            .unwrap_or_default(),
        context_id: CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .unwrap_or_default(),
        attempt_id: CURRENT_ATTEMPT_ID
            .try_with(Clone::clone)
            .unwrap_or_default(),
        thread_id: route
            .as_ref()
            .map(|route| route.thread_id.clone())
            .unwrap_or_default(),
        root_turn_id: route
            .as_ref()
            .map(|route| route.root_turn_id.clone())
            .unwrap_or_default(),
        trigger_event_id: route
            .as_ref()
            .map(|route| route.trigger_event_id.clone())
            .unwrap_or_default(),
        trigger_sequence: route
            .as_ref()
            .map(|route| route.trigger_sequence)
            .unwrap_or_default(),
    }
}

pub(in crate::tool) fn approval_context() -> ApprovalContext {
    current_approval_context()
}

pub(in crate::tool) fn broker_from_config(config: Arc<PermissionConfig>) -> Arc<PermissionBroker> {
    let profile = PermissionProfile::from_config(&config)
        .unwrap_or_else(|error| panic!("invalid PermissionConfig: {error}"));
    Arc::new(PermissionBroker::new(
        Arc::new(profile),
        Arc::new(DenyAllApprovalProvider::new(
            "the current tool has no out-of-bound permission approval provider",
        )),
    ))
}

#[async_trait::async_trait]
pub trait Tool: Send + Sync {
    /// Host adapters are loaded before the per-Runtime broker exists. A
    /// shared registration may bind a private, policy-aware copy per Runtime.
    fn bind_runtime_permissions(&self, _broker: &Arc<PermissionBroker>) -> Option<Arc<dyn Tool>> {
        None
    }
    fn name(&self) -> &str;
    fn definition(&self) -> ToolDefinition;
    /// Suppress a redundant view only inside the already authorized Work
    /// scope. This cannot add tools or modify the execution policy.
    fn redundant_with_exec(&self, _session: &str, _principal: Option<&str>) -> bool {
        false
    }
    /// A presentation-only projection. Execution, Yao and permission checks
    /// always retain the original registered contract.
    fn model_projection(&self, _models: &[crate::llm::ProjectionModel]) -> Option<ToolDefinition> {
        None
    }
    /// Runtime execution ownership. Physical tools must be materialized as a
    /// durable ExecutionJob before `execute` may cross a reality boundary.
    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::PhysicalJob
    }
    /// A multiplexed tool may serve a pure, inline operation without planning
    /// a physical Job. Classify the original arguments before target stripping.
    fn execution_class_for_arguments(&self, _arguments: &str) -> ToolExecutionClass {
        self.execution_class()
    }
    /// Default physical routing and the shape advertised in the tool catalog.
    fn execution_routing(&self) -> ToolExecutionRouting {
        ToolExecutionRouting::ThreadTarget
    }
    /// Classify an invocation before resolving or binding any physical target.
    /// Arguments do not give the model authority to select a Runtime service.
    fn execution_routing_for_arguments(
        &self,
        _arguments: &str,
    ) -> Result<ToolExecutionRouting, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self.execution_routing())
    }
    /// Conservative restart policy for a physical Action. Tools should opt in
    /// to idempotent replay only when repeating the exact causal request is safe.
    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::AtMostOnce
    }
    /// Pure, host-owned classification of this exact request. Multiplexed
    /// tools may have read/idempotent operations alongside irreversible ones.
    /// Runtime freezes this result in the Job; model-supplied retry flags are
    /// never authority to change it or to upgrade an existing Job.
    fn retry_safety_for_arguments(&self, _arguments: &str) -> ExecutionRetrySafety {
        self.retry_safety()
    }
    /// Decoded single-artifact ceiling for tools that can return model-visible
    /// binary input. Execution backends use this to preserve the same policy
    /// on local, Managed SSH and Edge targets.
    fn max_model_input_attachment_bytes(&self) -> Option<usize> {
        None
    }
    /// Pure preflight for the exact capability delta this invocation would
    /// request before crossing a physical boundary. Runtime persists and
    /// resolves this requirement before claiming the ExecutionJob.
    fn approval_requirement(
        &self,
        _arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(None)
    }
    /// Whether this tool needs per-route projection on the request-local
    /// ToolDefinition copy before sending Work tools to the model.
    fn has_route_definition_projection(&self) -> bool {
        false
    }
    /// Project route-scoped availability onto a cloned ToolDefinition copy.
    /// Must preserve `definition.name` and Registry-injected parameters.
    async fn project_definition_for_route(
        &self,
        _route: &ToolExecutionJobContext,
        _definition: &mut ToolDefinition,
    ) {
    }
    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>>;

    /// Rich execution path used by Runtime-owned dispatch. Existing tools
    /// remain text-only by default; multimodal tools override this method
    /// without forcing every implementation to manufacture an envelope.
    async fn execute_result(
        &self,
        arguments: &str,
    ) -> Result<Box<ToolExecutionResult>, Box<dyn std::error::Error + Send + Sync>> {
        self.execute(arguments).await.map(ToolExecutionResult::text)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolExecutionClass {
    /// Atomic Runtime/Context control transaction; no separate physical Job.
    LogicalInline,
    /// Reality-facing operation whose lifecycle belongs to ExecutionJob.
    PhysicalJob,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolExecutionRouting {
    ThreadTarget,
    TargetInspection,
    ArtifactTransfer,
    /// Host-owned extensions (`host_*` from `MORPHZ_HOST_TOOLS_FILE`) always
    /// execute on `target-default` inside the Runtime host, never on an
    /// Edge/SSH node and without reading or binding Thread target affinity.
    RuntimeHost,
    /// A built-in public URL read, not a file read. Available on the Runtime
    /// host even when user-controlled local filesystem execution is disabled.
    PublicWebRead,
    /// Runtime-owned attachment or trusted registered read-only source.
    ResourceHost,
    /// Trusted registered search source; never routed to a workspace node.
    SearchHost,
    /// An exact ResourceRef names an authorized node without rebinding the Thread.
    SourceTarget,
}

impl ToolExecutionRouting {
    pub(crate) fn uses_runtime_host(self) -> bool {
        matches!(
            self,
            Self::RuntimeHost | Self::PublicWebRead | Self::ResourceHost | Self::SearchHost
        )
    }

    pub(crate) fn accepts_explicit_target(self, target: &str) -> bool {
        self == Self::RuntimeHost && target == crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
    }
}

pub struct Registry {
    pub(in crate::tool) tools: RwLock<HashMap<String, RegisteredTool>>,
    /// Execution-only compatibility names. Aliases deliberately do not appear
    /// in fresh model tool definitions, but persisted calls from an older
    /// Runtime can still resume safely after a rename.
    pub(in crate::tool) aliases: RwLock<HashMap<String, Arc<dyn Tool>>>,
}

pub(in crate::tool) struct RegisteredTool {
    pub(in crate::tool) tool: Arc<dyn Tool>,
    pub(in crate::tool) definition: ToolDefinition,
}

impl Default for Registry {
    fn default() -> Self {
        Self::new()
    }
}

impl Registry {
    pub fn new() -> Self {
        Self {
            tools: RwLock::new(HashMap::new()),
            aliases: RwLock::new(HashMap::new()),
        }
    }

    pub fn register(&self, tool: Arc<dyn Tool>) {
        let name = tool.name().to_string();
        let definition = tool.definition();
        self.tools
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(name, RegisteredTool { tool, definition });
    }

    pub fn register_alias(&self, alias: impl Into<String>, tool: Arc<dyn Tool>) {
        self.aliases
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(alias.into(), tool);
    }

    pub fn get(&self, name: &str) -> Option<Arc<dyn Tool>> {
        self.tools
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(name)
            .map(|entry| Arc::clone(&entry.tool))
            .or_else(|| {
                self.aliases
                    .read()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .get(name)
                    .map(Arc::clone)
            })
    }

    pub fn definitions(&self) -> Vec<ToolDefinition> {
        self.tools
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .map(|entry| {
                let mut definition = match entry.definition.name.as_str() {
                    "delegate" | "objective_create" | "schedule_tx" => entry.tool.definition(),
                    _ => entry.definition.clone(),
                };
                if entry.tool.execution_class() == ToolExecutionClass::PhysicalJob {
                    let target_description = match entry.tool.execution_routing() {
                        ToolExecutionRouting::ThreadTarget => {
                            Some("Target ID (omit=inherit/target-default)")
                        }
                        ToolExecutionRouting::TargetInspection => {
                            Some("Target ID to inspect (omit=active/default; no rebind)")
                        }
                        ToolExecutionRouting::ArtifactTransfer
                        | ToolExecutionRouting::RuntimeHost
                        | ToolExecutionRouting::ResourceHost
                        | ToolExecutionRouting::SearchHost
                        | ToolExecutionRouting::SourceTarget
                        | ToolExecutionRouting::PublicWebRead => None,
                    };
                    if let Some(description) = target_description {
                        if let Some(properties) = definition
                            .parameters
                            .get_mut("properties")
                            .and_then(serde_json::Value::as_object_mut)
                        {
                            properties.insert(
                                "target".to_string(),
                                serde_json::json!({
                                    "type": "string",
                                    "description": description
                                }),
                            );
                        }
                    }
                }
                definition
            })
            .collect()
    }

    /// Stable capability projection for Execution Target discovery. Logical
    /// Context/Scheduler tools never appear in a physical Target descriptor.
    pub fn physical_tool_names(&self) -> Vec<String> {
        let mut names = self
            .tools
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .filter(|(_, entry)| entry.tool.execution_class() == ToolExecutionClass::PhysicalJob)
            .filter(|(name, _)| match name.as_str() {
                crate::computer_use::TOOL => crate::computer_use::installed(),
                crate::host_tools::BROWSER_USE => crate::browser_use::paired(),
                n if crate::mobile_sandbox::is_mobile_sandbox_tool(n) => false,
                _ => true,
            })
            .map(|(name, _)| name.clone())
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    /// Physical host-extension tools (`RuntimeHost`) always routed to
    /// `target-default` even when `local_enabled = false`.
    pub fn runtime_host_tool_names(&self) -> Vec<String> {
        let mut names = self
            .tools
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .filter(|(_, entry)| {
                entry.tool.execution_class() == ToolExecutionClass::PhysicalJob
                    && entry.tool.execution_routing() == ToolExecutionRouting::RuntimeHost
            })
            .map(|(name, _)| name.clone())
            .collect::<Vec<_>>();
        names.sort();
        names
    }
}
