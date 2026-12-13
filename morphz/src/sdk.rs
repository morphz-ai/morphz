//! Stable embedded SDK facade for Morphz.
//!
//! The Runtime owns scheduling and persistence. This module owns the public
//! application contract used by CLI and HTTP adapters. Ingress adapters must
//! authenticate credentials before constructing a [`PrincipalAssertion`];
//! message text is never accepted as identity evidence.

pub use crate::context::{
    Custom, CustomCommandReceipt, CustomKey, CustomMutation, PutCustomCommand, ThreadCustomManifest,
};
pub use crate::harness::ExactHarnessRef;
pub use crate::memory::MessageDispatchMode;
pub use crate::trajectory::{
    AgentTrajectoryBundle, CommitRewardRecord, CommitVerifierResult, TrainingEpisode,
    TrainingEpisodeVerificationReport, TrajectoryExportRequest, TrajectoryVerificationReport,
};

// Symbols used directly by `morphz/src/sdk.rs`
use crate::runtime::MorphzRuntime;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

// Symbols preserved in scope for `api_connections` (`use super::*;`) without editing that file.
#[allow(unused_imports)]
use crate::config::ModelProtocol;
#[allow(unused_imports)]
use crate::provider::routing::EffectiveProviderCatalog;
#[allow(unused_imports)]
use serde::{Deserialize, Serialize};
#[allow(unused_imports)]
use sha2::{Digest, Sha256};
#[allow(unused_imports)]
use std::path::Path;

mod api_connections;
mod browser_edge;
mod context_and_objectives;
mod errors;
mod overview_and_threads;
mod secrets_and_providers;
mod sessions_and_approvals;
mod targets_and_edge;
#[cfg(test)]
mod tests;
mod types;

pub use api_connections::{ApiConnectionSettings, ApiConnectionUpdate};
pub(crate) use browser_edge::ProvisionBrowserEdge;
pub use errors::{execution_node_connection_proof_message, SdkError, SdkErrorCode, SdkResult};
pub(crate) use types::conversation_event_topics;
pub use types::*;

/// Version of the supported embedded application contract.
pub const SDK_CONTRACT_VERSION: &str = "1";

#[derive(Clone)]
pub struct MorphzSdk {
    pub(super) runtime: MorphzRuntime,
    pub(super) pending_oauth_setups: Arc<RwLock<HashMap<String, PendingOAuthProviderSetup>>>,
    pending_discovery:
        Arc<std::sync::Mutex<std::collections::VecDeque<secrets_and_providers::SetupCatalog>>>,
    pub(super) provider_settings_lock: Arc<tokio::sync::Mutex<()>>,
}

#[derive(Clone)]
pub(super) struct PendingOAuthProviderSetup {
    pub(super) managed_config_path: PathBuf,
    pub(super) setup: OAuthProviderSetup,
}

impl MorphzSdk {
    /// Internal first-party adapters occasionally need Runtime-only surfaces
    /// which are intentionally not part of SDK v1 yet.
    #[doc(hidden)]
    pub fn runtime(&self) -> &MorphzRuntime {
        &self.runtime
    }
}
