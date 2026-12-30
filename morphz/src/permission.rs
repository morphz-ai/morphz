use crate::approval::{
    bind_capability_lease_scope_risk_tags, ApprovalAction, ApprovalDecision, ApprovalProvider,
    ApprovalRequest, ApprovalScope, CapabilityDelta,
};
use crate::memory::ApprovalStatus;
use crate::sandbox::{resolve_denied_path, SandboxPathPattern};
use glob::{MatchOptions, Pattern};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub type PermissionError = Box<dyn std::error::Error + Send + Sync>;
mod request;
pub(crate) use request::RequestPermissions;
pub(crate) mod write_roots;
pub use write_roots::WriteLeaseReceipt;

tokio::task_local! {
    /// One exact durable grant consumed atomically with the current physical
    /// ExecutionJob claim. It is a task-local capability, never a reusable
    /// profile mutation.
    pub static CURRENT_DURABLE_APPROVAL: Option<DurableApprovalGrant>;

    /// Scoped permission override propagated from the Control Plane into one
    /// Edge Node command task. Preserves the Edge Node's immutable local
    /// `protected_paths` floor when `enforce_protected_paths` is true.
    pub static CURRENT_EDGE_PERMISSION_OVERRIDE: Option<EdgePermissionOverride>;

    /// An operator-selected preset bound to the accepted root input.
    pub(crate) static CURRENT_REQUEST_PERMISSION_MODE: (String, Option<PermissionMode>);
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgePermissionOverride {
    pub mode: PermissionMode,
    pub enforce_protected_paths: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApprovalRequirement {
    pub action: ApprovalAction,
    pub requested: CapabilityDelta,
    pub justification: String,
    pub requested_scope: ApprovalScope,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DurableApprovalGrant {
    pub approval_id: String,
    pub grant_id: String,
    pub policy_digest: String,
    pub action: ApprovalAction,
    pub requested: CapabilityDelta,
}

impl DurableApprovalGrant {
    fn covers(
        &self,
        action: &ApprovalAction,
        requested: &CapabilityDelta,
        policy_digest: &str,
    ) -> bool {
        if self.policy_digest != policy_digest {
            return false;
        }
        let action_matches = match (&self.action, action) {
            (
                ApprovalAction::Shell {
                    command: granted_command,
                    cwd: granted_cwd,
                },
                ApprovalAction::Shell { command, cwd },
            ) => granted_command == command && granted_cwd == cwd,
            (
                ApprovalAction::ToolOperation {
                    tool: granted_tool,
                    operation: granted_operation,
                    target: granted_target,
                },
                ApprovalAction::ToolOperation {
                    tool,
                    operation,
                    target,
                },
            ) => {
                granted_tool == tool
                    && granted_operation == operation
                    && (granted_target.is_none() || granted_target == target)
            }
            _ => false,
        };
        action_matches
            && (!requested.network || self.requested.network)
            && requested
                .read_roots
                .iter()
                .all(|root| self.requested.read_roots.contains(root))
            && requested
                .write_roots
                .iter()
                .all(|root| self.requested.write_roots.contains(root))
            && requested
                .secret_env
                .iter()
                .all(|name| self.requested.secret_env.contains(name))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    RequestApproval,
    AutoReview,
    FullAccess,
    Custom,
}

impl PermissionMode {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "request_approval" | "request-approval" | "human" => Ok(Self::RequestApproval),
            "auto_review" | "auto-review" | "auto_approval" | "auto-approval" => {
                Ok(Self::AutoReview)
            }
            "full_access" | "full-access" | "full" => Ok(Self::FullAccess),
            "custom" => Ok(Self::Custom),
            other => Err(format!("unsupported permission mode '{other}'")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::RequestApproval => "request_approval",
            Self::AutoReview => "auto_review",
            Self::FullAccess => "full_access",
            Self::Custom => "custom",
        }
    }

    pub fn preset(self) -> Option<(SandboxMode, ApprovalPolicy, ReviewerKind)> {
        match self {
            Self::RequestApproval => Some((
                SandboxMode::WorkspaceWrite,
                ApprovalPolicy::OnRequest,
                ReviewerKind::User,
            )),
            Self::AutoReview => Some((
                SandboxMode::WorkspaceWrite,
                ApprovalPolicy::OnRequest,
                ReviewerKind::AutoReview,
            )),
            Self::FullAccess => Some((
                SandboxMode::DangerFullAccess,
                ApprovalPolicy::Never,
                ReviewerKind::Deny,
            )),
            Self::Custom => None,
        }
    }

    pub fn from_effective_controls(
        sandbox_mode: SandboxMode,
        approval_policy: ApprovalPolicy,
        reviewer: ReviewerKind,
    ) -> Self {
        if sandbox_mode == SandboxMode::DangerFullAccess {
            return Self::FullAccess;
        }
        match (approval_policy, reviewer) {
            (ApprovalPolicy::OnRequest, ReviewerKind::AutoReview) => Self::AutoReview,
            (ApprovalPolicy::OnRequest, ReviewerKind::User) => Self::RequestApproval,
            _ => Self::Custom,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxMode {
    WorkspaceWrite,
    DangerFullAccess,
}

impl SandboxMode {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "workspace-write" | "workspace_write" | "workspace" => Ok(Self::WorkspaceWrite),
            "danger-full-access" | "danger_full_access" | "full-access" | "full_access"
            | "full" => Ok(Self::DangerFullAccess),
            other => Err(format!("unsupported Sandbox mode '{other}'")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::WorkspaceWrite => "workspace-write",
            Self::DangerFullAccess => "danger-full-access",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalPolicy {
    OnRequest,
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewerKind {
    User,
    AutoReview,
    Deny,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShellEnvironmentPolicy {
    RemoveSensitive,
    InheritAll,
}

/// User-configurable permission input. Non-custom modes override sandbox, approval, and reviewer
/// with the selected preset while path and environment policies remain configurable.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PermissionConfig {
    pub mode: PermissionMode,
    pub workspace_root: String,
    /// Keep the host filesystem readable while restricting writes to the
    /// primary Workspace and explicit writable roots. Protected paths remain
    /// inaccessible even when this compatibility-oriented default is enabled.
    pub read_only_outside_workspace: bool,
    pub read_roots: Vec<String>,
    pub write_roots: Vec<String>,
    pub protected_paths: Vec<String>,
    pub network: bool,
    pub sandbox_mode: SandboxMode,
    pub approval_policy: ApprovalPolicy,
    pub reviewer: ReviewerKind,
    /// Optional Model Route used only by the automatic permission reviewer.
    /// When absent, the reviewer reuses the main inference model for backward
    /// compatibility.
    pub auto_review_model: Option<String>,
    pub shell_environment_policy: ShellEnvironmentPolicy,
}

impl Default for PermissionConfig {
    fn default() -> Self {
        Self {
            mode: PermissionMode::AutoReview,
            workspace_root: ".".to_string(),
            read_only_outside_workspace: true,
            read_roots: Vec::new(),
            write_roots: Vec::new(),
            protected_paths: vec![
                ".env".to_string(),
                ".env.local".to_string(),
                ".env.development".to_string(),
                ".env.development.local".to_string(),
                ".env.test".to_string(),
                ".env.test.local".to_string(),
                ".env.production".to_string(),
                ".env.production.local".to_string(),
                ".ssh".to_string(),
                ".morphz/config.toml".to_string(),
                ".morphz/morphz.toml".to_string(),
            ],
            network: true,
            sandbox_mode: SandboxMode::WorkspaceWrite,
            approval_policy: ApprovalPolicy::OnRequest,
            reviewer: ReviewerKind::AutoReview,
            auto_review_model: None,
            shell_environment_policy: ShellEnvironmentPolicy::RemoveSensitive,
        }
    }
}

impl PermissionConfig {
    pub fn preset(&self) -> (SandboxMode, ApprovalPolicy, ReviewerKind) {
        self.mode
            .preset()
            .unwrap_or((self.sandbox_mode, self.approval_policy, self.reviewer))
    }

    pub fn effective_mode(&self) -> PermissionMode {
        let (sandbox_mode, approval_policy, reviewer) = self.preset();
        PermissionMode::from_effective_controls(sandbox_mode, approval_policy, reviewer)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionProfile {
    pub mode: PermissionMode,
    pub sandbox_mode: SandboxMode,
    pub approval_policy: ApprovalPolicy,
    pub reviewer: ReviewerKind,
    pub auto_review_model: Option<String>,
    pub workspace_root: PathBuf,
    pub read_roots: Vec<PathBuf>,
    pub write_roots: Vec<PathBuf>,
    pub protected_paths: Vec<String>,
    // A service-host data plane is not a user computer. This invariant is
    // installed by Runtime, not a Session preset or approvable capability.
    workspace_boundary: bool,
    /// When true, `protected_paths` remains non-overridable even when the
    /// effective mode is `PermissionMode::FullAccess`.
    pub enforce_protected_paths: bool,
    /// Operator-configured network policy for the restricted workspace
    /// sandbox. `network` is the effective value and is necessarily true in
    /// full-access mode, so it cannot be used to reconstruct this intent when
    /// a live Session switches back to a restricted preset.
    configured_network: bool,
    pub network: bool,
    pub shell_environment_policy: ShellEnvironmentPolicy,
}

impl PermissionProfile {
    pub fn from_config(config: &PermissionConfig) -> Result<Self, PermissionError> {
        let auto_review_model = config
            .auto_review_model
            .as_deref()
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(ToOwned::to_owned);
        if config.auto_review_model.is_some() && auto_review_model.is_none() {
            return Err("permissions.auto_review_model must not be empty".into());
        }
        let workspace_root = canonicalize_existing(Path::new(&config.workspace_root), "workspace")?;
        if !workspace_root.is_dir() {
            return Err(format!(
                "permission configuration workspace_root '{}' is not a directory",
                workspace_root.display()
            )
            .into());
        }
        let (sandbox_mode, approval_policy, reviewer) = config.preset();
        let mut read_roots = vec![workspace_root.clone()];
        let mut write_roots = vec![workspace_root.clone()];
        if config.read_only_outside_workspace {
            push_unique(&mut read_roots, filesystem_root(&workspace_root));
        }
        for root in &config.read_roots {
            push_unique(
                &mut read_roots,
                canonicalize_existing(Path::new(root), "read root")?,
            );
        }
        for root in &config.write_roots {
            let root = canonicalize_existing(Path::new(root), "write root")?;
            push_unique(&mut read_roots, root.clone());
            push_unique(&mut write_roots, root);
        }
        for pattern in &config.protected_paths {
            Pattern::new(pattern)
                .map_err(|error| format!("invalid protected_paths glob '{pattern}': {error}"))?;
        }
        Ok(Self {
            mode: config.mode,
            sandbox_mode,
            approval_policy,
            reviewer,
            auto_review_model,
            workspace_root,
            read_roots,
            write_roots,
            protected_paths: config.protected_paths.clone(),
            workspace_boundary: false,
            enforce_protected_paths: false,
            configured_network: config.network,
            network: sandbox_mode == SandboxMode::DangerFullAccess || config.network,
            shell_environment_policy: config.shell_environment_policy,
        })
    }

    pub fn full_access(&self) -> bool {
        self.sandbox_mode == SandboxMode::DangerFullAccess
    }

    pub(crate) fn confine_to_workspace(mut self) -> Self {
        self.workspace_boundary = true;
        self
    }

    pub fn with_enforce_protected_paths(mut self, enforce: bool) -> Self {
        self.enforce_protected_paths = enforce;
        self
    }

    /// Check every logical path of a directory transfer, including when the
    /// bytes live in private staging but will be published at `location`.
    /// Root endpoint approval owns access; this prevents descendant paths
    /// from bypassing protection, including at a prospective destination.
    pub(crate) fn enforce_transfer_tree(
        &self,
        tree: &Path,
        location: &Path,
    ) -> Result<(), PermissionError> {
        for entry in walkdir::WalkDir::new(tree).follow_links(false) {
            let entry = entry?;
            if self.workspace_boundary
                && (entry.file_type().is_symlink()
                    || !(entry.file_type().is_file() || entry.file_type().is_dir()))
            {
                return Err(
                    "confined Artifact transfer cannot contain links or special files".into(),
                );
            }
            let relative = entry.path().strip_prefix(tree)?;
            let path = if relative.as_os_str().is_empty() {
                location.to_path_buf()
            } else {
                location.join(relative)
            };
            let resolved = self.resolve_candidate(&path.to_string_lossy())?;
            if resolved.protected {
                return Err("Artifact transfer contains a protected path".into());
            }
        }
        Ok(())
    }

    pub fn effective_mode(&self) -> PermissionMode {
        PermissionMode::from_effective_controls(
            self.sandbox_mode,
            self.approval_policy,
            self.reviewer,
        )
    }

    pub fn permission_request_available(&self) -> bool {
        self.sandbox_mode == SandboxMode::WorkspaceWrite
            && self.approval_policy == ApprovalPolicy::OnRequest
    }

    pub fn resolve_candidate(&self, input: &str) -> Result<ResolvedPath, PermissionError> {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Err("path must not be empty".into());
        }
        let raw = Path::new(trimmed);
        let candidate = if raw.is_absolute() {
            raw.to_path_buf()
        } else {
            self.workspace_root.join(raw)
        };
        let resolved_anchor = resolve_existing_or_parent(&candidate)?;
        if self.workspace_boundary && !resolved_anchor.starts_with(&self.workspace_root) {
            return Err(
                "Runtime Artifact path is outside the non-overridable workspace boundary".into(),
            );
        }
        let protected =
            (!self.full_access() || self.workspace_boundary || self.enforce_protected_paths)
                && self
                    .protected_paths
                    .iter()
                    .any(|pattern| path_matches_pattern(&candidate, &resolved_anchor, pattern));
        Ok(ResolvedPath {
            candidate,
            resolved_anchor,
            protected,
        })
    }

    pub fn inspect_path(
        &self,
        input: &str,
        access: FilesystemAccess,
    ) -> Result<PathDecision, PermissionError> {
        let resolved = self.resolve_candidate(input)?;
        Ok(self.inspect_resolved_path(resolved, access))
    }

    fn inspect_resolved_path(
        &self,
        resolved: ResolvedPath,
        access: FilesystemAccess,
    ) -> PathDecision {
        if resolved.protected {
            return PathDecision::Denied(format!(
                "path '{}' matches a non-overridable protected_paths rule",
                resolved.candidate.display()
            ));
        }
        if self.full_access() && !self.workspace_boundary {
            return PathDecision::Allowed(resolved.candidate);
        }
        let roots = match access {
            FilesystemAccess::Read => &self.read_roots,
            FilesystemAccess::Write => &self.write_roots,
        };
        if roots
            .iter()
            .any(|root| resolved.resolved_anchor.starts_with(root))
        {
            PathDecision::Allowed(resolved.candidate)
        } else {
            PathDecision::NeedsApproval {
                candidate: resolved.candidate,
                resolved_anchor: resolved.resolved_anchor,
            }
        }
    }

    pub fn canonical_permission_root(&self, input: &str) -> Result<PathBuf, PermissionError> {
        let resolved = self.resolve_candidate(input)?;
        if resolved.protected {
            return Err(format!(
                "additional permissions cannot override protected_paths: {}",
                resolved.candidate.display()
            )
            .into());
        }
        let canonical = std::fs::canonicalize(&resolved.candidate).map_err(|error| {
            format!(
                "additional permission path must already exist and be resolvable '{}': {error}",
                resolved.candidate.display()
            )
        })?;
        Ok(canonical)
    }

    pub fn path_allowed(&self, path: &Path, access: FilesystemAccess) -> bool {
        self.inspect_path(&path.to_string_lossy(), access)
            .is_ok_and(|decision| matches!(decision, PathDecision::Allowed(_)))
    }

    /// Compile exact protected entries without touching the filesystem. An
    /// exact directory protects its complete subtree at the native sandbox
    /// boundary. Filesystem roots are deliberately excluded from relative
    /// expansion: a compatibility read grant for `/` or `C:\` must never turn
    /// a workspace protection into a host-wide operation.
    pub fn sandbox_protected_paths(&self, roots: &[PathBuf]) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        for protected in &self.protected_paths {
            if has_glob_metacharacters(protected) {
                continue;
            }
            let protected = Path::new(protected);
            if protected.is_absolute() {
                push_unique(&mut paths, protected.to_path_buf());
                continue;
            }
            for root in roots {
                if is_filesystem_root(root) {
                    continue;
                }
                push_unique(&mut paths, root.join(protected));
            }
        }
        paths
    }

    /// Keep wildcard protected paths symbolic. macOS Seatbelt compiles these
    /// rules directly. Backends without symbolic path matching reject them
    /// rather than enumerating the filesystem to manufacture a snapshot.
    pub fn sandbox_protected_patterns(&self, roots: &[PathBuf]) -> Vec<SandboxPathPattern> {
        let mut rules = Vec::new();
        for pattern in &self.protected_paths {
            if !has_glob_metacharacters(pattern) {
                continue;
            }
            let path = Path::new(pattern);
            if path.is_absolute() {
                let root = path.ancestors().last().unwrap_or(path);
                let relative = path.strip_prefix(root).unwrap_or(path);
                push_unique_sandbox_pattern(
                    &mut rules,
                    SandboxPathPattern::new(root, slash_path(relative)),
                );
                continue;
            }
            for root in roots {
                push_unique_sandbox_pattern(
                    &mut rules,
                    SandboxPathPattern::new(root, slash_path(path)),
                );
            }
        }
        rules
    }
}

fn filesystem_root(path: &Path) -> PathBuf {
    path.ancestors()
        .last()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| path.to_path_buf())
}

fn is_filesystem_root(path: &Path) -> bool {
    filesystem_root(path) == path
}

fn has_glob_metacharacters(value: &str) -> bool {
    value
        .chars()
        .any(|character| matches!(character, '*' | '?' | '[' | ']'))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilesystemAccess {
    Read,
    Write,
}

impl FilesystemAccess {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedPath {
    pub candidate: PathBuf,
    pub resolved_anchor: PathBuf,
    pub protected: bool,
}

#[derive(Debug, Clone)]
pub enum PathDecision {
    Allowed(PathBuf),
    NeedsApproval {
        candidate: PathBuf,
        resolved_anchor: PathBuf,
    },
    Denied(String),
}

#[derive(Debug, Clone, Default)]
pub struct ApprovalContext {
    pub context_id: String,
    pub session_id: String,
    pub attempt_id: String,
    pub thread_id: String,
    pub root_turn_id: String,
    pub trigger_event_id: String,
    pub trigger_sequence: u64,
}

type PrincipalPolicyMap = HashMap<(String, String), (Option<PermissionMode>, Option<SandboxMode>)>;

pub struct PermissionBroker {
    profile: Arc<PermissionProfile>,
    automatic_approval: Arc<dyn ApprovalProvider>,
    human_approval: Arc<dyn ApprovalProvider>,
    auto_review_model: std::sync::RwLock<Option<String>>,
    /// Durable Session policy projected into the live authorization boundary.
    /// The startup Profile remains the fallback for Sessions without an
    /// override and for work that is not causally attached to a Session.
    session_sandbox_modes: std::sync::RwLock<HashMap<String, SandboxMode>>,
    session_permission_modes: std::sync::RwLock<HashMap<String, PermissionMode>>,
    /// Durable Principal-first policy keyed by `(agent_id, principal_id)`.
    /// When present, it acts as the effective ceiling; Session and per-request
    /// settings may only narrow downward.
    principal_policies: std::sync::RwLock<PrincipalPolicyMap>,
    /// Mapping from `session_id` to owning `agent_id` for Principal policy lookup.
    session_agents: std::sync::RwLock<HashMap<String, String>>,
    /// Sole active bound Principal per Session. Removed immediately when a
    /// Session has 0 or >=2 active bindings so multi-principal Sessions never
    /// inherit an ambiguous Principal policy.
    session_sole_principals: std::sync::RwLock<HashMap<String, String>>,
}

impl PermissionBroker {
    pub fn new(profile: Arc<PermissionProfile>, approval: Arc<dyn ApprovalProvider>) -> Self {
        Self::new_with_reviewers(profile, Arc::clone(&approval), approval)
    }

    pub fn new_with_reviewers(
        profile: Arc<PermissionProfile>,
        automatic_approval: Arc<dyn ApprovalProvider>,
        human_approval: Arc<dyn ApprovalProvider>,
    ) -> Self {
        let auto_review_model = std::sync::RwLock::new(profile.auto_review_model.clone());
        Self {
            profile,
            automatic_approval,
            human_approval,
            auto_review_model,
            session_sandbox_modes: std::sync::RwLock::new(HashMap::new()),
            session_permission_modes: std::sync::RwLock::new(HashMap::new()),
            principal_policies: std::sync::RwLock::new(HashMap::new()),
            session_agents: std::sync::RwLock::new(HashMap::new()),
            session_sole_principals: std::sync::RwLock::new(HashMap::new()),
        }
    }

    pub fn set_principal_policy(
        &self,
        agent_id: &str,
        principal_id: &str,
        permission_mode: Option<PermissionMode>,
        sandbox_mode: Option<SandboxMode>,
    ) {
        let mut policies = self
            .principal_policies
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let key = (agent_id.to_string(), principal_id.to_string());
        if permission_mode.is_none() && sandbox_mode.is_none() {
            policies.remove(&key);
        } else {
            policies.insert(key, (permission_mode, sandbox_mode));
        }
    }

    pub fn principal_policy(
        &self,
        agent_id: &str,
        principal_id: &str,
    ) -> (Option<PermissionMode>, Option<SandboxMode>) {
        self.principal_policies
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&(agent_id.to_string(), principal_id.to_string()))
            .copied()
            .unwrap_or((None, None))
    }

    pub fn set_session_agent(&self, session_id: &str, agent_id: &str) {
        self.session_agents
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(session_id.to_string(), agent_id.to_string());
    }

    pub fn session_agent(&self, session_id: &str) -> Option<String> {
        self.session_agents
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(session_id)
            .cloned()
    }

    pub fn set_session_sole_principal(&self, session_id: &str, principal_id: Option<&str>) {
        let mut principals = self
            .session_sole_principals
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match principal_id {
            Some(principal_id) if !principal_id.is_empty() => {
                principals.insert(session_id.to_string(), principal_id.to_string());
            }
            _ => {
                principals.remove(session_id);
            }
        }
    }

    pub fn session_sole_principal(&self, session_id: &str) -> Option<String> {
        self.session_sole_principals
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(session_id)
            .cloned()
    }

    pub fn profile_for_principal(
        &self,
        agent_id: &str,
        principal_id: &str,
    ) -> Arc<PermissionProfile> {
        let (permission_mode, sandbox_mode) = self.principal_policy(agent_id, principal_id);
        self.profile_with_overrides(permission_mode, sandbox_mode)
    }

    pub fn profile_for_session_and_principal(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
    ) -> Arc<PermissionProfile> {
        let request_mode = CURRENT_REQUEST_PERMISSION_MODE
            .try_with(|(scope, mode)| mode.filter(|_| scope == session_id))
            .ok()
            .flatten();
        self.resolve_effective_profile(Some(session_id), principal_id, request_mode)
    }

    fn resolve_active_principal(
        &self,
        session_id: Option<&str>,
        explicit_principal: Option<&str>,
    ) -> Option<String> {
        if let Some(principal_id) = explicit_principal.filter(|id| !id.is_empty()) {
            return Some(principal_id.to_string());
        }
        if let Ok(Some(principal_id)) = crate::tool::CURRENT_PRINCIPAL_ID.try_with(Clone::clone) {
            if !principal_id.is_empty() {
                return Some(principal_id);
            }
        }
        session_id.and_then(|sid| self.session_sole_principal(sid))
    }

    fn narrow_profile_with_mode(
        &self,
        ceiling: &Arc<PermissionProfile>,
        override_mode: PermissionMode,
    ) -> Arc<PermissionProfile> {
        let rank = |mode: PermissionMode| match mode {
            PermissionMode::RequestApproval => Some(0u8),
            PermissionMode::AutoReview => Some(1u8),
            PermissionMode::FullAccess => Some(2u8),
            PermissionMode::Custom => None,
        };
        match (rank(ceiling.mode), rank(override_mode)) {
            (Some(c_rank), Some(o_rank)) if o_rank < c_rank => {
                self.profile_with_overrides(Some(override_mode), None)
            }
            (Some(_), Some(_)) => Arc::clone(ceiling),
            (None, Some(_))
                if override_mode == PermissionMode::RequestApproval
                    || (override_mode == PermissionMode::AutoReview
                        && ceiling.sandbox_mode == SandboxMode::DangerFullAccess) =>
            {
                self.profile_with_overrides(Some(override_mode), None)
            }
            _ => Arc::clone(ceiling),
        }
    }

    fn resolve_effective_profile(
        &self,
        session_id: Option<&str>,
        explicit_principal: Option<&str>,
        request_mode: Option<PermissionMode>,
    ) -> Arc<PermissionProfile> {
        let agent_id = session_id.and_then(|sid| self.session_agent(sid));
        let principal_id = self.resolve_active_principal(session_id, explicit_principal);
        let principal_policy = match (agent_id.as_deref(), principal_id.as_deref()) {
            (Some(agent_id), Some(principal_id)) => self.principal_policy(agent_id, principal_id),
            _ => (None, None),
        };
        let (session_mode, session_sandbox) = session_id
            .map(|sid| {
                (
                    self.session_permission_mode(sid),
                    self.session_sandbox_mode(sid),
                )
            })
            .unwrap_or((None, None));
        if principal_policy.0.is_none() && principal_policy.1.is_none() {
            if let Some(mode) = request_mode {
                return self.profile_with_overrides(Some(mode), None);
            }
            return self.profile_with_overrides(session_mode, session_sandbox);
        }
        let ceiling = self.profile_with_overrides(principal_policy.0, principal_policy.1);
        if let Some(mode) = request_mode {
            return self.narrow_profile_with_mode(&ceiling, mode);
        }
        if let Some(mode) = session_mode {
            return self.narrow_profile_with_mode(&ceiling, mode);
        }
        if let Some(sandbox) = session_sandbox {
            let sandbox_rank = |mode: SandboxMode| match mode {
                SandboxMode::WorkspaceWrite => 0u8,
                SandboxMode::DangerFullAccess => 1u8,
            };
            if sandbox_rank(sandbox) < sandbox_rank(ceiling.sandbox_mode) {
                if ceiling.mode == PermissionMode::FullAccess {
                    return self
                        .profile_with_overrides(Some(PermissionMode::RequestApproval), None);
                }
                let mut narrowed = ceiling.as_ref().clone();
                narrowed.sandbox_mode = sandbox;
                narrowed.network = self.profile.configured_network;
                return Arc::new(narrowed);
            }
        }
        ceiling
    }

    pub fn set_session_permission_mode(&self, session_id: &str, mode: Option<PermissionMode>) {
        let mut modes = self
            .session_permission_modes
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match mode {
            Some(mode) => {
                modes.insert(session_id.to_string(), mode);
            }
            None => {
                modes.remove(session_id);
            }
        }
    }

    pub fn session_permission_mode(&self, session_id: &str) -> Option<PermissionMode> {
        self.session_permission_modes
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(session_id)
            .copied()
    }

    pub fn set_session_sandbox_mode(&self, session_id: &str, mode: Option<SandboxMode>) {
        let mut modes = self
            .session_sandbox_modes
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match mode {
            Some(mode) => {
                modes.insert(session_id.to_string(), mode);
            }
            None => {
                modes.remove(session_id);
            }
        }
    }

    pub fn session_sandbox_mode(&self, session_id: &str) -> Option<SandboxMode> {
        self.session_sandbox_modes
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(session_id)
            .copied()
    }

    pub fn profile(&self) -> Arc<PermissionProfile> {
        let mut profile = self.base_profile();
        write_roots::ACTIVE
            .try_with(|roots| {
                if !roots.is_empty() && !profile.workspace_boundary {
                    let profile = Arc::make_mut(&mut profile);
                    for root in roots {
                        push_unique(&mut profile.read_roots, root.clone());
                        push_unique(&mut profile.write_roots, root.clone());
                    }
                }
            })
            .ok();
        profile
    }

    fn base_profile(&self) -> Arc<PermissionProfile> {
        if let Ok(Some(edge_override)) = CURRENT_EDGE_PERMISSION_OVERRIDE.try_with(Clone::clone) {
            return self.profile_with_edge_override(&edge_override);
        }
        let session_id = crate::tool::CURRENT_SESSION_ID.try_with(Clone::clone).ok();
        let request_mode = CURRENT_REQUEST_PERMISSION_MODE
            .try_with(|(scope, mode)| {
                let same_session = session_id
                    .as_deref()
                    .map(|sid| sid == scope)
                    .unwrap_or(true);
                mode.filter(|_| same_session)
            })
            .ok()
            .flatten();
        self.resolve_effective_profile(session_id.as_deref(), None, request_mode)
    }

    fn profile_with_edge_override(
        &self,
        edge_override: &EdgePermissionOverride,
    ) -> Arc<PermissionProfile> {
        let mut profile = self.profile.as_ref().clone();
        profile.enforce_protected_paths |= edge_override.enforce_protected_paths;
        if let Some((sandbox_mode, approval_policy, reviewer)) = edge_override.mode.preset() {
            profile.mode = edge_override.mode;
            profile.sandbox_mode = sandbox_mode;
            profile.approval_policy = approval_policy;
            profile.reviewer = reviewer;
            profile.network = match sandbox_mode {
                SandboxMode::DangerFullAccess => true,
                SandboxMode::WorkspaceWrite => self.profile.configured_network,
            };
        }
        Arc::new(profile)
    }

    pub fn startup_profile(&self) -> Arc<PermissionProfile> {
        Arc::clone(&self.profile)
    }

    pub fn profile_for_session(&self, session_id: &str) -> Arc<PermissionProfile> {
        let mode = CURRENT_REQUEST_PERMISSION_MODE
            .try_with(|(scope, mode)| mode.filter(|_| scope == session_id))
            .ok()
            .flatten();
        self.profile_for_request(session_id, mode)
    }

    pub(crate) fn profile_for_request(
        &self,
        session_id: &str,
        mode: Option<PermissionMode>,
    ) -> Arc<PermissionProfile> {
        self.resolve_effective_profile(Some(session_id), None, mode)
    }

    /// The standing policy for resources that outlive a single request.
    pub(crate) fn session_profile(&self, session_id: &str) -> Arc<PermissionProfile> {
        self.resolve_effective_profile(Some(session_id), None, None)
    }

    fn profile_with_overrides(
        &self,
        permission_mode: Option<PermissionMode>,
        sandbox_mode: Option<SandboxMode>,
    ) -> Arc<PermissionProfile> {
        if let Some(mode) = permission_mode {
            let Some((sandbox_mode, approval_policy, reviewer)) = mode.preset() else {
                return Arc::clone(&self.profile);
            };
            if mode == self.profile.mode && sandbox_mode == self.profile.sandbox_mode {
                return Arc::clone(&self.profile);
            }
            let mut profile = self.profile.as_ref().clone();
            profile.mode = mode;
            profile.sandbox_mode = sandbox_mode;
            profile.approval_policy = approval_policy;
            profile.reviewer = reviewer;
            profile.network = match sandbox_mode {
                SandboxMode::DangerFullAccess => true,
                SandboxMode::WorkspaceWrite => self.profile.configured_network,
            };
            return Arc::new(profile);
        }

        let requested = sandbox_mode;
        let Some(requested) = requested.filter(|mode| *mode != self.profile.sandbox_mode) else {
            return Arc::clone(&self.profile);
        };
        let mut profile = self.profile.as_ref().clone();
        profile.mode = PermissionMode::Custom;
        profile.sandbox_mode = requested;
        // Full access necessarily permits network. Returning to a Workspace
        // sandbox restores the operator's original restricted-mode choice;
        // the effective full-access value deliberately does not erase it.
        profile.network = match requested {
            SandboxMode::DangerFullAccess => true,
            SandboxMode::WorkspaceWrite => self.profile.configured_network,
        };
        Arc::new(profile)
    }

    pub fn policy_digest(&self) -> String {
        self.policy_digest_for_profile(&self.base_profile())
    }

    pub(crate) fn policy_digest_for_profile(&self, profile: &PermissionProfile) -> String {
        let auto_review_model = self
            .auto_review_model
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let mut material = serde_json::json!({
            "mode": profile.mode,
            "sandbox_mode": profile.sandbox_mode,
            "approval_policy": profile.approval_policy,
            "reviewer": profile.reviewer,
            "auto_review_model": auto_review_model,
            "workspace_root": profile.workspace_root,
            "read_roots": profile.read_roots,
            "write_roots": profile.write_roots,
            "protected_paths": profile.protected_paths,
            "network": profile.network,
            "shell_environment_policy": profile.shell_environment_policy,
        });
        if profile.workspace_boundary {
            material["workspace_boundary"] = serde_json::json!(true);
        }
        if profile.enforce_protected_paths {
            material["enforce_protected_paths"] = serde_json::json!(true);
        }
        let bytes = serde_json::to_vec(&material).unwrap_or_default();
        format!("policy_{:x}", Sha256::digest(bytes))
    }

    pub fn auto_review_model(&self) -> Option<String> {
        self.auto_review_model
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn set_auto_review_model(&self, model: Option<String>) {
        *self
            .auto_review_model
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = model;
    }

    pub fn pending_approval_status(&self) -> ApprovalStatus {
        match self.profile().reviewer {
            ReviewerKind::User => ApprovalStatus::PendingHuman,
            ReviewerKind::AutoReview | ReviewerKind::Deny => ApprovalStatus::PendingAuto,
        }
    }

    pub async fn review(
        &self,
        request: &ApprovalRequest,
    ) -> Result<ApprovalDecision, PermissionError> {
        match self.profile().reviewer {
            ReviewerKind::User => self.review_human(request).await,
            ReviewerKind::AutoReview => match self.review_automatic(request).await {
                Ok(ApprovalDecision::AskHuman { .. }) => self.review_human(request).await,
                Ok(decision) => Ok(decision),
                Err(error) => {
                    tracing::warn!(
                        approval_id = %request.approval_id,
                        %error,
                        event_code = "permission.auto_review.fallback_to_human",
                        "Automatic permission review could not complete; requesting human review"
                    );
                    self.review_human(request).await
                }
            },
            ReviewerKind::Deny => Ok(ApprovalDecision::Deny {
                rationale: "the current permission Profile forbids capability expansion"
                    .to_string(),
                risk_tags: vec!["permission_profile_deny".to_string()],
            }),
        }
    }

    pub async fn review_automatic(
        &self,
        request: &ApprovalRequest,
    ) -> Result<ApprovalDecision, PermissionError> {
        let mut decision = self.automatic_approval.review(request).await?;
        if let (ApprovalDecision::AllowLease { risk_tags, .. }, Some(offer)) =
            (&mut decision, request.lease_offer.as_ref())
        {
            *risk_tags =
                bind_capability_lease_scope_risk_tags(std::mem::take(risk_tags), offer.scope);
            risk_tags.retain(|tag| tag != crate::approval::APP_INTERACTION_TAG);
            if offer.offers_app_interaction() {
                risk_tags.push(crate::approval::APP_INTERACTION_TAG.into());
            }
        }
        Ok(decision)
    }

    pub async fn review_human(
        &self,
        request: &ApprovalRequest,
    ) -> Result<ApprovalDecision, PermissionError> {
        self.human_approval.review(request).await
    }

    pub fn approval_requirement_for_path(
        &self,
        input: &str,
        access: FilesystemAccess,
        tool: &str,
        operation: &str,
    ) -> Result<(PathBuf, Option<ApprovalRequirement>), PermissionError> {
        let (candidate, _, requirement) =
            self.approval_for_resolved(input, access, tool, operation)?;
        Ok((candidate, requirement))
    }

    pub(crate) fn approval_requirement_for_opened_read(
        &self,
        input: &str,
    ) -> Result<(PathBuf, PathBuf, Option<ApprovalRequirement>), PermissionError> {
        self.approval_for_resolved(input, FilesystemAccess::Read, "read", "read")
    }

    fn approval_for_resolved(
        &self,
        input: &str,
        access: FilesystemAccess,
        tool: &str,
        operation: &str,
    ) -> Result<(PathBuf, PathBuf, Option<ApprovalRequirement>), PermissionError> {
        let profile = self.profile();
        let resolved = profile.resolve_candidate(input)?;
        let canonical = resolved.resolved_anchor.clone();
        match profile.inspect_resolved_path(resolved, access) {
            PathDecision::Allowed(path) => Ok((path, canonical, None)),
            PathDecision::Denied(reason) => Err(reason.into()),
            PathDecision::NeedsApproval {
                candidate,
                resolved_anchor,
            } => {
                if profile.approval_policy == ApprovalPolicy::Never {
                    return Err(
                        "the current permission Profile does not allow out-of-bound capabilities"
                            .into(),
                    );
                }
                let requested = match access {
                    FilesystemAccess::Read => CapabilityDelta {
                        read_roots: vec![resolved_anchor],
                        ..CapabilityDelta::default()
                    },
                    FilesystemAccess::Write => CapabilityDelta {
                        write_roots: vec![resolved_anchor],
                        ..CapabilityDelta::default()
                    },
                };
                Ok((
                    candidate.clone(),
                    canonical,
                    Some(ApprovalRequirement {
                        action: ApprovalAction::ToolOperation {
                            tool: tool.to_string(),
                            operation: operation.to_string(),
                            target: Some(candidate.clone()),
                        },
                        requested,
                        justification: format!(
                            "tool {tool} requires {} access to '{}'",
                            access.as_str(),
                            candidate.display(),
                        ),
                        requested_scope: ApprovalScope::Thread,
                    }),
                ))
            }
        }
    }

    // Window authority is keyed by the exact operation and process incarnation.
    // It does not imply any filesystem, network, or secret capability.
    fn needs_review(
        profile: &PermissionProfile,
        action: &ApprovalAction,
        requested: &CapabilityDelta,
    ) -> Result<bool, PermissionError> {
        let window = matches!(action, ApprovalAction::ToolOperation {tool,..}
            if tool == crate::computer_use::TOOL || tool == crate::host_tools::BROWSER_USE);
        let mobile = matches!(action, ApprovalAction::ToolOperation { tool, .. }
            if crate::mobile_sandbox::is_mobile_sandbox_tool(tool));
        if window && profile.workspace_boundary {
            return Err("workspace-only service cannot access the desktop".into());
        }
        Ok(!profile.full_access() && (window || mobile || !requested.is_empty()))
    }

    pub fn approval_requirement_for_delta(
        &self,
        action: ApprovalAction,
        requested: CapabilityDelta,
        justification: String,
    ) -> Result<Option<ApprovalRequirement>, PermissionError> {
        let profile = self.profile();
        if !Self::needs_review(&profile, &action, &requested)? {
            return Ok(None);
        }
        if profile.approval_policy == ApprovalPolicy::Never {
            return Err(
                "the current permission Profile does not allow out-of-bound capabilities".into(),
            );
        }
        Ok(Some(ApprovalRequirement {
            action,
            requested,
            justification,
            requested_scope: ApprovalScope::Thread,
        }))
    }

    pub async fn authorize_path(
        &self,
        input: &str,
        access: FilesystemAccess,
        tool: &str,
        operation: &str,
        context: ApprovalContext,
    ) -> Result<PathBuf, PermissionError> {
        let (candidate, requirement) =
            self.approval_requirement_for_path(input, access, tool, operation)?;
        match requirement {
            None => Ok(candidate),
            Some(requirement) => {
                self.authorize_delta(
                    requirement.action,
                    requirement.requested,
                    requirement.justification,
                    context,
                )
                .await?;
                Ok(candidate)
            }
        }
    }

    pub async fn authorize_delta(
        &self,
        action: ApprovalAction,
        requested: CapabilityDelta,
        justification: String,
        context: ApprovalContext,
    ) -> Result<(), PermissionError> {
        let profile = self.profile();
        if !Self::needs_review(&profile, &action, &requested)? {
            return Ok(());
        }
        if profile.approval_policy == ApprovalPolicy::Never {
            return Err(
                "the current permission Profile does not allow out-of-bound capabilities".into(),
            );
        }
        let policy_digest = self.policy_digest();
        if CURRENT_DURABLE_APPROVAL
            .try_with(|grant| {
                grant
                    .as_ref()
                    .is_some_and(|grant| grant.covers(&action, &requested, &policy_digest))
            })
            .unwrap_or(false)
        {
            return Ok(());
        }
        let approval_id = format!(
            "approval_{}_{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
            std::process::id()
        );
        let decision = self
            .review(&ApprovalRequest {
                approval_id,
                context_id: nonempty(context.context_id, "default-context"),
                session_id: nonempty(context.session_id, "default-session"),
                attempt_id: nonempty(context.attempt_id, "unknown-attempt"),
                thread_id: nonempty(context.thread_id, "unknown-thread"),
                root_turn_id: nonempty(context.root_turn_id, "unknown-root-turn"),
                trigger_event_id: nonempty(context.trigger_event_id, "unknown-trigger"),
                trigger_sequence: context.trigger_sequence,
                model_alias: None,
                action,
                requested,
                justification,
                secret_request: None,
                lease_offer: None,
            })
            .await?;
        match decision {
            ApprovalDecision::AllowOnce { rationale, .. } => {
                tracing::info!(event_code = "permission.review.allow_once", %rationale, "Permission reviewer allowed a one-time capability expansion");
                Ok(())
            }
            ApprovalDecision::AllowLease { .. } => {
                Err("the current direct permission request has no Capability Lease offer; the reviewer cannot approve a lease".into())
            }
            ApprovalDecision::Deny { rationale, .. } => {
                Err(format!("permission review rejected this operation: {rationale}").into())
            }
            ApprovalDecision::AskHuman { rationale, .. } => {
                Err(format!("the reviewer requested human confirmation, but the current approval chain has no available human channel: {rationale}").into())
            }
        }
    }
}

fn nonempty(value: String, fallback: &str) -> String {
    if value.trim().is_empty() {
        fallback.to_string()
    } else {
        value
    }
}

fn canonicalize_existing(path: &Path, kind: &str) -> Result<PathBuf, PermissionError> {
    std::fs::canonicalize(path).map_err(|error| {
        format!(
            "failed to resolve permission configuration {kind} '{}': {error}",
            path.display()
        )
        .into()
    })
}

fn resolve_existing_or_parent(path: &Path) -> Result<PathBuf, PermissionError> {
    let resolved = crate::sandbox::resolve_denied_path(path, "candidate")
        .map_err(|error| PermissionError::from(error.to_string()))?;
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
        && resolved != path
    {
        return crate::sandbox::resolve_denied_path(&resolved, "candidate")
            .map_err(|error| PermissionError::from(error.to_string()));
    }
    Ok(resolved)
}

fn path_matches_pattern(candidate: &Path, resolved: &Path, pattern: &str) -> bool {
    if !has_glob_metacharacters(pattern) {
        let protected = Path::new(pattern);
        let literal_match = [candidate, resolved].into_iter().any(|path| {
            path.ancestors().any(|ancestor| {
                if protected.is_absolute() {
                    ancestor == protected
                } else {
                    ancestor.ends_with(protected)
                }
            })
        });
        if literal_match || !protected.is_absolute() {
            return literal_match;
        }
        return match (
            resolve_denied_path(protected, "protected"),
            resolve_denied_path(candidate, "candidate"),
        ) {
            (Ok(protected), Ok(candidate)) => candidate.starts_with(protected),
            // A broken alias cannot become an authorization bypass.
            _ => true,
        };
    }
    let is_relative_pattern = !Path::new(pattern).is_absolute();
    let Ok(pattern) = Pattern::new(pattern) else {
        return true;
    };
    let options = MatchOptions {
        case_sensitive: true,
        require_literal_separator: true,
        require_literal_leading_dot: false,
    };
    [candidate, resolved].into_iter().any(|path| {
        let normalized = path.to_string_lossy().replace('\\', "/");
        let without_root = normalized.trim_start_matches('/');
        if pattern.matches_with(&normalized, options)
            || pattern.matches_with(without_root, options)
            || path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| pattern.matches_with(name, options))
        {
            return true;
        }
        if is_relative_pattern {
            let mut rest = without_root;
            while let Some((_, suffix)) = rest.split_once('/') {
                if pattern.matches_with(suffix, options) {
                    return true;
                }
                rest = suffix;
            }
        }
        false
    })
}

fn slash_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn push_unique_sandbox_pattern(
    patterns: &mut Vec<SandboxPathPattern>,
    pattern: SandboxPathPattern,
) {
    if !patterns.iter().any(|existing| existing == &pattern) {
        patterns.push(pattern);
    }
}

fn push_unique(paths: &mut Vec<PathBuf>, path: PathBuf) {
    if !paths.iter().any(|existing| existing == &path) {
        paths.push(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approval::{
        capability_lease_scope, CapabilityLeaseOffer, DenyAllApprovalProvider,
        CAPABILITY_LEASE_SESSION_SCOPE_RISK_TAG,
    };
    use crate::memory::CapabilityLeaseScope;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    struct CountingApprovalProvider {
        calls: Arc<AtomicUsize>,
        rationale: &'static str,
    }

    #[async_trait::async_trait]
    impl ApprovalProvider for CountingApprovalProvider {
        async fn review(
            &self,
            _request: &ApprovalRequest,
        ) -> Result<ApprovalDecision, Box<dyn std::error::Error + Send + Sync>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(ApprovalDecision::AllowOnce {
                rationale: self.rationale.to_string(),
                risk_tags: vec!["test".to_string()],
            })
        }
    }

    struct FixedApprovalProvider(ApprovalDecision);

    #[async_trait::async_trait]
    impl ApprovalProvider for FixedApprovalProvider {
        async fn review(
            &self,
            _request: &ApprovalRequest,
        ) -> Result<ApprovalDecision, Box<dyn std::error::Error + Send + Sync>> {
            Ok(self.0.clone())
        }
    }

    fn profile(root: &Path) -> PermissionProfile {
        let config = PermissionConfig {
            workspace_root: root.to_string_lossy().into_owned(),
            read_roots: Vec::new(),
            write_roots: Vec::new(),
            ..PermissionConfig::default()
        };
        PermissionProfile::from_config(&config).unwrap()
    }

    #[tokio::test]
    async fn automatic_reviewer_cannot_widen_the_runtime_offered_scope() {
        let root = TempDir::new().unwrap();
        let broker = PermissionBroker::new(
            Arc::new(profile(root.path())),
            Arc::new(FixedApprovalProvider(ApprovalDecision::AllowLease {
                rationale: "allow the requested directory".to_string(),
                risk_tags: vec![CAPABILITY_LEASE_SESSION_SCOPE_RISK_TAG.to_string()],
            })),
        );
        let request = ApprovalRequest {
            approval_id: "approval-scope-boundary".to_string(),
            context_id: "context-a".to_string(),
            session_id: "session-a".to_string(),
            attempt_id: "attempt-a".to_string(),
            thread_id: "thread-a".to_string(),
            root_turn_id: "turn-a".to_string(),
            trigger_event_id: "event-a".to_string(),
            trigger_sequence: 1,
            model_alias: None,
            action: ApprovalAction::ToolOperation {
                tool: "write".to_string(),
                operation: "write file".to_string(),
                target: None,
            },
            requested: CapabilityDelta {
                write_roots: vec![root.path().join("project")],
                ..CapabilityDelta::default()
            },
            justification: "create a project".to_string(),
            secret_request: None,
            lease_offer: Some(CapabilityLeaseOffer {
                principal_id: "principal-default".to_string(),
                agent_id: "agent-default".to_string(),
                session_id: "session-a".to_string(),
                thread_id: "thread-a".to_string(),
                scope: CapabilityLeaseScope::Thread,
                scope_id: "thread-a".to_string(),
                objective_id: None,
                target_id: "local".to_string(),
                capability: "filesystem.write".to_string(),
                capabilities: vec![
                    "filesystem.read".to_string(),
                    "filesystem.write".to_string(),
                ],
                requested: CapabilityDelta {
                    write_roots: vec![root.path().join("project")],
                    ..CapabilityDelta::default()
                },
                policy_digest: "policy-a".to_string(),
                duration_secs: 3600,
            }),
        };

        let decision = broker.review_automatic(&request).await.unwrap();
        assert!(matches!(decision, ApprovalDecision::AllowLease { .. }));
        assert_eq!(
            capability_lease_scope(decision.risk_tags(), CapabilityLeaseScope::Session),
            CapabilityLeaseScope::Thread
        );
    }

    #[test]
    fn canonical_containment_replaces_absolute_and_parent_syntax_rules() {
        let root = TempDir::new().unwrap();
        std::fs::create_dir(root.path().join("sub")).unwrap();
        std::fs::write(root.path().join("inside.txt"), "ok").unwrap();
        let profile = profile(root.path());

        assert!(matches!(
            profile
                .inspect_path(
                    root.path().join("inside.txt").to_str().unwrap(),
                    FilesystemAccess::Read
                )
                .unwrap(),
            PathDecision::Allowed(_)
        ));
        assert!(matches!(
            profile
                .inspect_path("sub/../inside.txt", FilesystemAccess::Read)
                .unwrap(),
            PathDecision::Allowed(_)
        ));
    }

    #[test]
    fn exact_missing_protected_path_is_retained_as_a_literal_native_denial() {
        let root = TempDir::new().unwrap();
        let mut config = PermissionConfig {
            workspace_root: root.path().to_string_lossy().into_owned(),
            read_roots: Vec::new(),
            write_roots: Vec::new(),
            ..PermissionConfig::default()
        };
        config
            .protected_paths
            .push("future-config.toml".to_string());
        let profile = PermissionProfile::from_config(&config).unwrap();
        assert!(profile
            .sandbox_protected_paths(&profile.read_roots)
            .contains(&profile.workspace_root.join("future-config.toml")));
    }

    #[cfg(unix)]
    #[test]
    fn protected_absolute_alias_denies_existing_and_future_targets() {
        let root = TempDir::new().unwrap();
        let actual = std::fs::canonicalize(root.path()).unwrap().join("actual");
        std::fs::create_dir(&actual).unwrap();
        let alias = root.path().join("alias");
        std::os::unix::fs::symlink(&actual, &alias).unwrap();
        std::fs::write(actual.join("secret"), "synthetic").unwrap();
        let config = PermissionConfig {
            workspace_root: actual.to_string_lossy().into_owned(),
            protected_paths: vec![
                alias.join("secret").to_string_lossy().into_owned(),
                alias.join("future/secret").to_string_lossy().into_owned(),
            ],
            ..PermissionConfig::default()
        };
        let profile = PermissionProfile::from_config(&config).unwrap();
        for path in [actual.join("secret"), actual.join("future/secret")] {
            for access in [FilesystemAccess::Read, FilesystemAccess::Write] {
                assert!(
                    matches!(
                        profile
                            .inspect_path(path.to_str().unwrap(), access)
                            .unwrap(),
                        PathDecision::Denied(_)
                    ),
                    "protected alias must cover {}",
                    path.display()
                );
            }
        }
        assert!(profile.path_allowed(&actual.join("public"), FilesystemAccess::Write));
        assert!(
            !actual.join("future").exists(),
            "checking cannot create denied paths"
        );
        let reverse = PermissionProfile::from_config(&PermissionConfig {
            protected_paths: vec![actual.join("future/secret").to_string_lossy().into_owned()],
            ..config
        })
        .unwrap();
        assert!(matches!(
            reverse
                .inspect_path(
                    alias.join("future/secret").to_str().unwrap(),
                    FilesystemAccess::Write
                )
                .unwrap(),
            PathDecision::Denied(_)
        ));
        assert!(reverse.path_allowed(&alias.join("future/public"), FilesystemAccess::Write));
    }

    #[test]
    fn outside_paths_are_read_only_and_protected_paths_cannot_escalate() {
        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let profile = profile(root.path());
        assert!(matches!(
            profile
                .inspect_path(outside.path().to_str().unwrap(), FilesystemAccess::Read)
                .unwrap(),
            PathDecision::Allowed(_)
        ));
        assert!(matches!(
            profile
                .inspect_path(outside.path().to_str().unwrap(), FilesystemAccess::Write)
                .unwrap(),
            PathDecision::NeedsApproval { .. }
        ));
        std::fs::write(root.path().join(".env"), "TOKEN=x").unwrap();
        assert!(matches!(
            profile
                .inspect_path(".env", FilesystemAccess::Read)
                .unwrap(),
            PathDecision::Denied(_)
        ));
        let outside_secret = outside.path().join(".env");
        std::fs::write(&outside_secret, "TOKEN=y").unwrap();
        assert!(matches!(
            profile
                .inspect_path(outside_secret.to_str().unwrap(), FilesystemAccess::Read)
                .unwrap(),
            PathDecision::Denied(_)
        ));
    }

    #[test]
    fn confined_artifact_paths_cannot_escalate_outside_or_override_protection() {
        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        std::fs::write(root.path().join("proof.txt"), "attachment").unwrap();
        std::fs::write(root.path().join(".env"), "synthetic-only").unwrap();
        let config = PermissionConfig {
            mode: PermissionMode::FullAccess,
            workspace_root: root.path().to_string_lossy().into_owned(),
            read_roots: vec![outside.path().to_string_lossy().into_owned()],
            write_roots: vec![outside.path().to_string_lossy().into_owned()],
            ..PermissionConfig::default()
        };
        let profile = PermissionProfile::from_config(&config)
            .unwrap()
            .confine_to_workspace();
        let broker = PermissionBroker::new(
            Arc::new(profile),
            Arc::new(DenyAllApprovalProvider::new("test")),
        );
        for mode in [
            PermissionMode::FullAccess,
            PermissionMode::RequestApproval,
            PermissionMode::AutoReview,
        ] {
            broker.set_session_permission_mode("confined", Some(mode));
            let profile = broker.profile_for_session("confined");
            for access in [FilesystemAccess::Read, FilesystemAccess::Write] {
                assert!(profile
                    .inspect_path(outside.path().to_str().unwrap(), access)
                    .is_err());
                assert!(matches!(
                    profile.inspect_path("proof.txt", access).unwrap(),
                    PathDecision::Allowed(_)
                ));
                assert!(matches!(
                    profile.inspect_path(".env", access).unwrap(),
                    PathDecision::Denied(_)
                ));
            }
            assert!(profile
                .canonical_permission_root(outside.path().to_str().unwrap())
                .is_err());
        }
    }

    #[test]
    fn confined_artifact_trees_check_source_and_prospective_destination_children() {
        let root = TempDir::new().unwrap();
        let staging = TempDir::new().unwrap();
        let profile = profile(root.path()).confine_to_workspace();
        let tree = root.path().join("tree");
        std::fs::create_dir(&tree).unwrap();
        std::fs::write(tree.join("proof.txt"), "attachment").unwrap();
        profile.enforce_transfer_tree(&tree, &tree).unwrap();
        std::fs::write(tree.join(".env"), "synthetic-only").unwrap();
        assert!(profile.enforce_transfer_tree(&tree, &tree).is_err());
        std::fs::write(staging.path().join(".env"), "synthetic-only").unwrap();
        assert!(profile
            .enforce_transfer_tree(staging.path(), &root.path().join("incoming"))
            .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn confined_artifact_paths_and_trees_reject_symlink_escape() {
        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        std::fs::write(outside.path().join("secret"), "synthetic-only").unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("escape")).unwrap();
        let profile = profile(root.path()).confine_to_workspace();
        for path in ["escape/secret", "escape/new.txt"] {
            assert!(profile.inspect_path(path, FilesystemAccess::Read).is_err());
            assert!(profile.inspect_path(path, FilesystemAccess::Write).is_err());
        }
        assert!(profile
            .enforce_transfer_tree(root.path(), root.path())
            .is_err());
    }

    #[test]
    fn additional_workspace_roots_are_readable_and_writable() {
        let root = TempDir::new().unwrap();
        let additional = TempDir::new().unwrap();
        let config = PermissionConfig {
            workspace_root: root.path().to_string_lossy().into_owned(),
            write_roots: vec![additional.path().to_string_lossy().into_owned()],
            ..PermissionConfig::default()
        };
        let profile = PermissionProfile::from_config(&config).unwrap();

        for access in [FilesystemAccess::Read, FilesystemAccess::Write] {
            assert!(matches!(
                profile
                    .inspect_path(additional.path().to_str().unwrap(), access)
                    .unwrap(),
                PathDecision::Allowed(_)
            ));
        }
    }

    #[test]
    fn default_permission_boundary_keeps_network_available() {
        let root = TempDir::new().unwrap();
        assert!(profile(root.path()).network);
    }

    #[test]
    fn product_modes_resolve_to_orthogonal_runtime_controls() {
        let config = PermissionConfig {
            mode: PermissionMode::RequestApproval,
            ..PermissionConfig::default()
        };
        assert_eq!(
            config.preset(),
            (
                SandboxMode::WorkspaceWrite,
                ApprovalPolicy::OnRequest,
                ReviewerKind::User,
            )
        );
        assert_eq!(
            PermissionConfig::default().preset().2,
            ReviewerKind::AutoReview
        );
        let config = PermissionConfig {
            mode: PermissionMode::FullAccess,
            ..PermissionConfig::default()
        };
        assert_eq!(
            config.preset(),
            (
                SandboxMode::DangerFullAccess,
                ApprovalPolicy::Never,
                ReviewerKind::Deny,
            )
        );

        let legacy_cli_full_access = PermissionConfig {
            mode: PermissionMode::Custom,
            sandbox_mode: SandboxMode::DangerFullAccess,
            ..PermissionConfig::default()
        };
        assert_eq!(
            legacy_cli_full_access.effective_mode(),
            PermissionMode::FullAccess,
            "the permission selector must describe an effective legacy full-access CLI override honestly",
        );
    }

    #[test]
    fn automatic_reviewer_model_route_is_optional_but_never_ambiguous() {
        let root = TempDir::new().unwrap();
        let configured = PermissionConfig {
            workspace_root: root.path().to_string_lossy().into_owned(),
            auto_review_model: Some("  reviewer-luna  ".to_string()),
            ..PermissionConfig::default()
        };
        assert_eq!(
            PermissionProfile::from_config(&configured)
                .unwrap()
                .auto_review_model
                .as_deref(),
            Some("reviewer-luna")
        );

        let invalid = PermissionConfig {
            workspace_root: root.path().to_string_lossy().into_owned(),
            auto_review_model: Some("   ".to_string()),
            ..PermissionConfig::default()
        };
        assert!(PermissionProfile::from_config(&invalid).is_err());
    }

    #[test]
    fn changing_the_automatic_reviewer_route_invalidates_permission_policy_digest() {
        let root = TempDir::new().unwrap();
        let profile = Arc::new(
            PermissionProfile::from_config(&PermissionConfig {
                workspace_root: root.path().to_string_lossy().into_owned(),
                ..PermissionConfig::default()
            })
            .unwrap(),
        );
        let broker = PermissionBroker::new(
            profile,
            Arc::new(DenyAllApprovalProvider::new("test reviewer")),
        );
        let before = broker.policy_digest();
        broker.set_auto_review_model(Some("reviewer-luna".to_string()));
        let after = broker.policy_digest();

        assert_ne!(before, after);
        assert_eq!(broker.auto_review_model().as_deref(), Some("reviewer-luna"));
    }

    #[test]
    fn default_protected_paths_compile_without_filesystem_enumeration() {
        let root = TempDir::new().unwrap();
        let profile = profile(root.path());
        let protected = profile.sandbox_protected_paths(&profile.read_roots);
        assert!(!protected.contains(&profile.workspace_root.join(".git")));
        assert!(protected.contains(&profile.workspace_root.join(".ssh")));
        assert!(protected.contains(&profile.workspace_root.join(".env")));
        assert!(profile
            .sandbox_protected_patterns(&profile.read_roots)
            .is_empty());
        assert!(!protected.iter().any(|path| is_filesystem_root(path)));
    }

    #[test]
    fn git_metadata_inherits_workspace_access_including_read_only_roots() {
        let repo = TempDir::new().unwrap();
        let readonly = TempDir::new().unwrap();
        for root in [repo.path(), readonly.path()] {
            std::fs::create_dir_all(root.join(".git")).unwrap();
            std::fs::create_dir_all(root.join("nested/.git")).unwrap();
        }
        let config = PermissionConfig {
            workspace_root: repo.path().to_string_lossy().into_owned(),
            read_only_outside_workspace: false,
            read_roots: vec![readonly.path().to_string_lossy().into_owned()],
            ..PermissionConfig::default()
        };
        let profile = PermissionProfile::from_config(&config).unwrap();
        for (root, writable) in [(repo.path(), true), (readonly.path(), false)] {
            for name in [".git", ".git/config", ".git/index.lock", "nested/.git/HEAD"] {
                let path = root.join(name);
                assert!(profile.path_allowed(&path, FilesystemAccess::Read));
                assert_eq!(
                    profile.path_allowed(&path, FilesystemAccess::Write),
                    writable
                );
            }
            for name in [".env", ".ssh/id_ed25519", ".morphz/config.toml"] {
                for access in [FilesystemAccess::Read, FilesystemAccess::Write] {
                    assert!(!profile.path_allowed(&root.join(name), access));
                }
            }
        }
    }

    #[test]
    fn explicit_git_protection_still_covers_the_directory_and_descendants() {
        let root = TempDir::new().unwrap();
        std::fs::create_dir_all(root.path().join("nested/.git")).unwrap();
        let mut config = PermissionConfig {
            workspace_root: root.path().to_string_lossy().into_owned(),
            ..PermissionConfig::default()
        };
        config.protected_paths.push(".git".into());
        let profile = PermissionProfile::from_config(&config).unwrap();
        let denied = profile.sandbox_protected_paths(&profile.read_roots);
        assert!(denied.contains(&profile.workspace_root.join(".git")));
        for name in [".git", ".git/config", "nested/.git/config"] {
            for access in [FilesystemAccess::Read, FilesystemAccess::Write] {
                assert!(matches!(
                    profile.inspect_path(name, access).unwrap(),
                    PathDecision::Denied(_)
                ));
            }
        }
    }

    #[test]
    fn custom_globs_remain_symbolic_for_capable_sandbox_backends() {
        let root = TempDir::new().unwrap();
        let mut config = PermissionConfig {
            workspace_root: root.path().to_string_lossy().into_owned(),
            ..PermissionConfig::default()
        };
        config.protected_paths.push("nested/**/.secret".to_string());
        let profile = PermissionProfile::from_config(&config).unwrap();
        assert!(profile
            .sandbox_protected_patterns(&profile.read_roots)
            .contains(&SandboxPathPattern::new(
                &profile.workspace_root,
                "nested/**/.secret",
            )));
    }

    #[tokio::test]
    async fn full_access_never_calls_approval_provider() {
        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let config = PermissionConfig {
            mode: PermissionMode::FullAccess,
            workspace_root: root.path().to_string_lossy().into_owned(),
            read_roots: Vec::new(),
            write_roots: Vec::new(),
            ..PermissionConfig::default()
        };
        let broker = PermissionBroker::new(
            Arc::new(PermissionProfile::from_config(&config).unwrap()),
            Arc::new(DenyAllApprovalProvider::new("must not be called")),
        );
        let allowed = broker
            .authorize_path(
                outside.path().to_str().unwrap(),
                FilesystemAccess::Read,
                "read",
                "read",
                ApprovalContext::default(),
            )
            .await
            .unwrap();
        assert_eq!(allowed, outside.path());
    }

    #[tokio::test]
    async fn session_sandbox_change_is_immediate_and_isolated() {
        let root = TempDir::new().unwrap();
        let broker = Arc::new(PermissionBroker::new(
            Arc::new(profile(root.path())),
            Arc::new(DenyAllApprovalProvider::new("test reviewer")),
        ));

        crate::tool::CURRENT_SESSION_ID
            .scope("session-a".to_string(), {
                let broker = Arc::clone(&broker);
                async move {
                    assert_eq!(broker.profile().sandbox_mode, SandboxMode::WorkspaceWrite);
                    broker
                        .set_session_sandbox_mode("session-a", Some(SandboxMode::DangerFullAccess));
                    // The second check represents a later tool preflight in
                    // the same live Evaluation: no new Turn is required.
                    assert!(broker.profile().full_access());
                }
            })
            .await;

        crate::tool::CURRENT_SESSION_ID
            .scope("session-b".to_string(), async {
                assert_eq!(broker.profile().sandbox_mode, SandboxMode::WorkspaceWrite);
            })
            .await;
        assert_eq!(broker.profile().sandbox_mode, SandboxMode::WorkspaceWrite);
    }

    #[tokio::test]
    async fn session_permission_presets_switch_complete_policy_and_reviewer_immediately() {
        let root = TempDir::new().unwrap();
        let automatic_calls = Arc::new(AtomicUsize::new(0));
        let human_calls = Arc::new(AtomicUsize::new(0));
        let config = PermissionConfig {
            mode: PermissionMode::FullAccess,
            workspace_root: root.path().to_string_lossy().into_owned(),
            network: false,
            ..PermissionConfig::default()
        };
        let broker = Arc::new(PermissionBroker::new_with_reviewers(
            Arc::new(PermissionProfile::from_config(&config).unwrap()),
            Arc::new(CountingApprovalProvider {
                calls: Arc::clone(&automatic_calls),
                rationale: "automatic",
            }),
            Arc::new(CountingApprovalProvider {
                calls: Arc::clone(&human_calls),
                rationale: "human",
            }),
        ));

        crate::tool::CURRENT_SESSION_ID
            .scope("session-a".to_string(), {
                let broker = Arc::clone(&broker);
                async move {
                    broker
                        .set_session_permission_mode("session-a", Some(PermissionMode::AutoReview));
                    let automatic = broker.profile();
                    assert_eq!(automatic.mode, PermissionMode::AutoReview);
                    assert_eq!(automatic.sandbox_mode, SandboxMode::WorkspaceWrite);
                    assert_eq!(automatic.approval_policy, ApprovalPolicy::OnRequest);
                    assert_eq!(automatic.reviewer, ReviewerKind::AutoReview);
                    assert!(!automatic.network);
                    broker
                        .authorize_delta(
                            ApprovalAction::ToolOperation {
                                tool: "exec".to_string(),
                                operation: "network".to_string(),
                                target: None,
                            },
                            CapabilityDelta {
                                network: true,
                                ..CapabilityDelta::default()
                            },
                            "automatic approval test".to_string(),
                            ApprovalContext::default(),
                        )
                        .await
                        .unwrap();

                    broker.set_session_permission_mode(
                        "session-a",
                        Some(PermissionMode::RequestApproval),
                    );
                    assert_eq!(broker.profile().reviewer, ReviewerKind::User);
                    broker
                        .authorize_delta(
                            ApprovalAction::ToolOperation {
                                tool: "exec".to_string(),
                                operation: "network".to_string(),
                                target: None,
                            },
                            CapabilityDelta {
                                network: true,
                                ..CapabilityDelta::default()
                            },
                            "human approval test".to_string(),
                            ApprovalContext::default(),
                        )
                        .await
                        .unwrap();

                    broker
                        .set_session_permission_mode("session-a", Some(PermissionMode::FullAccess));
                    let full = broker.profile();
                    assert!(full.full_access());
                    assert_eq!(full.approval_policy, ApprovalPolicy::Never);
                }
            })
            .await;

        assert_eq!(automatic_calls.load(Ordering::SeqCst), 1);
        assert_eq!(human_calls.load(Ordering::SeqCst), 1);
        crate::tool::CURRENT_SESSION_ID
            .scope("session-b".to_string(), async {
                assert!(broker.profile().full_access());
            })
            .await;
    }

    #[test]
    fn restricted_session_presets_restore_network_enabled_before_full_access_startup() {
        let root = TempDir::new().unwrap();
        let config = PermissionConfig {
            mode: PermissionMode::FullAccess,
            workspace_root: root.path().to_string_lossy().into_owned(),
            network: true,
            ..PermissionConfig::default()
        };
        let broker = PermissionBroker::new(
            Arc::new(PermissionProfile::from_config(&config).unwrap()),
            Arc::new(DenyAllApprovalProvider::new("must not be called")),
        );

        for mode in [PermissionMode::AutoReview, PermissionMode::RequestApproval] {
            broker.set_session_permission_mode("session-network", Some(mode));
            let profile = broker.profile_for_session("session-network");
            assert_eq!(profile.sandbox_mode, SandboxMode::WorkspaceWrite);
            assert!(
                profile.network,
                "{mode:?} must retain the configured network baseline"
            );
        }
    }

    #[tokio::test]
    async fn edge_permission_override_grants_full_access_while_enforcing_protected_paths() {
        let root = TempDir::new().unwrap();
        let workspace = root.path().join("workspace");
        let outside = root.path().join("outside");
        let protected = root.path().join("edge-state");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&protected).unwrap();
        let protected_file = protected.join("credentials.json");
        std::fs::write(&protected_file, "{}").unwrap();
        let outside_file = outside.join("note.txt");
        std::fs::write(&outside_file, "ok").unwrap();

        let restricted_config = PermissionConfig {
            mode: PermissionMode::RequestApproval,
            workspace_root: workspace.to_string_lossy().into_owned(),
            protected_paths: vec![protected.to_string_lossy().into_owned()],
            ..PermissionConfig::default()
        };
        let restricted_broker = PermissionBroker::new(
            Arc::new(PermissionProfile::from_config(&restricted_config).unwrap()),
            Arc::new(DenyAllApprovalProvider::new("must not be called")),
        );

        CURRENT_EDGE_PERMISSION_OVERRIDE
            .scope(
                Some(EdgePermissionOverride {
                    mode: PermissionMode::FullAccess,
                    enforce_protected_paths: true,
                }),
                async {
                    let profile = restricted_broker.profile();
                    assert!(profile.full_access());
                    assert!(profile.enforce_protected_paths);
                    let (_path, requirement) = restricted_broker
                        .approval_requirement_for_path(
                            &outside_file.to_string_lossy(),
                            FilesystemAccess::Write,
                            "write",
                            "write_file",
                        )
                        .unwrap();
                    assert!(requirement.is_none());
                    let network_req = restricted_broker
                        .approval_requirement_for_delta(
                            ApprovalAction::Shell {
                                command: "curl https://example.com".to_string(),
                                cwd: outside.clone(),
                            },
                            CapabilityDelta {
                                network: true,
                                read_roots: vec![outside.clone()],
                                ..CapabilityDelta::default()
                            },
                            "edge full access".to_string(),
                        )
                        .unwrap();
                    assert!(network_req.is_none());

                    for access in [FilesystemAccess::Read, FilesystemAccess::Write] {
                        let error = restricted_broker
                            .approval_requirement_for_path(
                                &protected_file.to_string_lossy(),
                                access,
                                "read",
                                "read_file",
                            )
                            .unwrap_err();
                        assert!(
                            error.to_string().contains("protected_paths"),
                            "expected protected_paths denial for {access:?}: {error}"
                        );
                    }
                },
            )
            .await;

        // Without Edge override, standard local FullAccess profile remains unchanged.
        let mut local_full_config = restricted_config;
        local_full_config.mode = PermissionMode::FullAccess;
        let local_full_broker = PermissionBroker::new(
            Arc::new(PermissionProfile::from_config(&local_full_config).unwrap()),
            Arc::new(DenyAllApprovalProvider::new("must not be called")),
        );
        assert!(!local_full_broker.profile().enforce_protected_paths);
        let (_path, req) = local_full_broker
            .approval_requirement_for_path(
                &protected_file.to_string_lossy(),
                FilesystemAccess::Read,
                "read",
                "read_file",
            )
            .unwrap();
        assert!(req.is_none());
    }

    #[test]
    fn missing_parent_traversal_dangling_symlink_and_multi_segment_relative_globs_are_enforced() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let outside = root.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();

        let config = PermissionConfig {
            workspace_root: workspace.to_string_lossy().into_owned(),
            protected_paths: vec!["secrets/*".to_string()],
            ..Default::default()
        };
        let mut profile = PermissionProfile::from_config(&config).unwrap();
        profile.workspace_boundary = true;

        // 1. Non-existent intermediate directory followed by .. must not collapse to workspace.
        let escape = profile.resolve_candidate("missing/../../outside/escape.txt");
        assert!(
            escape.is_err(),
            "expected workspace boundary rejection for missing/../.. escape, got: {escape:?}"
        );

        // 2. Dangling symlink inside workspace must be rejected instead of falling back to parent.
        #[cfg(unix)]
        {
            let link = workspace.join("dangling");
            std::os::unix::fs::symlink(outside.join("future_target.txt"), &link).unwrap();
            let dangling = profile.resolve_candidate("dangling");
            assert!(
                dangling.is_err(),
                "expected dangling symlink rejection, got: {dangling:?}"
            );
        }

        // 3. Multi-segment relative glob like `secrets/*` must match nested targets.
        let secret = profile.resolve_candidate("secrets/api.key").unwrap();
        assert!(
            secret.protected,
            "expected secrets/api.key to match relative protected_paths glob 'secrets/*'"
        );
    }

    #[tokio::test]
    async fn principal_policy_is_ceiling_with_downward_only_narrowing_and_isolation() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let config = PermissionConfig {
            workspace_root: workspace.to_string_lossy().into_owned(),
            mode: PermissionMode::RequestApproval,
            ..Default::default()
        };
        let broker = PermissionBroker::new(
            Arc::new(PermissionProfile::from_config(&config).unwrap()),
            Arc::new(DenyAllApprovalProvider::new("deny")),
        );

        let agent = "agent-1";
        let owner = "morphz:owner:0123456789abcdef";
        let collab = "morphz:collab:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let shared = "morphz:shared:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        broker.set_session_agent("sess-owner-desk", agent);
        broker.set_session_sole_principal("sess-owner-desk", Some(owner));
        broker.set_session_agent("sess-owner-narrow", agent);
        broker.set_session_sole_principal("sess-owner-narrow", Some(owner));
        broker.set_session_permission_mode(
            "sess-owner-narrow",
            Some(PermissionMode::RequestApproval),
        );
        broker.set_session_agent("sess-collab", agent);
        broker.set_session_sole_principal("sess-collab", Some(collab));
        broker.set_session_agent("sess-shared", agent);
        broker.set_session_sole_principal("sess-shared", Some(shared));
        broker.set_session_agent("sess-multi", agent);
        broker.set_session_sole_principal("sess-multi", None);

        // Owner policy = FullAccess
        broker.set_principal_policy(agent, owner, Some(PermissionMode::FullAccess), None);

        // 1. Inherited owner session gets FullAccess
        assert_eq!(
            broker
                .profile_for_session("sess-owner-desk")
                .effective_mode(),
            PermissionMode::FullAccess
        );
        // 2. Narrowed owner session stays RequestApproval (downward narrowing)
        assert_eq!(
            broker
                .profile_for_session("sess-owner-narrow")
                .effective_mode(),
            PermissionMode::RequestApproval
        );
        // 3. Collaborator and shared member NEVER inherit Owner's FullAccess
        assert_eq!(
            broker.profile_for_session("sess-collab").effective_mode(),
            PermissionMode::RequestApproval
        );
        assert_eq!(
            broker.profile_for_session("sess-shared").effective_mode(),
            PermissionMode::RequestApproval
        );
        // 4. Multi-principal session without explicit CURRENT_PRINCIPAL_ID stays safe default
        assert_eq!(
            broker.profile_for_session("sess-multi").effective_mode(),
            PermissionMode::RequestApproval
        );
        // With explicit owner CURRENT_PRINCIPAL_ID, resolves Owner policy
        let explicit_owner_mode = crate::tool::CURRENT_PRINCIPAL_ID
            .scope(Some(owner.to_string()), async {
                broker.profile_for_session("sess-multi").effective_mode()
            })
            .await;
        assert_eq!(explicit_owner_mode, PermissionMode::FullAccess);

        // 5. Revoke Owner policy to RequestApproval -> cannot widen via session OR stale request mode!
        broker.set_principal_policy(agent, owner, Some(PermissionMode::RequestApproval), None);
        broker.set_session_permission_mode("sess-owner-desk", Some(PermissionMode::FullAccess));
        assert_eq!(
            broker
                .profile_for_session("sess-owner-desk")
                .effective_mode(),
            PermissionMode::RequestApproval
        );
        let stale_req_mode = CURRENT_REQUEST_PERMISSION_MODE
            .scope(
                (
                    "sess-owner-desk".to_string(),
                    Some(PermissionMode::FullAccess),
                ),
                async {
                    broker
                        .profile_for_session("sess-owner-desk")
                        .effective_mode()
                },
            )
            .await;
        assert_eq!(stale_req_mode, PermissionMode::RequestApproval);
    }
}
