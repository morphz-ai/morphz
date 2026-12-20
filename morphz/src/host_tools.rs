//! Explicit, host-owned loopback/local-IPC tool adapters. Project configuration cannot
//! install tools or supply their credentials. Calls remain physical jobs.
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::Path,
    sync::Arc,
    time::Duration,
};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::tool::resource_read::{
    host_namespace, ReadSource, ReadSourceReply, ReadSourceRequest, ReadView,
};
use crate::tool::resource_search::{SearchSource, SearchSourceReply, SearchSourceRequest};
use crate::{
    llm::ToolDefinition,
    memory::{DelegationStatus, ExecutionRetrySafety, SessionStore},
    tool::{Tool, ToolExecutionJobContext, CURRENT_EXECUTION_JOB},
};

type Error = Box<dyn std::error::Error + Send + Sync>;
pub(crate) mod browser;
mod projection;
use projection::HostDefinition;
pub(crate) const BROWSER_USE: &str = "browser_use";
const MAX_MANIFEST: u64 = 256 * 1024;
const MAX_RESPONSE: usize = 2 * 1024 * 1024;
pub(crate) const MORPHZ_HOST_TOOL: &str = "host_morphz";

tokio::task_local! {
    pub(crate) static CURRENT_HOST_DELEGATION_STORE: Option<(Arc<dyn SessionStore>, usize)>;
}

fn default_transport_timeout_secs() -> u64 {
    20
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    protocol: u32,
    #[serde(default)]
    tools: Vec<Registration>,
    #[serde(default)]
    read_sources: Vec<SourceRegistration>,
    #[serde(default)]
    search_sources: Vec<SearchSourceRegistration>,
    #[serde(default)]
    formats: Vec<crate::session_io::Descriptor>,
}

#[derive(Default)]
pub struct HostExtensions {
    pub tools: Vec<Arc<dyn Tool>>,
    pub formats: Vec<crate::session_io::Descriptor>,
    pub read_sources: Vec<Arc<dyn ReadSource>>,
    pub search_sources: Vec<Arc<dyn SearchSource>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SourceRegistration {
    namespace: String,
    protocol: u32,
    views: Vec<ReadView>,
    // A read-only provider may supply its own private endpoint. Providers
    // already exposed by the Host share a named transport with native search.
    transport: Option<Registration>,
    transport_tool: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchSourceRegistration {
    namespace: String,
    protocol: u32,
    /// Refer to an existing transport without repeating its schema or credential.
    transport_tool: String,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    #[serde(default)]
    endpoint: String,
    #[serde(default)]
    ipc_path: Option<String>,
    token: String,
    /// Total request and response deadline set by the trusted Host, not the model.
    #[serde(default = "default_transport_timeout_secs")]
    transport_timeout_secs: u64,
    context_ids: Vec<String>,
    #[serde(default)]
    context_id_prefixes: Vec<String>,
    /// Trusted Host opt-in, not part of model-visible parameters. Every
    /// selector in a rule must match a string at the exact JSON Pointer.
    /// Empty/wildcard policies are forbidden. Undeclared requests remain
    /// at-most-once; the Host must enforce idempotency by durable job/call ID.
    #[serde(default)]
    idempotent_requests: Vec<BTreeMap<String, String>>,
    definition: HostDefinition,
}

impl Registration {
    fn retry_safety_for_arguments(&self, arguments: &str) -> ExecutionRetrySafety {
        let Ok(arguments) = serde_json::from_str::<Value>(arguments) else {
            return ExecutionRetrySafety::AtMostOnce;
        };
        if self.idempotent_requests.iter().any(|rule| {
            !rule.is_empty()
                && rule.iter().all(|(pointer, expected)| {
                    arguments.pointer(pointer).and_then(Value::as_str) == Some(expected.as_str())
                })
        }) {
            ExecutionRetrySafety::Idempotent
        } else {
            ExecutionRetrySafety::AtMostOnce
        }
    }
    fn validate_transport(&self) -> Result<(), Error> {
        if !(1..=300).contains(&self.transport_timeout_secs) {
            return Err("host tool transport timeout must be between 1 and 300 seconds".into());
        }
        if let Some(_path) = &self.ipc_path {
            if !self.endpoint.is_empty() {
                return Err("host tool must select exactly one transport".into());
            }
            #[cfg(unix)]
            {
                let path = Path::new(_path);
                if !path.is_absolute()
                    || path.as_os_str().len() > 103
                    || path.components().any(|c| {
                        matches!(
                            c,
                            std::path::Component::ParentDir | std::path::Component::CurDir
                        )
                    })
                    || path.to_string_lossy().chars().any(char::is_control)
                {
                    return Err(
                        "host tool IPC requires a bounded absolute local socket path".into(),
                    );
                }
                return Ok(());
            }
            #[cfg(not(unix))]
            return Err("host tool local IPC is not supported on this platform".into());
        }
        let url = reqwest::Url::parse(&self.endpoint).map_err(|_| "invalid host tool endpoint")?;
        // Numeric loopback only: no DNS rebinding, remote hosts, proxies or redirects.
        if url.scheme() != "http"
            || url.host_str() != Some("127.0.0.1")
            || url.port().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("host tools require an explicit numeric loopback HTTP endpoint".into());
        }
        Ok(())
    }
    fn allows_context(&self, id: &str) -> bool {
        self.context_ids.iter().any(|exact| exact == id)
            || self
                .context_id_prefixes
                .iter()
                .any(|prefix| id.len() > prefix.len() && id.starts_with(prefix))
    }
}

#[derive(Clone)]
struct HostTool {
    permissions: Option<Arc<crate::permission::PermissionBroker>>,
    registration: Registration,
    client: reqwest::Client,
    #[cfg(unix)]
    owner: Option<u32>,
}

struct HostReadSource {
    namespace: String,
    views: Vec<ReadView>,
    transport: HostTool,
}

struct HostSearchSource {
    namespace: String,
    transport: HostTool,
}

#[async_trait::async_trait]
impl SearchSource for HostSearchSource {
    fn namespace(&self) -> &str {
        &self.namespace
    }

    fn discovery_group(&self) -> Option<&str> {
        Some(self.transport.name())
    }

    async fn list_enabled_sources(
        &self,
        route: &ToolExecutionJobContext,
    ) -> Result<Option<Vec<String>>, Error> {
        if route.initiating_principal_id.is_none()
            || route.session_id.is_empty()
            || route.thread_id.is_empty()
        {
            return Ok(Some(Vec::new()));
        }
        if !(self
            .transport
            .registration
            .allows_context(&route.context_id)
            || self.transport.allows_delegated_origin(route).await?)
        {
            return Ok(Some(Vec::new()));
        }
        let bytes = self
            .transport
            .request(
                route,
                json!({"action":"native-search-sources","sources":{"protocol":1}}),
            )
            .await
            .map_err(|_| "SEARCH_SOURCE_UNAVAILABLE: search Host did not return enabled sources")?;
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct EnabledSourcesReply {
            protocol: u32,
            sources: Vec<String>,
        }
        let reply: EnabledSourcesReply = serde_json::from_slice(&bytes)
            .map_err(|_| "SEARCH_UPSTREAM_INVALID: Host returned invalid enabled search sources")?;
        if reply.protocol != 1 || reply.sources.len() > 16 {
            return Err(
                "SEARCH_UPSTREAM_INVALID: Host returned invalid enabled search sources".into(),
            );
        }
        Ok(Some(reply.sources))
    }

    async fn search(
        &self,
        route: &ToolExecutionJobContext,
        input: SearchSourceRequest,
    ) -> Result<SearchSourceReply, Error> {
        // Only the registered public search adapter can use this path. Keep
        // the child's original Job route for the Host's own authority check.
        if input.source != self.namespace
            || !(self
                .transport
                .registration
                .allows_context(&route.context_id)
                || self.transport.allows_delegated_origin(route).await?)
        {
            return Err("SEARCH_FORBIDDEN: source is not authorized for this Context".into());
        }
        let bytes = self
            .transport
            .request(route, json!({"action":"native-search","search":input}))
            .await
            .map_err(|_| "SEARCH_SOURCE_UNAVAILABLE: search Host did not return a receipt")?;
        serde_json::from_slice(&bytes)
            .map_err(|_| "SEARCH_UPSTREAM_INVALID: Host returned no valid search page".into())
    }
}

#[async_trait::async_trait]
impl ReadSource for HostReadSource {
    fn namespace(&self) -> &str {
        &self.namespace
    }
    fn views(&self) -> &[ReadView] {
        &self.views
    }
    async fn read(
        &self,
        route: &ToolExecutionJobContext,
        input: ReadSourceRequest,
    ) -> Result<ReadSourceReply, Error> {
        // This only authorizes reaching the owner's Reader adapter. The Host
        // re-resolves the parent and checks the book and revision on every page.
        if !self
            .transport
            .registration
            .allows_context(&route.context_id)
            && !(self.namespace == "host:morphz-objects"
                && self.transport.allows_delegated_origin(route).await?)
        {
            return Err("READ_FORBIDDEN: Host resource is not visible in this Context".into());
        }
        let bytes = self
            .transport
            .request(route, json!({"action":"native-read","read":input}))
            .await?;
        serde_json::from_slice(&bytes).map_err(|_| {
            "READ_UPSTREAM_INVALID: Host did not return a valid native representation".into()
        })
    }
}

#[cfg(unix)]
fn private_ipc_parent(path: &Path, owner: u32) -> Result<(), Error> {
    use std::os::unix::fs::MetadataExt;
    let parent = path.parent().ok_or("invalid IPC parent")?;
    let meta = fs::symlink_metadata(parent).map_err(|_| "cannot read IPC parent")?;
    if !meta.is_dir()
        || meta.uid() != owner
        || meta.mode() & 0o077 != 0
        || fs::canonicalize(parent).map_err(|_| "cannot resolve IPC parent")? != parent
    {
        return Err("host tool IPC parent must be private to the manifest owner".into());
    }
    Ok(())
}

impl HostTool {
    /// Route only explicitly supported reads and public searches to the
    /// originating Host. It must recheck the input and current permissions.
    async fn allows_delegated_origin(
        &self,
        route: &ToolExecutionJobContext,
    ) -> Result<bool, Error> {
        if self.name() != MORPHZ_HOST_TOOL {
            return Ok(false);
        }
        let Some(principal) = route.initiating_principal_id.as_deref() else {
            return Ok(false);
        };
        let Some((store, depth)) = CURRENT_HOST_DELEGATION_STORE
            .try_with(Clone::clone)
            .ok()
            .flatten()
        else {
            return Ok(false);
        };
        let mut session = route.session_id.clone();
        let mut context = route.context_id.clone();
        for _ in 0..depth.clamp(1, 64) {
            let Some(delegation) = store.get_delegation_by_child_session(&session).await? else {
                return Ok(false);
            };
            if delegation.status != DelegationStatus::Running
                || delegation.child_context_id != context
                || delegation.agent_id != route.agent_id
                || delegation.initiating_principal_id.as_deref() != Some(principal)
                || !store.verify_session_principal(&session, principal).await?
            {
                return Ok(false);
            }
            session = delegation.parent_session_id;
            context = delegation.parent_context_id;
            if self.registration.allows_context(&context) {
                return store.verify_session_principal(&session, principal).await;
            }
        }
        Ok(false)
    }

    #[cfg(unix)]
    async fn local_request(&self, path: &str, request: &Value) -> Result<Vec<u8>, Error> {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let path = Path::new(path);
        let owner = self.owner.ok_or("IPC manifest has no pinned owner")?;
        private_ipc_parent(path, owner)?;
        let meta = fs::symlink_metadata(path).map_err(|_| "host tool IPC is unavailable")?;
        if !meta.file_type().is_socket() || meta.uid() != owner {
            return Err("host tool IPC path is not an owner-controlled socket".into());
        }
        let bytes = serde_json::to_vec(
            &json!({ "protocol": 1, "token": self.registration.token, "request": request }),
        )?;
        if bytes.len() > 4 * 1024 * 1024 {
            return Err("host tool IPC request exceeds limit".into());
        }
        let operation = async {
            let mut socket = tokio::net::UnixStream::connect(path).await?;
            // Peer credentials prevent a path replacement from redirecting the private token.
            if socket.peer_cred()?.uid() != owner {
                return Err::<Vec<u8>, Error>("host tool IPC peer owner differs".into());
            }
            socket.write_u32(bytes.len() as u32).await?;
            socket.write_all(&bytes).await?;
            let length = socket.read_u32().await? as usize;
            if length == 0 || length > MAX_RESPONSE {
                return Err("host tool IPC response exceeds limit".into());
            }
            let mut result = vec![0; length];
            socket.read_exact(&mut result).await?;
            let mut extra = [0u8; 1];
            if socket.read(&mut extra).await? != 0 {
                return Err("host tool IPC returned multiple frames".into());
            }
            Ok(result)
        };
        let result = tokio::time::timeout(
            Duration::from_secs(self.registration.transport_timeout_secs),
            operation,
        )
        .await
        .map_err(|_| {
            "host tool IPC timed out; result is unknown, reconcile before repeating a write"
        })?
        .map_err(|_| {
            "host tool IPC failed; result is unknown, reconcile before repeating a write"
        })?;
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Reply {
            protocol: u32,
            ok: bool,
            value: Option<Value>,
            code: Option<String>,
        }
        let reply: Reply =
            serde_json::from_slice(&result).map_err(|_| "invalid host tool IPC response")?;
        if reply.protocol != 1 || (reply.ok && reply.code.is_some()) {
            return Err("invalid host tool IPC response".into());
        }
        if !reply.ok {
            // Fixed allowlist only: never reflect arbitrary Host error text,
            // tokens or payloads. A known refusal is not an unknown write result.
            return Err(match reply.code.as_deref() {
                Some("forbidden") => "host tool authorization denied (forbidden): current identity or scope is not authorized",
                Some("source_unverified") => "host tool source unverified (source_unverified): Runtime could not prove the initiating input; do not infer missing Human authorization or IPC unavailability",
                Some("invalid") => "host tool IPC request invalid (invalid)",
                Some("unavailable") => "host tool service unavailable (unavailable): result is unknown, reconcile before repeating a write",
                _ => "host tool IPC request rejected (unknown_code): result is unknown, reconcile before repeating a write",
            }.into());
        }
        let value = reply.value.ok_or("host tool IPC returned no value")?;
        Ok(serde_json::to_vec(&value)?)
    }
}

fn is_reader_request(args: &Value) -> bool {
    let at = |pointer| args.pointer(pointer).and_then(Value::as_str);
    match at("/action") {
        Some("reader") => at("/reader/action") == Some("catalog"),
        Some("operations") => match at("/operations/action") {
            Some("list") => matches!(at("/operations/domain"), None | Some("reader")),
            Some("describe" | "invoke") => at("/operations/operationId") == Some("reader.catalog"),
            _ => false,
        },
        _ => false,
    }
}

fn validate(manifest: &Manifest) -> Result<(), Error> {
    if manifest.formats.len() > 32 {
        return Err("too many host format definitions".into());
    }
    let mut formats = crate::session_io::Registry::default();
    for format in &manifest.formats {
        formats.register(format.clone())?;
    }
    if manifest.protocol != 1
        || manifest.tools.is_empty() && manifest.read_sources.is_empty()
        || manifest.tools.len() > 16
        || manifest.read_sources.len() > 16
        || manifest.search_sources.len() > 16
    {
        return Err("invalid host tool manifest version or count".into());
    }
    let mut names = HashSet::new();
    let mut sources = HashSet::new();
    for source in &manifest.read_sources {
        if source.protocol != 1
            || !host_namespace(&source.namespace)
            || !sources.insert(&source.namespace)
            || source.views.is_empty()
            || source.views.len() > 12
            || source
                .views
                .iter()
                .enumerate()
                .any(|(i, v)| source.views[..i].contains(v))
            || source.views.contains(&ReadView::Auto)
            || match (&source.transport, &source.transport_tool) {
                (Some(_), None) => false,
                (None, Some(name)) => !manifest.tools.iter().any(|t| t.definition.name == *name),
                _ => true,
            }
        {
            return Err("invalid host read namespace, protocol, views, or transport".into());
        }
    }
    let mut search_sources = HashSet::new();
    for source in &manifest.search_sources {
        if source.protocol != 1
            || !host_namespace(&source.namespace)
            || !search_sources.insert(&source.namespace)
            || !manifest
                .tools
                .iter()
                .any(|entry| entry.definition.name == source.transport_tool)
        {
            return Err("invalid host search namespace, protocol, or transport tool".into());
        }
    }
    for (tool, standalone) in manifest.tools.iter().map(|r| (r, true)).chain(
        manifest
            .read_sources
            .iter()
            .filter_map(|source| source.transport.as_ref().map(|tool| (tool, false))),
    ) {
        tool.validate_transport()?;
        if tool.idempotent_requests.len() > 16
            || tool.idempotent_requests.iter().any(|rule| {
                rule.is_empty()
                    || rule.len() > 8
                    || rule.iter().any(|(pointer, expected)| {
                        !pointer.starts_with('/')
                            || pointer.len() > 256
                            || pointer.chars().any(char::is_control)
                            || pointer
                                .split('~')
                                .skip(1)
                                .any(|escape| !escape.starts_with(['0', '1']))
                            || expected.is_empty()
                            || expected.len() > 128
                            || expected.chars().any(char::is_control)
                    })
            })
        {
            return Err("invalid host idempotent request selectors".into());
        }
        let name = &tool.definition.name;
        if !name.starts_with("host_")
            || name.len() <= 5
            || name.len() > 64
            || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
            || (standalone && !names.insert(name))
            || tool.definition.description.is_empty()
            || tool.definition.description.len() > 16_000
            || tool
                .definition
                .parameters
                .get("type")
                .and_then(Value::as_str)
                != Some("object")
            || tool.token.len() < 32
            || tool.token.len() > 1024
            || !tool.token.bytes().all(|c| c.is_ascii_graphic())
            || (tool.context_ids.is_empty() && tool.context_id_prefixes.is_empty())
            || tool.context_ids.len() > 100
            || tool.context_id_prefixes.len() > 100
            || tool.context_id_prefixes.iter().any(|prefix| {
                prefix.len() < 16
                    || prefix.len() > 512
                    || !prefix.ends_with('-')
                    || !prefix
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            })
            || tool
                .context_ids
                .iter()
                .any(|id| id.is_empty() || id.len() > 512 || id.chars().any(char::is_control))
        {
            return Err("invalid host tool definition, credential or context scope".into());
        }
    }
    Ok(())
}

/// Only the embedding host/CLI calls this, with an explicit absolute path.
/// The caller must protect this file and its private parent from Agent file access.
pub fn load(path: &Path) -> Result<Vec<Arc<dyn Tool>>, Error> {
    Ok(load_extensions(path)?.tools)
}

pub fn load_extensions(path: &Path) -> Result<HostExtensions, Error> {
    if !path.is_absolute() {
        return Err("host tool manifest path must be absolute".into());
    }
    let meta = fs::symlink_metadata(path).map_err(|_| "cannot read host tool manifest")?;
    if !meta.is_file() || meta.len() > MAX_MANIFEST {
        return Err("host tool manifest must be a bounded regular file, not a symlink".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err("host tool manifest must be private to its owner (0600)".into());
        }
    }
    let bytes = fs::read(path).map_err(|_| "cannot read host tool manifest")?;
    if bytes.len() as u64 > MAX_MANIFEST {
        return Err("host tool manifest is too large".into());
    }
    let manifest: Manifest =
        serde_json::from_slice(&bytes).map_err(|_| "invalid host tool manifest JSON")?;
    validate(&manifest)?;
    #[cfg(unix)]
    let owner = {
        use std::os::unix::fs::MetadataExt;
        for tool in manifest.tools.iter().chain(
            manifest
                .read_sources
                .iter()
                .filter_map(|source| source.transport.as_ref()),
        ) {
            if let Some(ipc) = &tool.ipc_path {
                private_ipc_parent(Path::new(ipc), meta.uid())?;
            }
        }
        meta.uid()
    };
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()?;
    let transport = |registration| HostTool {
        permissions: None,
        registration,
        client: client.clone(),
        #[cfg(unix)]
        owner: Some(owner),
    };
    let named = |name: &str| {
        manifest
            .tools
            .iter()
            .find(|tool| tool.definition.name == name)
            .cloned()
            .ok_or("missing validated Host transport")
    };
    let read_sources = manifest
        .read_sources
        .into_iter()
        .map(|entry| {
            let registration = match entry.transport {
                Some(own) => own,
                None => named(
                    entry
                        .transport_tool
                        .as_deref()
                        .ok_or("missing Host read transport")?,
                )?,
            };
            Ok(Arc::new(HostReadSource {
                namespace: entry.namespace,
                views: entry.views,
                transport: transport(registration),
            }) as Arc<dyn ReadSource>)
        })
        .collect::<Result<Vec<_>, Error>>()?;
    let search_sources = manifest
        .search_sources
        .into_iter()
        .map(|entry| {
            let registration = named(&entry.transport_tool)?;
            Ok(Arc::new(HostSearchSource {
                namespace: entry.namespace,
                transport: transport(registration),
            }) as Arc<dyn SearchSource>)
        })
        .collect::<Result<Vec<_>, Error>>()?;
    let tools = manifest
        .tools
        .into_iter()
        .map(|registration| Arc::new(transport(registration)) as Arc<dyn Tool>)
        .collect();
    Ok(HostExtensions {
        tools,
        formats: manifest.formats,
        read_sources,
        search_sources,
    })
}

#[async_trait::async_trait]
impl Tool for HostTool {
    fn bind_runtime_permissions(
        &self,
        broker: &Arc<crate::permission::PermissionBroker>,
    ) -> Option<Arc<dyn Tool>> {
        (self.name() == MORPHZ_HOST_TOOL).then(|| {
            Arc::new(Self {
                permissions: Some(broker.clone()),
                ..self.clone()
            }) as Arc<dyn Tool>
        })
    }
    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<crate::permission::ApprovalRequirement>, Error> {
        if self.name() != MORPHZ_HOST_TOOL {
            return Ok(None);
        }
        browser::requirement(self, &serde_json::from_str(arguments)?)
    }
    fn name(&self) -> &str {
        &self.registration.definition.name
    }
    fn execution_routing(&self) -> crate::tool::ToolExecutionRouting {
        crate::tool::ToolExecutionRouting::RuntimeHost
    }
    fn definition(&self) -> ToolDefinition {
        self.registration.definition.full.clone()
    }
    fn model_projection(&self, models: &[crate::llm::ProjectionModel]) -> Option<ToolDefinition> {
        self.registration.definition.for_models(models).cloned()
    }
    fn retry_safety_for_arguments(&self, arguments: &str) -> ExecutionRetrySafety {
        self.registration.retry_safety_for_arguments(arguments)
    }
    async fn execute(&self, arguments: &str) -> Result<String, Error> {
        let route = CURRENT_EXECUTION_JOB
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .ok_or("host tool requires a Runtime-owned ExecutionJob")?;
        if route.session_id.is_empty() || route.parent_job_id.is_empty() {
            return Err("host tool is not authorized for this Context/Session".into());
        }
        if arguments.len() > 1024 * 1024 {
            return Err("host tool arguments exceed limit".into());
        }
        let arguments: Value = serde_json::from_str(arguments)?;
        if !arguments.is_object() {
            return Err("host tool arguments must be an object".into());
        }
        if matches!(
            arguments.get("action").and_then(Value::as_str),
            Some("native-search" | "native-search-sources")
        ) {
            return Err(
                "SEARCH_FORBIDDEN: registered search must use the native search tool".into(),
            );
        }
        if arguments.get("action").and_then(Value::as_str) == Some("native-read") {
            return Err(
                "READ_FORBIDDEN: registered resources must use the native read tool".into(),
            );
        }
        if !self.registration.allows_context(&route.context_id)
            && !(is_reader_request(&arguments) && self.allows_delegated_origin(&route).await?)
        {
            return Err("host tool is not authorized for this Context/Session".into());
        }
        Ok(serde_json::to_string(&serde_json::from_slice::<Value>(
            &self.request(&route, arguments).await?,
        )?)?)
    }
}

impl HostTool {
    async fn request(
        &self,
        route: &ToolExecutionJobContext,
        arguments: Value,
    ) -> Result<Vec<u8>, Error> {
        let mut envelope = json!({
            "protocol": 1, "tool": self.name(), "arguments": arguments,
            "invocation": {
                "job_id": route.parent_job_id, "tool_call_id": route.tool_call_id,
                "session_id": route.session_id, "context_id": route.context_id,
                "principal_id": route.initiating_principal_id, "agent_id": route.agent_id,
                "thread_id": route.thread_id, "target_id": route.target_id,
            }
        });
        if self.name() == MORPHZ_HOST_TOOL {
            if let Some(grant) = browser::authorize(self, &envelope["arguments"]).await? {
                envelope["invocation"]["browser_access"] = grant;
            }
        }
        #[cfg(unix)]
        if let Some(path) = &self.registration.ipc_path {
            return self.local_request(path, &envelope).await;
        }
        let mut response = self
            .client
            .post(&self.registration.endpoint)
            .timeout(Duration::from_secs(
                self.registration.transport_timeout_secs,
            ))
            .bearer_auth(&self.registration.token)
            .json(&envelope)
            .send()
            .await
            .map_err(|_| {
                "host tool transport failed; result is unknown, reconcile before repeating a write"
            })?;
        if !response.status().is_success() {
            // Do not reflect arbitrary proxy/endpoint bodies or credential-bearing URLs.
            return Err(format!(
                "host tool request rejected (HTTP {})",
                response.status().as_u16()
            )
            .into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| {
            "host tool response interrupted; result is unknown, reconcile before repeating a write"
        })? {
            if bytes.len() + chunk.len() > MAX_RESPONSE {
                return Err("host tool response exceeds limit".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn registration() -> Registration {
        Registration {
            endpoint: "http://127.0.0.1:65420/api/host-tools/call".into(),
            ipc_path: None,
            token: "x".repeat(64),
            transport_timeout_secs: default_transport_timeout_secs(),
            context_ids: vec!["work-context".into()],
            context_id_prefixes: vec![],
            idempotent_requests: vec![],
            definition: ToolDefinition {
                name: "host_work".into(),
                description: "Work objects".into(),
                parameters: json!({"type":"object"}),
            }
            .into(),
        }
    }
    #[test]
    fn transport_deadline_is_bounded_host_configuration() {
        let defaults = json!({
            "endpoint": "http://127.0.0.1:65420/api/host-tools/call",
            "token": "x".repeat(64), "context_ids": ["work-context"],
            "definition": {"name":"host_work", "description":"test", "parameters":{"type":"object"}}
        });
        let implicit: Registration = serde_json::from_value(defaults.clone()).unwrap();
        assert_eq!(implicit.transport_timeout_secs, 20);
        for seconds in [1, 20, 210, 300] {
            let mut value = defaults.clone();
            value["transport_timeout_secs"] = json!(seconds);
            let registration: Registration = serde_json::from_value(value).unwrap();
            assert!(registration.validate_transport().is_ok());
            assert_eq!(registration.transport_timeout_secs, seconds);
            assert_eq!(registration.definition.parameters, json!({"type":"object"}));
        }
        for seconds in [0, 301] {
            let mut value = defaults.clone();
            value["transport_timeout_secs"] = json!(seconds);
            let registration: Registration = serde_json::from_value(value).unwrap();
            assert!(registration.validate_transport().is_err());
        }
        for invalid in [json!(-1), json!(1.5), json!("210"), Value::Null] {
            let mut value = defaults.clone();
            value["transport_timeout_secs"] = invalid;
            assert!(serde_json::from_value::<Registration>(value).is_err());
        }
        assert_eq!(
            implicit.retry_safety_for_arguments(r#"{"transport_timeout_secs":300,"op":"write"}"#),
            ExecutionRetrySafety::AtMostOnce
        );
        assert_eq!(implicit.transport_timeout_secs, 20);
    }
    #[test]
    fn replay_policy_is_host_owned_and_matches_every_exact_discriminator() {
        let mut tool = registration();
        let read = r#"{"action":"script","script":{"action":"read-workflow"}}"#;
        assert_eq!(
            tool.retry_safety_for_arguments(read),
            ExecutionRetrySafety::AtMostOnce
        );
        tool.idempotent_requests = vec![BTreeMap::from([
            ("/action".into(), "script".into()),
            ("/script/action".into(), "read-workflow".into()),
        ])];
        assert_eq!(
            tool.retry_safety_for_arguments(read),
            ExecutionRetrySafety::Idempotent
        );
        for unsafe_request in [
            r#"{"action":"script","script":{"action":"command"}}"#,
            r#"{"action":"browser","script":{"action":"read-workflow"}}"#,
            r#"{"script":{"action":"read-workflow"}}"#,
            r#"{"action":"script","script":{"action":["read-workflow"]}}"#,
            r#"{"retry_safety":"idempotent","action":"browser"}"#,
            r#"{"idempotent_requests":[{"/action":"browser"}],"action":"browser"}"#,
            "not-json",
        ] {
            assert_eq!(
                tool.retry_safety_for_arguments(unsafe_request),
                ExecutionRetrySafety::AtMostOnce
            );
        }
    }
    #[test]
    fn replay_policy_rejects_empty_unbounded_and_malformed_selectors() {
        let mut manifest = Manifest {
            protocol: 1,
            tools: vec![registration()],
            formats: vec![],
            read_sources: vec![],
            search_sources: vec![],
        };
        for selectors in [
            vec![BTreeMap::new()],
            vec![BTreeMap::from([("".into(), "anything".into())])],
            vec![BTreeMap::from([("action".into(), "read".into())])],
            vec![BTreeMap::from([("/a~".into(), "read".into())])],
            vec![BTreeMap::from([("/a~2".into(), "read".into())])],
            vec![BTreeMap::from([("/action".into(), "".into())])],
            vec![BTreeMap::from([("/action".into(), "read".into())]); 17],
        ] {
            manifest.tools[0].idempotent_requests = selectors;
            assert!(validate(&manifest).is_err());
        }
        manifest.tools[0].idempotent_requests =
            vec![BTreeMap::from([("/a~0b~1c".into(), "read".into())])];
        assert!(validate(&manifest).is_ok());
        assert_eq!(
            manifest.tools[0].retry_safety_for_arguments(r#"{"a~b/c":"read"}"#),
            ExecutionRetrySafety::Idempotent
        );
    }
    #[test]
    fn host_owned_context_namespace_is_delimited_and_not_a_wildcard() {
        let mut tool = registration();
        tool.context_ids.clear();
        tool.context_id_prefixes = vec!["work-center-unique-".into()];
        assert!(tool.allows_context("work-center-unique-project1"));
        assert!(!tool.allows_context("work-center-unique-"));
        assert!(!tool.allows_context("work-center-unique2-project1"));
        assert!(!tool.allows_context("another-center-project1"));
        let mut manifest = Manifest {
            protocol: 1,
            tools: vec![tool],
            formats: vec![],
            read_sources: vec![],
            search_sources: vec![],
        };
        assert!(validate(&manifest).is_ok());
        for prefix in [
            "",
            "*",
            "work-",
            "work-center-unique",
            "work-center-unique-*",
        ] {
            manifest.tools[0].context_id_prefixes = vec![prefix.into()];
            assert!(validate(&manifest).is_err());
        }
    }
    #[test]
    fn read_sources_resolve_one_exact_private_transport() {
        let mut manifest = Manifest {
            protocol: 1,
            tools: vec![registration()],
            formats: vec![],
            read_sources: vec![SourceRegistration {
                protocol: 1,
                namespace: "host:objects".into(),
                views: vec![ReadView::Text],
                transport: None,
                transport_tool: Some("host_work".into()),
            }],
            search_sources: vec![],
        };
        assert!(validate(&manifest).is_ok());
        manifest.read_sources[0].transport_tool = Some("host_missing".into());
        assert!(validate(&manifest).is_err());
        manifest.read_sources[0].transport_tool = None;
        assert!(validate(&manifest).is_err());
        manifest.read_sources[0].transport = Some(registration());
        assert!(validate(&manifest).is_ok());
        manifest.read_sources[0].transport_tool = Some("host_work".into());
        assert!(validate(&manifest).is_err());
    }

    #[test]
    fn registration_cannot_replace_builtins_or_redirect_credentials() {
        let mut manifest = Manifest {
            protocol: 1,
            tools: vec![registration()],
            formats: vec![],
            read_sources: vec![],
            search_sources: vec![],
        };
        assert!(validate(&manifest).is_ok());
        for endpoint in [
            "https://example.org/tool",
            "http://localhost:1234/tool",
            "http://127.0.0.1/tool",
            "http://user@127.0.0.1:1234/tool",
            "http://127.0.0.1:1234/tool?token=secret",
        ] {
            manifest.tools[0].endpoint = endpoint.into();
            assert!(validate(&manifest).is_err());
        }
        manifest.tools[0] = registration();
        manifest.tools[0].definition.full.name = "exec_command".into();
        assert!(validate(&manifest).is_err());
        manifest.tools[0] = registration();
        manifest.tools[0].context_ids.clear();
        assert!(validate(&manifest).is_err());
        manifest.tools[0] = registration();
        manifest.tools.push(registration());
        assert!(validate(&manifest).is_err());
    }
    #[tokio::test]
    async fn calls_without_durable_job_fail_before_network() {
        let tool = HostTool {
            permissions: None,
            registration: registration(),
            client: reqwest::Client::new(),
            #[cfg(unix)]
            owner: None,
        };
        assert!(tool
            .execute("{}")
            .await
            .unwrap_err()
            .to_string()
            .contains("ExecutionJob"));
    }

    #[tokio::test]
    async fn native_sources_cannot_be_reached_as_standalone_host_tool_actions() {
        let tool = HostTool {
            permissions: None,
            registration: registration(),
            client: reqwest::Client::new(),
            #[cfg(unix)]
            owner: None,
        };
        let route = ToolExecutionJobContext {
            parent_job_id: "job".into(),
            activation_id: "activation".into(),
            thread_id: "thread".into(),
            agent_id: "agent".into(),
            context_id: "work-context".into(),
            session_id: "session".into(),
            initiating_principal_id: Some("user".into()),
            target_id: "target-default".into(),
            tool_call_id: "call".into(),
        };
        for (action, expected_tool) in [
            ("native-read", "read"),
            ("native-search", "search"),
            ("native-search-sources", "search"),
        ] {
            let args = json!({"action": action}).to_string();
            let error = CURRENT_EXECUTION_JOB
                .scope(Some(route.clone()), tool.execute(&args))
                .await
                .unwrap_err();
            assert!(error
                .to_string()
                .contains(&format!("must use the native {expected_tool} tool")));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn host_search_source_lists_enabled_sources_over_ipc_and_checks_context() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let directory = tempfile::Builder::new()
            .prefix("morphz-ipc-")
            .tempdir_in("/tmp")
            .unwrap();
        let root = fs::canonicalize(directory.path()).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let path = root.join("host.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let size = socket.read_u32().await.unwrap() as usize;
            let mut bytes = vec![0; size];
            socket.read_exact(&mut bytes).await.unwrap();
            let request: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(
                request["request"]["arguments"],
                json!({"action":"native-search-sources","sources":{"protocol":1}})
            );
            let reply = serde_json::to_vec(&json!({
                "protocol": 1,
                "ok": true,
                "value": { "protocol": 1, "sources": ["host:deepseek"] }
            }))
            .unwrap();
            socket.write_u32(reply.len() as u32).await.unwrap();
            socket.write_all(&reply).await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let mut reg = registration();
        reg.endpoint.clear();
        reg.ipc_path = Some(path.to_string_lossy().into());
        let source = HostSearchSource {
            namespace: "host:deepseek".into(),
            transport: HostTool {
                permissions: None,
                registration: reg,
                client: reqwest::Client::new(),
                owner: Some(fs::metadata(&root).unwrap().uid()),
            },
        };
        assert_eq!(source.discovery_group(), Some("host_work"));
        let allowed_route = ToolExecutionJobContext {
            parent_job_id: "job-1".into(),
            activation_id: "act-1".into(),
            thread_id: "thread-1".into(),
            agent_id: "agent-1".into(),
            context_id: "work-context".into(),
            session_id: "session-1".into(),
            initiating_principal_id: Some("user-1".into()),
            target_id: "target-default".into(),
            tool_call_id: "call-1".into(),
        };
        assert_eq!(
            source.list_enabled_sources(&allowed_route).await.unwrap(),
            Some(vec!["host:deepseek".to_string()])
        );
        server.await.unwrap();

        // Cross-context route returns empty without contacting the socket (which is now closed).
        let mut denied_route = allowed_route;
        denied_route.context_id = "foreign-context".into();
        assert_eq!(
            source.list_enabled_sources(&denied_route).await.unwrap(),
            Some(vec![])
        );
    }

    #[cfg(unix)]
    #[test]
    fn local_transport_is_explicit_and_parent_is_private() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let root = tempfile::Builder::new()
            .prefix("morphz-ipc-")
            .tempdir_in("/tmp")
            .unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let owner = fs::metadata(&root).unwrap().uid();
        let path = root.join("host.sock");
        let mut tool = registration();
        tool.ipc_path = Some(path.to_string_lossy().into());
        assert!(tool.validate_transport().is_err());
        tool.endpoint.clear();
        assert!(tool.validate_transport().is_ok());
        assert!(private_ipc_parent(&path, owner).is_ok());
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(private_ipc_parent(&path, owner).is_err());
        for path in ["relative.sock", "/tmp/../other.sock", "/tmp/bad\0.sock"] {
            tool.ipc_path = Some(path.into());
            assert!(tool.validate_transport().is_err());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_transport_preserves_actual_durable_job_and_bounded_reply() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let directory = tempfile::Builder::new()
            .prefix("morphz-ipc-")
            .tempdir_in("/tmp")
            .unwrap();
        let root = fs::canonicalize(directory.path()).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let path = root.join("host.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let size = socket.read_u32().await.unwrap() as usize;
            let mut bytes = vec![0; size];
            socket.read_exact(&mut bytes).await.unwrap();
            let request: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(request["token"], "x".repeat(64));
            assert_eq!(request["request"]["invocation"]["job_id"], "durable-job");
            assert_eq!(
                request["request"]["invocation"]["tool_call_id"],
                "actual-call"
            );
            assert_eq!(
                request["request"]["invocation"]["context_id"],
                "work-context"
            );
            assert_eq!(
                request["request"]["invocation"]["thread_id"],
                "actual-thread"
            );
            assert_eq!(
                request["request"]["invocation"]["principal_id"],
                "actual-human"
            );
            let reply = serde_json::to_vec(
                &json!({"protocol":1,"ok":true,"value":{"receipt":"saved-once"}}),
            )
            .unwrap();
            socket.write_u32(reply.len() as u32).await.unwrap();
            socket.write_all(&reply).await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let mut registration = registration();
        registration.endpoint.clear();
        registration.ipc_path = Some(path.to_string_lossy().into());
        let tool = HostTool {
            permissions: None,
            registration,
            client: reqwest::Client::new(),
            owner: Some(fs::metadata(&root).unwrap().uid()),
        };
        let route = crate::tool::ToolExecutionJobContext {
            parent_job_id: "durable-job".into(),
            activation_id: "activation".into(),
            thread_id: "actual-thread".into(),
            agent_id: "actual-agent".into(),
            context_id: "work-context".into(),
            session_id: "actual-session".into(),
            initiating_principal_id: Some("actual-human".into()),
            target_id: "actual-target".into(),
            tool_call_id: "actual-call".into(),
        };
        let result = CURRENT_EXECUTION_JOB
            .scope(Some(route.clone()), tool.execute("{}"))
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&result).unwrap()["receipt"],
            "saved-once"
        );
        server.await.unwrap();
        let mut denied = route;
        denied.context_id = "foreign-context".into();
        assert!(CURRENT_EXECUTION_JOB
            .scope(Some(denied), tool.execute("{}"))
            .await
            .unwrap_err()
            .to_string()
            .contains("not authorized"));
        // Refused connection yields unknown, not a retry or a fabricated success.
        assert!(tool
            .local_request(path.to_str().unwrap(), &json!({}))
            .await
            .unwrap_err()
            .to_string()
            .contains("unknown"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_transport_preserves_refusal_codes_without_reflecting_host_secrets() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let directory = tempfile::Builder::new()
            .prefix("morphz-ipc-")
            .tempdir_in("/tmp")
            .unwrap();
        let root = fs::canonicalize(directory.path()).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let path = root.join("host.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let cases = [
            (
                json!({"protocol":1,"ok":false,"code":"forbidden"}),
                "authorization denied",
            ),
            (
                json!({"protocol":1,"ok":false,"code":"source_unverified"}),
                "source unverified",
            ),
            (
                json!({"protocol":1,"ok":false,"code":"invalid"}),
                "request invalid",
            ),
            (
                json!({"protocol":1,"ok":false,"code":"unavailable"}),
                "result is unknown",
            ),
            (
                json!({"protocol":1,"ok":false,"code":"sensitive-host-secret"}),
                "unknown_code",
            ),
            (
                json!({"protocol":2,"ok":false,"code":"forbidden"}),
                "invalid host tool IPC response",
            ),
            (
                json!({"protocol":1,"ok":true,"code":"forbidden","value":{}}),
                "invalid host tool IPC response",
            ),
        ];
        let replies = cases
            .iter()
            .map(|(reply, _)| reply.clone())
            .collect::<Vec<_>>();
        let server = tokio::spawn(async move {
            for reply in replies {
                let (mut socket, _) = listener.accept().await.unwrap();
                let size = socket.read_u32().await.unwrap() as usize;
                let mut request = vec![0; size];
                socket.read_exact(&mut request).await.unwrap();
                let bytes = serde_json::to_vec(&reply).unwrap();
                socket.write_u32(bytes.len() as u32).await.unwrap();
                socket.write_all(&bytes).await.unwrap();
                socket.shutdown().await.unwrap();
            }
        });
        let tool = HostTool {
            permissions: None,
            registration: registration(),
            client: reqwest::Client::new(),
            owner: Some(fs::metadata(&root).unwrap().uid()),
        };
        for (_, expected) in cases {
            let error = tool
                .local_request(path.to_str().unwrap(), &json!({}))
                .await
                .unwrap_err()
                .to_string();
            assert!(
                error.contains(expected),
                "Expected safe failure classification {expected}, got {error}"
            );
            assert!(!error.contains("sensitive-host-secret"));
        }
        server.await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_transport_rejects_oversize_frames_without_allocating_them() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let directory = tempfile::Builder::new()
            .prefix("morphz-ipc-")
            .tempdir_in("/tmp")
            .unwrap();
        let root = fs::canonicalize(directory.path()).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let path = root.join("host.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let size = socket.read_u32().await.unwrap() as usize;
            let mut request = vec![0; size];
            socket.read_exact(&mut request).await.unwrap();
            socket.write_u32(u32::MAX).await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let tool = HostTool {
            permissions: None,
            registration: registration(),
            client: reqwest::Client::new(),
            owner: Some(fs::metadata(&root).unwrap().uid()),
        };
        assert!(tool
            .local_request(path.to_str().unwrap(), &json!({}))
            .await
            .is_err());
        server.await.unwrap();
    }

    #[test]
    fn host_tool_routes_as_runtime_host_without_injecting_target_parameter() {
        let tool = Arc::new(HostTool {
            permissions: None,
            registration: registration(),
            client: reqwest::Client::new(),
            #[cfg(unix)]
            owner: None,
        });
        assert_eq!(
            tool.execution_class(),
            crate::tool::ToolExecutionClass::PhysicalJob
        );
        assert_eq!(
            tool.execution_routing(),
            crate::tool::ToolExecutionRouting::RuntimeHost
        );
        let registry = crate::tool::Registry::new();
        registry.register(tool);
        let defs = registry.definitions();
        let def = defs.iter().find(|d| d.name == "host_work").unwrap();
        assert!(
            def.parameters
                .get("properties")
                .and_then(|p| p.get("target"))
                .is_none(),
            "RuntimeHost tools must not expose a physical target selector parameter"
        );
        assert_eq!(
            registry.runtime_host_tool_names(),
            vec!["host_work".to_string()]
        );
    }
}
