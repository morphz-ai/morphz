//! Request-local write access. Host-selected roots are data on the accepted root
//! event, never inferred from message content, model arguments or UI state.
use super::*;
use crate::event::Event;
use crate::memory::{
    CapabilityLeaseScope, CapabilityLeaseStatus, CapabilityLeaseStore, NewCapabilityLease,
};
use chrono::{DateTime, Utc};
use std::path::Component;

pub(crate) const KEY: &str = "request_write_roots";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
pub struct WriteLeaseReceipt {
    pub id: String,
    pub revision: u64,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct Directory {
    path: PathBuf,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(not(unix))]
    created: std::time::SystemTime,
}

impl Directory {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    #[cfg(unix)]
    pub(crate) fn verify_handle(&self, directory: &std::fs::File) -> Result<(), String> {
        use std::os::unix::fs::MetadataExt;
        let metadata = directory.metadata().map_err(|e| e.to_string())?;
        if metadata.dev() != self.device || metadata.ino() != self.inode {
            return Err("Selected directory changed during open".into());
        }
        Ok(())
    }

    fn open(input: &str, profile: &PermissionProfile) -> Result<Self, PermissionError> {
        let raw = Path::new(input);
        if input.len() > 4096
            || input.trim() != input
            || input.chars().any(char::is_control)
            || !raw.is_absolute()
            || raw
                .components()
                .any(|part| matches!(part, Component::ParentDir))
            || is_filesystem_root(raw)
        {
            return Err(
                "write_roots requires absolute, non-root directory paths without parent traversal"
                    .into(),
            );
        }
        let metadata = std::fs::symlink_metadata(raw)?;
        let resolved = profile.resolve_candidate(input)?;
        if !metadata.is_dir()
            || metadata.is_symlink()
            || resolved.protected
            || is_filesystem_root(&resolved.resolved_anchor)
            || resolved.resolved_anchor.to_str().is_none()
        {
            return Err(
                "write_roots cannot include protected directories, files or symbolic links".into(),
            );
        }
        let path = resolved.resolved_anchor;
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            path,
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
            #[cfg(not(unix))]
            created: metadata.created()?,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct RequestRoots {
    paths: Vec<String>,
    directories: Vec<Directory>,
    policy: String,
    expires_at: DateTime<Utc>,
}

pub(crate) fn lease_id(event: &str) -> String {
    format!("lease_write_{:x}", Sha256::digest(event.as_bytes()))
}

/// Returns true only when both events carry identical request-local filesystem
/// authority (either neither carries `request_write_roots`, or both deserialize
/// validly with the same policy and exact same resolved directory handles).
pub(crate) fn same_request_authority(
    current_payload: &serde_json::Map<String, serde_json::Value>,
    predecessor_roots: Option<&serde_json::Value>,
) -> bool {
    let current = current_payload.get(KEY).filter(|value| !value.is_null());
    let predecessor = predecessor_roots.filter(|value| !value.is_null());
    match (current, predecessor) {
        (None, None) => true,
        (Some(curr_val), Some(prev_val)) => {
            let Ok(curr) = serde_json::from_value::<RequestRoots>(curr_val.clone()) else {
                return false;
            };
            let Ok(prev) = serde_json::from_value::<RequestRoots>(prev_val.clone()) else {
                return false;
            };
            curr.policy == prev.policy
                && curr.directories.len() == prev.directories.len()
                && curr
                    .directories
                    .iter()
                    .all(|dir| prev.directories.contains(dir))
                && prev
                    .directories
                    .iter()
                    .all(|dir| curr.directories.contains(dir))
        }
        _ => false,
    }
}

pub(crate) fn receipt(event: &Event) -> Option<WriteLeaseReceipt> {
    let roots = event.payload.get(KEY)?;
    Some(WriteLeaseReceipt {
        id: lease_id(&event.id),
        revision: 1,
        expires_at: serde_json::from_value(roots.get("expires_at")?.clone()).ok()?,
    })
}

pub(crate) fn prepare(
    paths: Vec<String>,
    profile: &PermissionProfile,
    policy: String,
    ttl_secs: u64,
) -> Result<RequestRoots, PermissionError> {
    if paths.is_empty() || paths.len() > 8 || profile.workspace_boundary || ttl_secs == 0 {
        return Err("write_roots requires 1 to 8 directories and enabled local leases".into());
    }
    let profile = profile.clone().with_enforce_protected_paths(true);
    let mut directories: Vec<Directory> = Vec::new();
    for path in &paths {
        let directory = Directory::open(path, &profile)?;
        if directories.iter().any(|d| d.path == directory.path) {
            return Err("write_roots must be distinct".into());
        }
        directories.push(directory);
    }
    let expires_at = Utc::now()
        .checked_add_signed(
            chrono::TimeDelta::try_seconds(i64::try_from(ttl_secs)?).ok_or("invalid lease ttl")?,
        )
        .ok_or("invalid lease ttl")?;
    Ok(RequestRoots {
        paths,
        directories,
        policy,
        expires_at,
    })
}

// Only the acceptance transaction creates this lease. It is intentionally
// distinct from a reviewer-issued grant: ordinary lease matching must never
// authorize an action without checking the current root and directory identity.
pub(crate) fn new_lease(
    event: &Event,
    agent: &str,
) -> Result<Option<NewCapabilityLease>, PermissionError> {
    let Some(value) = event.payload.get(KEY) else {
        return Ok(None);
    };
    let roots: RequestRoots = serde_json::from_value(value.clone())?;
    let field = |key| {
        event
            .payload
            .get(key)
            .and_then(|v| v.as_str())
            .ok_or("missing write root scope")
    };
    if !crate::event::is_input_event(event)
        || event.payload.contains_key("input_destination")
        || field("target_id")? != crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
    {
        return Err("write_roots requires a new local Thread".into());
    }
    let thread_id = crate::memory::stable_thread_id(&event.id);
    Ok(Some(NewCapabilityLease {
        id: lease_id(&event.id),
        principal_id: field("principal_id")?.into(),
        agent_id: agent.into(),
        session_id: field("session_id")?.into(),
        scope: CapabilityLeaseScope::Thread,
        scope_id: thread_id.clone(),
        thread_id,
        target_id: field("target_id")?.into(),
        capabilities: vec!["filesystem.read".into(), "filesystem.write".into()],
        requested: serde_json::to_value(CapabilityDelta {
            write_roots: roots.directories.iter().map(|d| d.path.clone()).collect(),
            ..Default::default()
        })?,
        policy_digest: format!("request-write:{}", roots.policy),
        issued_by_approval_id: None,
        expires_at: roots.expires_at,
    }))
}

#[derive(Clone)]
pub(crate) struct Scope {
    thread: String,
    principal: String,
    agent: String,
    session: String,
    id: String,
    roots: RequestRoots,
}

pub(crate) fn scope(
    event: Option<&Event>,
    agent: &str,
) -> Result<Option<Arc<Scope>>, PermissionError> {
    let Some(event) = event.filter(|e| e.payload.contains_key(KEY)) else {
        return Ok(None);
    };
    let lease = new_lease(event, agent)?.ok_or("write lease missing")?;
    Ok(Some(Arc::new(Scope {
        thread: lease.thread_id,
        principal: lease.principal_id,
        agent: agent.into(),
        session: lease.session_id,
        id: lease.id,
        roots: serde_json::from_value(event.payload[KEY].clone())?,
    })))
}

tokio::task_local! {
    pub(crate) static REQUEST: Option<Arc<Scope>>;
    pub(crate) static ACTIVE: Vec<PathBuf>;
}

impl Scope {
    pub(crate) fn directory(&self, path: &Path) -> Option<Directory> {
        self.roots
            .directories
            .iter()
            .find(|d| d.path == path)
            .cloned()
    }
}

pub(crate) fn current() -> Option<Arc<Scope>> {
    REQUEST.try_with(Clone::clone).ok().flatten()
}

pub(crate) async fn live(
    store: &dyn CapabilityLeaseStore,
    target: &crate::memory::ExecutionTargetRecord,
    thread: &str,
    agent: &str,
    session: &str,
    principal: Option<&str>,
    profile: &PermissionProfile,
) -> Result<Vec<PathBuf>, PermissionError> {
    let Some(scope) = current() else {
        return Ok(vec![]);
    };
    if target.kind != crate::memory::ExecutionTargetKind::InProcessLocal
        || target.id != crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
        || scope.thread != thread
        || scope.session != session
        || scope.agent != agent
        || principal != Some(&scope.principal)
        || profile.workspace_boundary
    {
        return Ok(vec![]);
    }
    let Some(lease) = store
        .get_owned_capability_lease(&scope.id, &scope.principal)
        .await?
    else {
        return Ok(vec![]);
    };
    if lease.status != CapabilityLeaseStatus::Active
        || lease.expires_at <= Utc::now()
        || lease.scope != CapabilityLeaseScope::Thread
        || lease.scope_id != thread
        || lease.thread_id != thread
        || lease.session_id != session
        || lease.agent_id != agent
        || lease.target_id != target.id
        || target.policy_digest != scope.roots.policy
        || lease.policy_digest != format!("request-write:{}", scope.roots.policy)
    {
        return Ok(vec![]);
    }
    let delta: CapabilityDelta = serde_json::from_value(lease.requested)?;
    let profile = profile.clone().with_enforce_protected_paths(true);
    let mut result = Vec::new();
    for directory in &scope.roots.directories {
        if delta.write_roots.contains(&directory.path) {
            if Directory::open(
                directory.path.to_str().ok_or("invalid write root")?,
                &profile,
            )
            .as_ref()
            .ok()
                != Some(directory)
            {
                return Err(
                    "write_roots directory is no longer valid; select the original directory again"
                        .into(),
                );
            }
            result.push(directory.path.clone());
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_roots_validate_boundaries_and_directory_identity() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let profile = PermissionProfile::from_config(&PermissionConfig {
            workspace_root: base.to_str().unwrap().into(),
            protected_paths: vec!["secrets".into()],
            mode: PermissionMode::FullAccess,
            ..Default::default()
        })
        .unwrap();
        let grant = |path: &Path| {
            prepare(
                vec![path.display().to_string()],
                &profile,
                "test".into(),
                60,
            )
        };
        let selected = base.join("selected");
        std::fs::create_dir(&selected).unwrap();
        std::fs::create_dir(base.join("secrets")).unwrap();
        assert!(grant(&filesystem_root(&base)).is_err());
        assert!(grant(&base.join("secrets")).is_err());
        assert!(grant(&selected.join("..")).is_err());
        assert!(prepare(
            vec![selected.display().to_string(); 9],
            &profile,
            "test".into(),
            60
        )
        .is_err());
        assert!(prepare(
            vec![selected.display().to_string()],
            &profile.clone().confine_to_workspace(),
            "test".into(),
            60
        )
        .is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&selected, base.join("link")).unwrap();
            assert!(grant(&base.join("link")).is_err());
        }
        let original = grant(&selected).unwrap();
        std::fs::rename(&selected, base.join("moved")).unwrap();
        std::fs::create_dir(&selected).unwrap();
        #[cfg(unix)]
        assert_ne!(original.directories, grant(&selected).unwrap().directories);
        assert_ne!(
            original.directories,
            grant(&base.join("moved")).unwrap().directories
        );
    }
}
