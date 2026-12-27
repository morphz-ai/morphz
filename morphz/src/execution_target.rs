//! Stable execution destinations and backend-neutral target selection.
//!
//! An [`ExecutionTargetRecord`] is a logical security/execution boundary. It
//! is deliberately distinct from a live Node connection and from the Worker
//! process which claims one Execution Job.

pub use crate::memory::{
    EDGE_APPROVAL_WAIT_CLAIMED_BY, EDGE_EXECUTION_AUTHORITY_KEY,
    EDGE_PENDING_APPROVAL_ESCALATION_KEY,
};
use std::error::Error;

mod artifact_staging;
mod dispatcher_and_tools;
mod edge_approval;
mod edge_backends;
mod managed_ssh_auth;
mod managed_ssh_backend;
mod routing_and_policy;
#[cfg(test)]
mod tests;

pub(crate) use artifact_staging::{
    materialize_edge_directory_archive, stage_edge_directory_archive,
};
pub(crate) use dispatcher_and_tools::ensure_target_authorized_for_principal;
pub use dispatcher_and_tools::{
    local_default_registration, reject_unmanaged_ssh_invocation, runtime_managed_ssh_registration,
    ExecutionTargetDispatcher, InspectTargetTool, ListTargetsTool, ResolveTargetTool,
    RuntimeManagedSshProvisioner,
};
pub use edge_approval::{
    EdgeApprovalCoordinator, EdgeApprovalEscalation, EdgeEscalationResolution,
    EdgeExecutionAuthority,
};
pub use edge_backends::{
    EdgeNodeBackend, EdgeProxyArtifactTransferBackend, EdgeRelayArtifactTransferBackend,
    RuntimeEdgeArtifactTransferBackend,
};
pub use managed_ssh_auth::{
    run_windows_ssh_askpass_if_requested, ManagedSshAuthMode, ManagedSshEndpoint,
};
pub use managed_ssh_backend::ManagedSshBackend;
pub(crate) use routing_and_policy::is_prepared_managed_ssh_exec_command;
pub use routing_and_policy::{
    artifact_transfer_routes_from_job, attach_artifact_transfer_routes,
    attach_edge_artifact_data_channel, attach_route_snapshot,
    edge_artifact_data_channel_from_route, edge_artifact_transfer_route_from_job,
    edge_command_route_from_job, edge_execution_scope_from_route,
    edge_node_preflight_approval_requirement, prepare_managed_ssh_exec_arguments,
    remote_artifact_transfer_approval_requirement, remote_target_approval_requirement,
    route_snapshot_from_job, split_target_argument, ArtifactTransferExecutionBackend,
    ArtifactTransferRouteSnapshot, EdgeArtifactDataChannel, EdgeArtifactDataDirection,
    EdgeArtifactPayloadKind, EdgeExecutionScope, ExecutionRouteSnapshot, ExecutionTargetBackend,
    InProcessLocalBackend, TargetExecutionContext, TargetInvocation,
    EDGE_ARTIFACT_DATA_CHANNEL_KEY,
};

pub type TargetExecutionError = Box<dyn Error + Send + Sync>;

/// Machine-readable boundary used when a deployment intentionally has no
/// local executor. Public API adapters can turn this into Morphz Edge
/// onboarding instead of presenting a generic tool failure.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ExecutionTargetRequired {
    pub selected_target_id: Option<String>,
    pub selected_target_name: Option<String>,
    pub selected_target_status: Option<String>,
}

impl ExecutionTargetRequired {
    pub fn no_default() -> Self {
        Self::default()
    }

    pub fn selected_unavailable(
        target_id: impl Into<String>,
        target_name: Option<String>,
        status: impl Into<String>,
    ) -> Self {
        Self {
            selected_target_id: Some(target_id.into()),
            selected_target_name: target_name,
            selected_target_status: Some(status.into()),
        }
    }
}

impl std::fmt::Display for ExecutionTargetRequired {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if let Some(target_id) = self.selected_target_id.as_deref() {
            let status = self
                .selected_target_status
                .as_deref()
                .unwrap_or("unavailable");
            if let Some(name) = self
                .selected_target_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty() && *name != target_id)
            {
                write!(
                    formatter,
                    "Selected Execution Target '{name}' ({target_id}) is currently {status} and cannot run physical tools; bring it online or select an online Execution Target before retrying"
                )
            } else {
                write!(
                    formatter,
                    "Selected Execution Target '{target_id}' is currently {status} and cannot run physical tools; bring it online or select an online Execution Target before retrying"
                )
            }
        } else {
            formatter.write_str(
                "No usable default Execution Target is connected; connect morphz-edge and select that device before running physical tools",
            )
        }
    }
}

impl Error for ExecutionTargetRequired {}

/// Single-machine compatibility target. Local callers may omit `target`; the
/// Runtime resolves that omission to this explicit authority before it creates
/// an Execution Job.
pub const DEFAULT_EXECUTION_TARGET_ID: &str = "target-default";
pub const EXECUTION_ROUTE_REQUEST_KEY: &str = "_morphz_execution_route";
pub const ARTIFACT_TRANSFER_ROUTES_REQUEST_KEY: &str =
    crate::artifact::ARTIFACT_TRANSFER_ROUTES_REQUEST_KEY;
pub const EDGE_EXECUTION_SCOPE_KEY: &str = "execution_scope";
/// Runtime-only disclosure hint in the authenticated command route.
pub(crate) const EDGE_READ_BUDGET_KEY: &str = "read_result_chars";
