use super::errors::{
    classify_node_pairing_store_error, decode_hex, execution_node_connection_proof_message,
    hash_secret, random_secret, terminal_sdk_error, validate_product_page, SdkError, SdkErrorCode,
    SdkResult,
};
use super::types::{
    AppendEdgeOutputCommand, ArtifactTransferOutput, AuthorizeExecutionTargetCommand,
    CancelEdgeBackgroundExecutionCommand, ClaimEdgeCommand, ConnectExecutionNodeCommand,
    CreateNodePairingCodeCommand, EdgeBackgroundExecutionLease, EscalateEdgeCommandApproval,
    ExecutionJobQuery, ExecutionNodeConnection, ExecutionNodeHeartbeatCommand,
    ExecutionNodeIdentityChallenge, FinishEdgeBackgroundExecutionCommand, FinishEdgeCommand,
    HeartbeatEdgeBackgroundExecutionCommand, HeartbeatEdgeCommand,
    MaterializeEdgeCommandSecretsCommand, MaterializedEdgeCommandSecrets, NodePairingCode,
    PairExecutionNodeCommand, PairedExecutionNode, ReserveEdgeBackgroundExecutionCommand,
    RotateExecutionNodeKeyCommand, SubmitArtifactTransferCommand,
};
use super::MorphzSdk;
use crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME;
use crate::event::Event;
use crate::execution::JobReceipt;
use crate::execution_target::{
    edge_artifact_data_channel_from_route, EdgeArtifactDataChannel, EdgeArtifactDataDirection,
};
use crate::memory::{
    ArtifactTransferExecutionRecord, CapabilityLeaseMutation, CapabilityLeaseRecord,
    CapabilityLeaseRestriction, EdgeCommandMutation, EdgeCommandOutputChunk, EdgeCommandRecord,
    EdgeCommandStatus, ExecutionJobFilter, ExecutionJobRecord, ExecutionNodeMutation,
    ExecutionNodeRecord, ExecutionNodeStatus, ExecutionTargetAuthorizationFilter,
    ExecutionTargetAuthorizationMutation, ExecutionTargetAuthorizationRecord,
    ExecutionTargetFilter, ExecutionTargetKind, ExecutionTargetMutation, ExecutionTargetRecord,
    ExecutionTargetRegistration, ExecutionTargetStatus, NewExecutionNodeChallenge,
    NewExecutionTargetAuthorization, NewNodePairingCode, PairExecutionNode, QueryFilter,
};
use sha2::{Digest, Sha256};

fn browser_viewer_route(
    target: &ExecutionTargetRecord,
    principal: &str,
    session: &str,
    window: &str,
    command: &crate::computer_use::Control,
) -> bool {
    crate::browser_edge::is_browser_edge(&target.id)
        && crate::browser_edge::accepts_session(target, session)
        && target.owner_principal_id.as_deref() == Some(principal)
        && target.metadata["node_class"] == "browser"
        && target
            .last_seen_at
            .is_some_and(|at| at >= crate::browser_edge::freshness_cutoff())
        && crate::computer_use::relay::tab_control(window, command)
}

fn browser_viewer_reply(window: &str, result: &serde_json::Value) -> bool {
    // A browser cannot advertise a secondary desktop channel or redirect
    // the displayed image to a different tab.
    result.is_object()
        && !["rtc_available", "answer", "peer", "ticket"]
            .iter()
            .any(|&key| result.get(key).is_some())
        && ((result.get("jpeg").is_none()
            && result.get("source").is_none()
            && result["unchanged"] != true)
            || result["source"]["window"].as_str() == Some(window))
}

impl MorphzSdk {
    pub(crate) fn can_rename_target(
        target: &ExecutionTargetRecord,
        principal: &str,
        session: &str,
        allow_unowned: bool,
    ) -> bool {
        crate::browser_edge::accepts_session(target, session)
            && (target.owner_principal_id.as_deref() == Some(principal)
                || (allow_unowned
                    && target.owner_principal_id.is_none()
                    && !crate::browser_edge::is_browser_edge(&target.id)))
    }

    pub(crate) async fn rename_session_target(
        &self,
        principal: &str,
        session: &str,
        target_id: &str,
        expected: Option<&str>,
        name: &str,
        allow_unowned: bool,
    ) -> SdkResult<String> {
        let name = name.trim();
        if name.chars().count() > 32 || name.chars().any(char::is_control) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Execution node name must be a single line of at most 32 characters",
            ));
        }
        self.authorize_session(principal, session).await?;
        let target = self.inspect_execution_target(principal, target_id).await?;
        if !Self::can_rename_target(&target, principal, session, allow_unowned) {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "This execution node cannot be renamed in the current Session",
            ));
        }
        let browser_session = crate::browser_edge::is_browser_edge(target_id).then_some(session);
        let updated = self
            .runtime
            .set_target_display_name(
                target_id,
                target.owner_principal_id.as_deref(),
                browser_session,
                expected,
                name,
            )
            .await
            .map_err(SdkError::internal)?;
        if !updated {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "Execution node name has changed. Reopen the picker and try again",
            ));
        }
        Ok(name.to_owned())
    }

    pub async fn list_execution_targets(
        &self,
        principal_id: &str,
    ) -> SdkResult<Vec<ExecutionTargetRecord>> {
        self.runtime
            .list_execution_targets(ExecutionTargetFilter {
                visible_to_principal_id: Some(principal_id.to_string()),
                exclude_browser_edge: true,
                limit: Some(200),
                ..Default::default()
            })
            .await
            .map_err(SdkError::internal)
    }

    pub async fn inspect_execution_target(
        &self,
        principal_id: &str,
        target_id: &str,
    ) -> SdkResult<ExecutionTargetRecord> {
        let target = self
            .runtime
            .get_execution_target(target_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Execution Target '{target_id}' does not exist"),
                )
            })?;
        if target.owner_principal_id.is_some()
            && target.owner_principal_id.as_deref() != Some(principal_id)
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                format!("the current Principal cannot access Execution Target '{target_id}'"),
            ));
        }
        Ok(target)
    }

    /// Registers a Target in the caller's authority domain. Public ingress
    /// adapters cannot create global Targets by omitting the owner.
    pub async fn register_execution_target(
        &self,
        principal_id: &str,
        mut registration: ExecutionTargetRegistration,
    ) -> SdkResult<ExecutionTargetRecord> {
        if crate::browser_edge::is_browser_edge(&registration.id)
            || registration
                .provider_node_id
                .as_deref()
                .is_some_and(crate::browser_edge::is_browser_edge)
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Browser Edge registrations are Session-scoped",
            ));
        }
        registration.owner_principal_id = Some(principal_id.to_string());
        self.runtime
            .register_execution_target(registration)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    pub async fn set_execution_target_status(
        &self,
        principal_id: &str,
        target_id: &str,
        expected_revision: u64,
        status: ExecutionTargetStatus,
    ) -> SdkResult<ExecutionTargetRecord> {
        let current = self
            .inspect_execution_target(principal_id, target_id)
            .await?;
        if current.owner_principal_id.is_none() {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "a Runtime-global Target cannot be modified through the Principal-scoped SDK",
            ));
        }
        match self
            .runtime
            .set_execution_target_status(target_id, expected_revision, status)
            .await
            .map_err(SdkError::internal)?
        {
            ExecutionTargetMutation::Updated(target) => Ok(target),
            ExecutionTargetMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Target '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            ExecutionTargetMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Execution Target '{target_id}' does not exist"),
            )),
        }
    }

    pub async fn authorize_execution_target(
        &self,
        principal_id: &str,
        command: AuthorizeExecutionTargetCommand,
    ) -> SdkResult<ExecutionTargetAuthorizationRecord> {
        let target = self
            .inspect_execution_target(principal_id, &command.target_id)
            .await?;
        if target.owner_principal_id.as_deref() != Some(principal_id) {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "a Runtime-global Target cannot enter Principal-scoped authorization mode",
            ));
        }
        if command.scope_id.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Execution Target authorization scope_id cannot be empty",
            ));
        }
        let identity = format!(
            "{}\u{0}{}\u{0}{}\u{0}{}",
            principal_id,
            command.target_id,
            command.scope.as_str(),
            command.scope_id
        );
        let digest = format!("{:x}", Sha256::digest(identity.as_bytes()));
        let authorization = NewExecutionTargetAuthorization {
            id: format!("target_auth_{}", &digest[..24]),
            target_id: command.target_id,
            owner_principal_id: principal_id.to_string(),
            scope: command.scope,
            scope_id: command.scope_id,
        };
        match self
            .runtime
            .authorize_execution_target(authorization)
            .await
            .map_err(SdkError::internal)?
        {
            ExecutionTargetAuthorizationMutation::Created(record)
            | ExecutionTargetAuthorizationMutation::Existing(record)
            | ExecutionTargetAuthorizationMutation::Updated(record) => Ok(record),
            ExecutionTargetAuthorizationMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Target authorization '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            ExecutionTargetAuthorizationMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Execution Target authorization does not exist",
            )),
        }
    }

    pub async fn list_execution_target_authorizations(
        &self,
        principal_id: &str,
        target_id: Option<String>,
        active_only: bool,
    ) -> SdkResult<Vec<ExecutionTargetAuthorizationRecord>> {
        self.runtime
            .list_execution_target_authorizations(ExecutionTargetAuthorizationFilter {
                target_id,
                owner_principal_id: Some(principal_id.to_string()),
                active_only,
                limit: Some(1_000),
                ..Default::default()
            })
            .await
            .map_err(SdkError::internal)
    }

    pub async fn revoke_execution_target_authorization(
        &self,
        principal_id: &str,
        authorization_id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> SdkResult<ExecutionTargetAuthorizationRecord> {
        let current = self
            .runtime
            .get_execution_target_authorization(authorization_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Execution Target authorization '{authorization_id}' does not exist"),
                )
            })?;
        if current.owner_principal_id != principal_id {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "the current Principal cannot revoke this Execution Target authorization",
            ));
        }
        match self
            .runtime
            .revoke_execution_target_authorization(authorization_id, expected_revision, reason)
            .await
            .map_err(SdkError::internal)?
        {
            ExecutionTargetAuthorizationMutation::Updated(record)
            | ExecutionTargetAuthorizationMutation::Existing(record) => Ok(record),
            ExecutionTargetAuthorizationMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Target authorization '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            ExecutionTargetAuthorizationMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Execution Target authorization '{authorization_id}' does not exist"),
            )),
            ExecutionTargetAuthorizationMutation::Created(_) => Err(SdkError::new(
                SdkErrorCode::Internal,
                "revoking an Execution Target authorization returned an invalid created state",
            )),
        }
    }

    pub async fn list_capability_leases(
        &self,
        principal_id: &str,
        thread_id: Option<String>,
        target_id: Option<String>,
        active_only: bool,
        cursor: Option<String>,
        limit: usize,
    ) -> SdkResult<crate::memory::RuntimeInventoryPage> {
        let query = crate::memory::RuntimeInventoryQuery {
            kind: crate::memory::RuntimeInventoryKind::Leases,
            principal_id: principal_id.into(),
            context_id: None,
            thread_id,
            target_id,
            scope: None,
            scope_id: None,
            active_only,
            cursor,
            limit,
        };
        if !(1..=200).contains(&limit) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "invalid Lease page limit",
            ));
        }
        query
            .validate()
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .read_operator_inventory_page(query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn revoke_capability_lease(
        &self,
        principal_id: &str,
        lease_id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> SdkResult<CapabilityLeaseRecord> {
        let current = self
            .runtime
            .get_owned_capability_lease(lease_id, principal_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Capability Lease '{lease_id}' does not exist"),
                )
            })?;
        let reason = reason.trim();
        if current.status == crate::memory::CapabilityLeaseStatus::Revoked
            && current.revoke_reason.as_deref() == Some(reason)
        {
            return Ok(current);
        }
        if current.revision != expected_revision {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Capability Lease '{lease_id}' revision conflict; current revision is {}",
                    current.revision
                ),
            ));
        }
        match self
            .runtime
            .revoke_capability_lease(lease_id, expected_revision, reason)
            .await
            .map_err(SdkError::internal)?
        {
            CapabilityLeaseMutation::Updated(lease) | CapabilityLeaseMutation::Existing(lease) => {
                Ok(lease)
            }
            CapabilityLeaseMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Capability Lease '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            CapabilityLeaseMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Capability Lease '{lease_id}' does not exist"),
            )),
            CapabilityLeaseMutation::Created(_) => Err(SdkError::new(
                SdkErrorCode::Internal,
                "revoking a Capability Lease returned an invalid created state",
            )),
        }
    }

    pub async fn restrict_capability_lease(
        &self,
        principal_id: &str,
        lease_id: &str,
        expected_revision: u64,
        restriction: CapabilityLeaseRestriction,
    ) -> SdkResult<CapabilityLeaseRecord> {
        let current = self
            .runtime
            .get_owned_capability_lease(lease_id, principal_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Capability Lease '{lease_id}' does not exist"),
                )
            })?;
        if current.revision != expected_revision {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Capability Lease '{lease_id}' revision conflict; current revision is {}",
                    current.revision
                ),
            ));
        }
        let current_delta =
            serde_json::from_value::<crate::approval::CapabilityDelta>(current.requested.clone())
                .map_err(SdkError::internal)?;
        let restricted_delta = serde_json::from_value::<crate::approval::CapabilityDelta>(
            restriction.requested.clone(),
        )
        .map_err(|error| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!("Invalid Capability Lease permission boundary: {error}"),
            )
        })?;
        if restricted_delta.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "An empty authorization rule must be revoked instead of adjusted",
            ));
        }
        let target = self
            .runtime
            .get_execution_target(&current.target_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    "Authorization rule Target does not exist",
                )
            })?;
        if !restricted_delta.is_subset_of_for_target(&current_delta, &target) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "An authorization rule adjustment cannot expand its permission boundary",
            ));
        }
        let now = chrono::Utc::now();
        if restriction.expires_at <= now || restriction.expires_at > current.expires_at {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "An authorization rule adjustment may only shorten a still-future expiry",
            ));
        }
        match self
            .runtime
            .restrict_capability_lease(lease_id, expected_revision, restriction)
            .await
            .map_err(SdkError::internal)?
        {
            CapabilityLeaseMutation::Updated(lease) | CapabilityLeaseMutation::Existing(lease) => {
                Ok(lease)
            }
            CapabilityLeaseMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Capability Lease '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            CapabilityLeaseMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Capability Lease '{lease_id}' does not exist"),
            )),
            CapabilityLeaseMutation::Created(_) => Err(SdkError::new(
                SdkErrorCode::Internal,
                "restricting a Capability Lease returned an invalid created state",
            )),
        }
    }

    pub async fn create_node_pairing_code(
        &self,
        principal_id: &str,
        command: CreateNodePairingCodeCommand,
    ) -> SdkResult<NodePairingCode> {
        if principal_id.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Principal ID cannot be empty",
            ));
        }
        let ttl = command.expires_in_seconds.clamp(1, 900);
        let code = random_secret("pair", 20)?;
        let expires_at =
            chrono::Utc::now() + chrono::Duration::seconds(i64::try_from(ttl).unwrap_or(900));
        self.runtime
            .create_node_pairing_code(NewNodePairingCode {
                code_hash: hash_secret(&code),
                owner_principal_id: principal_id.to_string(),
                expires_at,
            })
            .await
            .map_err(SdkError::internal)?;
        Ok(NodePairingCode { code, expires_at })
    }

    pub async fn pair_execution_node(
        &self,
        command: PairExecutionNodeCommand,
    ) -> SdkResult<PairedExecutionNode> {
        if command.code.trim().is_empty()
            || command.name.trim().is_empty()
            || command.device_key_fingerprint.trim().is_empty()
            || command.device_public_key.trim().is_empty()
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "pairing code, Node name, device key fingerprint, and public key cannot be empty",
            ));
        }
        if command.protocol_version == 0 {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge protocol_version must be greater than 0",
            ));
        }
        if !command.metadata.is_object() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge metadata must be a JSON object",
            ));
        }
        let node_id = match command.node_id {
            Some(node_id) if !node_id.trim().is_empty() => node_id,
            _ => random_secret("node", 12)?,
        };
        if crate::browser_edge::is_browser_edge(&node_id) {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Browser Edge requires Session admission",
            ));
        }
        let public_key = decode_hex(&command.device_public_key).map_err(|error| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!("invalid Edge device_public_key: {error}"),
            )
        })?;
        let expected_fingerprint = format!("sha256:{:x}", Sha256::digest(&public_key));
        if command.device_key_fingerprint != expected_fingerprint {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge device public key does not match its fingerprint",
            ));
        }
        let node = self
            .runtime
            .pair_execution_node(PairExecutionNode {
                code_hash: hash_secret(&command.code),
                node_id,
                name: command.name,
                device_key_fingerprint: command.device_key_fingerprint,
                device_public_key: command.device_public_key,
                protocol_version: command.protocol_version,
                platform: command.platform,
                capabilities: command.capabilities,
                metadata: command.metadata,
            })
            .await
            .map_err(classify_node_pairing_store_error)?;
        Ok(PairedExecutionNode { node })
    }

    pub async fn create_execution_node_identity_challenge(
        &self,
        node_id: &str,
    ) -> SdkResult<ExecutionNodeIdentityChallenge> {
        if node_id.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Execution Node ID cannot be empty",
            ));
        }
        let challenge_id = random_secret("challenge", 16)?;
        let nonce = random_secret("nonce", 32)?;
        let expires_at = chrono::Utc::now() + chrono::Duration::seconds(60);
        self.runtime
            .create_execution_node_challenge(NewExecutionNodeChallenge {
                id: challenge_id.clone(),
                node_id: node_id.to_string(),
                nonce_hash: hash_secret(&nonce),
                expires_at,
            })
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::NotFound, error.to_string()))?;
        Ok(ExecutionNodeIdentityChallenge {
            challenge_id,
            nonce,
            expires_at,
        })
    }

    pub async fn connect_execution_node(
        &self,
        node_id: &str,
        command: ConnectExecutionNodeCommand,
    ) -> SdkResult<ExecutionNodeConnection> {
        if node_id.trim().is_empty()
            || command.challenge_id.trim().is_empty()
            || command.nonce.trim().is_empty()
            || command.signature.trim().is_empty()
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Execution Node connection proof is incomplete",
            ));
        }
        let node = self
            .runtime
            .consume_execution_node_challenge(
                node_id,
                &command.challenge_id,
                &hash_secret(&command.nonce),
            )
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::Unauthorized,
                    "Execution Node challenge is invalid, expired, or already used",
                )
            })?;
        let public_key = decode_hex(&node.device_public_key).map_err(|error| {
            SdkError::new(
                SdkErrorCode::Internal,
                format!("Execution Node public key storage is corrupted: {error}"),
            )
        })?;
        let signature = decode_hex(&command.signature).map_err(|error| {
            SdkError::new(
                SdkErrorCode::Unauthorized,
                format!("invalid Execution Node signature: {error}"),
            )
        })?;
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key)
            .verify(
                &execution_node_connection_proof_message(
                    node_id,
                    &command.challenge_id,
                    &command.nonce,
                ),
                &signature,
            )
            .map_err(|_| {
                SdkError::new(
                    SdkErrorCode::Unauthorized,
                    "Execution Node device signature verification failed",
                )
            })?;
        let token = random_secret("edge_connection", 32)?;
        let expires_at = chrono::Utc::now() + chrono::Duration::minutes(15);
        self.runtime
            .issue_execution_node_connection_token(node_id, &hash_secret(&token), expires_at)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::Unauthorized,
                    "Execution Node is revoked or does not exist",
                )
            })?;
        Ok(ExecutionNodeConnection { token, expires_at })
    }

    pub async fn heartbeat_execution_node(
        &self,
        node_id: &str,
        device_token: &str,
        command: ExecutionNodeHeartbeatCommand,
    ) -> SdkResult<ExecutionNodeRecord> {
        let node = self.authenticate_node(node_id, device_token).await?;
        if crate::browser_edge::is_browser_edge(node_id) {
            if !command.targets.is_empty() {
                return Err(SdkError::new(
                    SdkErrorCode::Forbidden,
                    "Browser Edge cannot declare additional Targets",
                ));
            }
            let program_available = command
                .capabilities
                .iter()
                .any(|name| name == crate::browser_edge::PROGRAM_TOOL);
            let web = command
                .capabilities
                .iter()
                .any(|name| name == crate::host_tools::BROWSER_USE);
            return self
                .heartbeat_browser_edge(node, program_available, web, &command.metadata)
                .await;
        }
        if command
            .targets
            .iter()
            .any(|target| crate::browser_edge::is_browser_edge(&target.id))
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Browser Edge Target IDs are reserved",
            ));
        }
        if command.targets.len() > self.runtime.config().edge_execution.max_targets_per_node {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!(
                    "a single Node can publish at most {} Targets at once",
                    self.runtime.config().edge_execution.max_targets_per_node
                ),
            ));
        }
        let updated = self
            .runtime
            .heartbeat_execution_node(
                node_id,
                command.platform,
                command.capabilities,
                command.metadata,
            )
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(SdkErrorCode::NotFound, "Execution Node does not exist")
            })?;
        for mut target in command.targets {
            if !matches!(
                target.kind,
                ExecutionTargetKind::EdgeNode | ExecutionTargetKind::ManagedSsh
            ) {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "an Edge Node can publish only edge_node or managed_ssh Targets",
                ));
            }
            target.owner_principal_id = Some(node.owner_principal_id.clone());
            target.provider_node_id = Some(node.id.clone());
            target.last_seen_at = Some(chrono::Utc::now());
            self.runtime
                .register_execution_target(target)
                .await
                .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))?;
        }
        Ok(updated)
    }

    pub async fn list_execution_nodes(
        &self,
        principal_id: &str,
    ) -> SdkResult<Vec<ExecutionNodeRecord>> {
        self.runtime
            .list_execution_nodes(principal_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn revoke_execution_node(
        &self,
        principal_id: &str,
        node_id: &str,
        expected_revision: u64,
    ) -> SdkResult<ExecutionNodeRecord> {
        let current = self
            .runtime
            .get_owned_execution_node(node_id, principal_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(SdkErrorCode::NotFound, "Execution Node does not exist")
            })?;
        if current.revision != expected_revision {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Node revision conflict: current revision is {}",
                    current.revision
                ),
            ));
        }
        let updated = self
            .runtime
            .revoke_execution_node(node_id, principal_id, expected_revision)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(SdkErrorCode::NotFound, "Execution Node does not exist")
            })?;
        if updated.status != ExecutionNodeStatus::Revoked {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Node revocation was not committed; current revision is {}",
                    updated.revision
                ),
            ));
        }
        Ok(updated)
    }

    pub async fn rotate_execution_node_key(
        &self,
        node_id: &str,
        device_token: &str,
        command: RotateExecutionNodeKeyCommand,
    ) -> SdkResult<ExecutionNodeRecord> {
        let current = self.authenticate_node(node_id, device_token).await?;
        if current.revision != command.expected_revision {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Node revision conflict: current revision is {}",
                    current.revision
                ),
            ));
        }
        let public_key = decode_hex(&command.device_public_key).map_err(|error| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!("invalid Edge device_public_key: {error}"),
            )
        })?;
        let expected_fingerprint = format!("sha256:{:x}", Sha256::digest(&public_key));
        if command.device_key_fingerprint != expected_fingerprint {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "new Edge device public key does not match its fingerprint",
            ));
        }
        match self
            .runtime
            .rotate_execution_node_key(
                node_id,
                command.expected_revision,
                &command.device_key_fingerprint,
                &command.device_public_key,
            )
            .await
            .map_err(SdkError::internal)?
        {
            ExecutionNodeMutation::Updated(node) => Ok(node),
            ExecutionNodeMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Node revision conflict: current revision is {}",
                    current.revision
                ),
            )),
            ExecutionNodeMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Execution Node does not exist",
            )),
        }
    }

    pub async fn claim_edge_command(
        &self,
        node_id: &str,
        device_token: &str,
        command: ClaimEdgeCommand,
    ) -> SdkResult<Option<EdgeCommandRecord>> {
        self.authenticate_node(node_id, device_token).await?;
        if command.worker_id.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "worker_id cannot be empty",
            ));
        }
        let lease_seconds = command.lease_seconds.clamp(5, 300);
        let claim_token = random_secret("claim", 24)?;
        self.runtime
            .claim_edge_command(
                node_id,
                &command.worker_id,
                &claim_token,
                chrono::Utc::now()
                    + chrono::Duration::seconds(i64::try_from(lease_seconds).unwrap_or(30)),
                self.runtime.config().edge_execution.max_in_flight_per_node,
            )
            .await
            .map_err(SdkError::internal)
    }

    pub async fn heartbeat_edge_command(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: HeartbeatEdgeCommand,
    ) -> SdkResult<EdgeCommandRecord> {
        self.authorize_node_command(node_id, device_token, job_id)
            .await?;
        let lease_seconds = command.lease_seconds.clamp(5, 300);
        match self
            .runtime
            .heartbeat_edge_command(
                job_id,
                command.expected_revision,
                &command.claim_token,
                chrono::Utc::now()
                    + chrono::Duration::seconds(i64::try_from(lease_seconds).unwrap_or(30)),
                command.side_effect_started,
                command.progress,
            )
            .await
            .map_err(SdkError::internal)?
        {
            EdgeCommandMutation::Updated(command) => Ok(command),
            EdgeCommandMutation::Conflict { current }
                if current.status == EdgeCommandStatus::CancelRequested
                    && current.claim_token.as_deref() == Some(command.claim_token.as_str()) =>
            {
                // Cancellation advances the durable revision. Returning that
                // authoritative record lets the still-owning Worker stop the
                // local process and submit Cancelled exactly once instead of
                // treating the expected revision change as a lost connection.
                Ok(current)
            }
            EdgeCommandMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Edge Command revision or claim conflict; current revision is {}",
                    current.revision
                ),
            )),
            EdgeCommandMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Edge Command does not exist",
            )),
        }
    }

    pub async fn escalate_edge_command_approval(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: EscalateEdgeCommandApproval,
    ) -> SdkResult<EdgeCommandRecord> {
        self.authorize_node_command(node_id, device_token, job_id)
            .await?;
        match self
            .runtime
            .escalate_edge_command_approval(
                job_id,
                command.expected_revision,
                &command.claim_token,
                command.escalation,
            )
            .await
            .map_err(SdkError::internal)?
        {
            EdgeCommandMutation::Updated(command) => Ok(command),
            EdgeCommandMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Edge Command revision or claim conflict; current revision is {}",
                    current.revision
                ),
            )),
            EdgeCommandMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Edge Command does not exist",
            )),
        }
    }

    pub async fn materialize_edge_command_secrets(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: MaterializeEdgeCommandSecretsCommand,
    ) -> SdkResult<MaterializedEdgeCommandSecrets> {
        if command.claim_token.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::Unauthorized,
                "Edge secret materialization is missing a claim token",
            ));
        }
        let record = self
            .authorize_node_command(node_id, device_token, job_id)
            .await?;
        if record.tool_name != "exec" {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge secret materialization is supported only for exec commands",
            ));
        }
        if record.status != EdgeCommandStatus::Claimed
            || record.claimed_by.as_deref()
                == Some(crate::execution_target::EDGE_APPROVAL_WAIT_CLAIMED_BY)
            || record.claim_token.as_deref() != Some(command.claim_token.as_str())
            || record
                .lease_expires_at
                .is_none_or(|expires_at| expires_at <= chrono::Utc::now())
        {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "the Edge Command's claim lease is no longer valid for secret materialization",
            ));
        }
        let route: crate::execution_target::ExecutionRouteSnapshot =
            serde_json::from_value(record.route.clone()).map_err(|error| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Edge Command has an invalid frozen Route: {error}"),
                )
            })?;
        if route.backend_kind != ExecutionTargetKind::EdgeNode
            || route.provider_node_id.as_deref() != Some(node_id)
            || route.target_id != record.target_id
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Edge Command Route is not authorized for Edge secret materialization",
            ));
        }
        let frozen_names =
            crate::tool::exec_requested_secret_env(&record.arguments).map_err(|error| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Edge Command arguments carry invalid secret_env: {error}"),
                )
            })?;
        if frozen_names.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge Command did not freeze any secret_env aliases",
            ));
        }
        let requested_names =
            crate::tool::validate_secret_env_names(&command.secret_env).map_err(|error| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Invalid secret_env request: {error}"),
                )
            })?;
        if requested_names.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "secret_env request must contain at least one alias",
            ));
        }
        for name in &requested_names {
            if !frozen_names.iter().any(|frozen| frozen == name) {
                return Err(SdkError::new(
                    SdkErrorCode::Forbidden,
                    format!("secret_env '{name}' was not part of the frozen Edge Command request"),
                ));
            }
        }
        let job = self
            .runtime
            .get_execution_job(job_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "ExecutionJob does not exist"))?;
        if job.status.is_terminal() || job.cancel_requested_at.is_some() {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "ExecutionJob is no longer active for secret materialization",
            ));
        }
        let authority: Option<crate::execution_target::EdgeExecutionAuthority> = record
            .route
            .get(crate::execution_target::EDGE_EXECUTION_AUTHORITY_KEY)
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Edge Command carries invalid control-plane authority: {error}"),
                )
            })?;
        let authorized = authority.as_ref().is_some_and(|auth| {
            auth.full_access
                || auth.approval_grant.as_ref().is_some_and(|grant| {
                    requested_names
                        .iter()
                        .all(|name| grant.requested.secret_env.contains(name))
                })
        });
        if !authorized {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Runtime control plane has not authorized secret_env materialization for this Edge command",
            ));
        }
        let secret_env = self
            .runtime
            .materialize_edge_command_secrets_for_job(&job, &requested_names)
            .await
            .map_err(|error| match error {
                crate::runtime::EdgeSecretMaterializationError::NotFound(msg) => {
                    SdkError::new(SdkErrorCode::NotFound, msg)
                }
                crate::runtime::EdgeSecretMaterializationError::Forbidden(msg) => {
                    SdkError::new(SdkErrorCode::Forbidden, msg)
                }
                crate::runtime::EdgeSecretMaterializationError::Internal(err) => {
                    SdkError::internal(err)
                }
            })?;
        Ok(MaterializedEdgeCommandSecrets { secret_env })
    }

    pub async fn append_edge_command_output(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: AppendEdgeOutputCommand,
    ) -> SdkResult<EdgeCommandOutputChunk> {
        self.authorize_node_command(node_id, device_token, job_id)
            .await?;
        if command.text.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge output chunk cannot be empty",
            ));
        }
        if command.text.len() > 64 * 1024 {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge output chunk cannot exceed 64 KiB",
            ));
        }
        self.runtime
            .append_edge_command_output(job_id, &command.claim_token, command.stream, &command.text)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    pub async fn list_edge_command_output(
        &self,
        job_id: &str,
        after_sequence: u64,
        limit: usize,
    ) -> SdkResult<Vec<EdgeCommandOutputChunk>> {
        self.runtime
            .list_edge_command_output(job_id, after_sequence, limit)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn finish_edge_command(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: FinishEdgeCommand,
    ) -> SdkResult<EdgeCommandRecord> {
        self.authorize_node_command(node_id, device_token, job_id)
            .await?;
        if !matches!(
            command.status,
            EdgeCommandStatus::Succeeded | EdgeCommandStatus::Failed | EdgeCommandStatus::Cancelled
        ) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "an Edge Node can submit only succeeded, failed, or cancelled terminal states",
            ));
        }
        match self
            .runtime
            .finish_edge_command(
                job_id,
                command.expected_revision,
                &command.claim_token,
                command.status,
                command.output,
                command.error,
            )
            .await
            .map_err(SdkError::internal)?
        {
            EdgeCommandMutation::Updated(command) => Ok(command),
            EdgeCommandMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Edge Command revision or claim conflict; current revision is {}",
                    current.revision
                ),
            )),
            EdgeCommandMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Edge Command does not exist",
            )),
        }
    }

    pub async fn reserve_edge_background_execution(
        &self,
        node_id: &str,
        device_token: &str,
        parent_job_id: &str,
        command: ReserveEdgeBackgroundExecutionCommand,
    ) -> SdkResult<EdgeBackgroundExecutionLease> {
        let parent = self
            .authorize_node_command(node_id, device_token, parent_job_id)
            .await?;
        if parent.status != EdgeCommandStatus::Claimed
            || parent.revision != command.expected_parent_revision
            || parent.claim_token.as_deref() != Some(command.parent_claim_token.as_str())
            || parent.claimed_by.as_deref() != Some(command.worker_id.as_str())
        {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "the parent Edge Command revision, worker, or claim token no longer owns this background spawn",
            ));
        }
        if command.background_source.trim().is_empty()
            || command.child_claim_token.trim().is_empty()
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "background_source and child_claim_token cannot be empty",
            ));
        }
        let job = self
            .runtime
            .reserve_edge_background_execution(
                node_id,
                parent_job_id,
                &command.worker_id,
                &command.child_claim_token,
                command.lease_seconds,
                &command.background_source,
            )
            .await
            .map_err(SdkError::internal)?;
        Ok(EdgeBackgroundExecutionLease {
            job,
            claim_token: command.child_claim_token,
        })
    }

    pub async fn heartbeat_edge_background_execution(
        &self,
        node_id: &str,
        device_token: &str,
        parent_job_id: &str,
        task_id: &str,
        command: HeartbeatEdgeBackgroundExecutionCommand,
    ) -> SdkResult<ExecutionJobRecord> {
        self.authorize_node_command(node_id, device_token, parent_job_id)
            .await?;
        match self
            .runtime
            .heartbeat_edge_background_execution(
                task_id,
                command.expected_revision,
                &command.claim_token,
                command.lease_seconds,
                command.side_effect_started,
                command.progress_ref.as_deref(),
            )
            .await
            .map_err(SdkError::internal)?
        {
            JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => Ok(job),
            JobReceipt::Conflict { current, .. }
                if current.claim_token.as_deref() == Some(command.claim_token.as_str())
                    && current.cancel_requested_at.is_some() =>
            {
                Ok(current)
            }
            JobReceipt::Conflict { current, .. } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "background ExecutionJob revision or claim conflict; current revision is {}",
                    current.revision
                ),
            )),
            JobReceipt::Rejected { reason, .. } => {
                Err(SdkError::new(SdkErrorCode::Conflict, reason))
            }
            JobReceipt::NotFound { .. } => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "background ExecutionJob does not exist",
            )),
        }
    }

    pub async fn finish_edge_background_execution(
        &self,
        node_id: &str,
        device_token: &str,
        parent_job_id: &str,
        task_id: &str,
        command: FinishEdgeBackgroundExecutionCommand,
    ) -> SdkResult<bool> {
        self.authorize_node_command(node_id, device_token, parent_job_id)
            .await?;
        self.runtime
            .finish_edge_background_execution(
                task_id,
                &command.claim_token,
                command.exit_code,
                &command.output,
                &command.residual_note,
            )
            .await
            .map_err(SdkError::internal)
    }

    pub async fn cancel_edge_background_execution(
        &self,
        node_id: &str,
        device_token: &str,
        parent_job_id: &str,
        task_id: &str,
        command: CancelEdgeBackgroundExecutionCommand,
    ) -> SdkResult<ExecutionJobRecord> {
        self.authorize_node_command(node_id, device_token, parent_job_id)
            .await?;
        match self
            .runtime
            .cancel_edge_background_execution(
                task_id,
                command.expected_revision,
                &command.claim_token,
                &command.reason,
            )
            .await
            .map_err(SdkError::internal)?
        {
            JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => Ok(job),
            JobReceipt::Conflict { current, .. } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "background ExecutionJob cancel conflict; current revision is {}",
                    current.revision
                ),
            )),
            JobReceipt::Rejected { reason, .. } => {
                Err(SdkError::new(SdkErrorCode::Conflict, reason))
            }
            JobReceipt::NotFound { .. } => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "background ExecutionJob does not exist",
            )),
        }
    }

    pub async fn list_execution_jobs(
        &self,
        principal_id: &str,
        query: ExecutionJobQuery,
    ) -> SdkResult<crate::memory::product_page::CursorPage<crate::memory::job_header::JobHeader>>
    {
        let limit = query.limit.unwrap_or(100);
        if !(1..=100).contains(&limit)
            || query.thread_ids.len() > 100
            || query.root_turn_ids.len() > 32
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Job query exceeds its row or scope budget",
            ));
        }
        let filter = ExecutionJobFilter {
            context_id: query.context_id,
            session_id: query.session_id,
            thread_id: query.thread_id,
            thread_ids: query.thread_ids,
            root_turn_ids: query.root_turn_ids,
            visible_principal_id: Some(principal_id.into()),
            include_legacy_principal: self.runtime.identity().principal_id == principal_id,
            target_id: query.target_id,
            status: query.status,
            include_terminal: query.include_terminal,
            newest_first: query.newest_first,
            limit: Some(limit),
            ..Default::default()
        };
        if !filter.root_turn_ids.is_empty()
            && (filter.context_id.is_none() || filter.session_id.is_none())
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Job roots require Context and Session scope",
            ));
        }
        validate_product_page(
            crate::memory::product_page::job_scope(&filter),
            query.cursor.as_deref(),
            limit,
        )?;
        self.runtime
            .job_metadata_page(filter, query.cursor.as_deref(), limit)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn submit_artifact_transfer(
        &self,
        principal_id: &str,
        command: SubmitArtifactTransferCommand,
    ) -> SdkResult<ArtifactTransferExecutionRecord> {
        self.authorize_session(principal_id, &command.session_id)
            .await?;
        self.runtime
            .submit_artifact_transfer(principal_id, &command.session_id, command.transfer)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn artifact_transfer_output(
        &self,
        principal_id: &str,
        job_id: &str,
    ) -> SdkResult<ArtifactTransferOutput> {
        let job = self.inspect_execution_job(principal_id, job_id).await?;
        if job.tool_name != crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Execution Job is not an Artifact Transfer",
            ));
        }
        let event = match job.result_event_id.as_deref() {
            Some(event_id) => self
                .runtime
                .query_events(QueryFilter {
                    event_id: Some(event_id.to_string()),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await
                .map_err(SdkError::internal)?
                .into_iter()
                .next(),
            None => None,
        };
        Ok(ArtifactTransferOutput { job, event })
    }

    pub(crate) async fn computer_control(
        &self,
        principal: &str,
        id: &str,
        command: crate::computer_use::Control,
    ) -> SdkResult<serde_json::Value> {
        use crate::computer_use::Work;
        let job = self.inspect_execution_job(principal, id).await?;
        let deny = || {
            SdkError::new(
                SdkErrorCode::Forbidden,
                "This job has no active computer window",
            )
        };
        if job.initiating_principal_id.as_deref() != Some(principal)
            || job.status != crate::memory::ExecutionJobStatus::Succeeded
        {
            return Err(deny());
        }
        let work = Work::from_job(&job).map_err(|_| deny())?;
        let surface =
            crate::computer_use::surface(&job.tool_name, &job.request).ok_or_else(deny)?;
        let window = surface.as_str();
        let session = self.authorize_session(principal, &job.session_id).await?;
        let target = self
            .inspect_execution_target(principal, &job.target_id)
            .await?;
        let frozen = crate::execution_target::route_snapshot_from_job(&job).map_err(|_| deny())?;
        let browser = crate::browser_edge::is_browser_edge(&target.id)
            || target
                .provider_node_id
                .as_deref()
                .is_some_and(crate::browser_edge::is_browser_edge);
        if target.status != ExecutionTargetStatus::Online
            || target.kind != frozen.backend_kind
            || target.provider_node_id != frozen.provider_node_id
            || target.policy_digest != frozen.policy_digest
            || !target
                .capabilities
                .iter()
                .any(|c| c == crate::computer_use::viewer_capability(window))
            || (browser
                && (session.status != crate::memory::SessionStatus::Active
                    || job.tool_name != crate::host_tools::BROWSER_USE
                    || !browser_viewer_route(
                        &target,
                        principal,
                        &job.session_id,
                        window,
                        &command,
                    )))
        {
            return Err(deny());
        }
        self.runtime
            .authorize_computer_window(&job, &target)
            .await
            .map_err(|_| deny())?;
        let viewer = self.runtime.computer();
        let result = match target.kind {
            ExecutionTargetKind::InProcessLocal
                if self.runtime.config().execution_targets.local_enabled =>
            {
                viewer.dispatch(&work, window, command).await
            }
            ExecutionTargetKind::EdgeNode => {
                let node = target.provider_node_id.as_deref().ok_or_else(deny)?;
                viewer
                    .relay
                    .send(node, work, window.to_owned(), command)
                    .await
            }
            _ => return Err(deny()),
        }
        .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))?;
        let session = self.authorize_session(principal, &job.session_id).await?;
        if browser
            && (session.status != crate::memory::SessionStatus::Active
                || !browser_viewer_reply(window, &result))
        {
            return Err(deny());
        }
        Ok(result)
    }

    pub async fn inspect_execution_job(
        &self,
        principal_id: &str,
        job_id: &str,
    ) -> SdkResult<ExecutionJobRecord> {
        let job = self
            .runtime
            .get_execution_job(job_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Execution Job does not exist"))?;
        if !self.execution_job_visible_to_principal(&job, principal_id) {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "the current Principal cannot access this Execution Job",
            ));
        }
        Ok(job)
    }

    /// Read authorized workspace bytes on the invoking Job's actual node.
    /// This does not create a permission grant, Job, or model request.
    pub async fn read_execution_workspace_file(
        &self,
        principal_id: &str,
        job_id: &str,
        request: crate::runtime::ExecutionWorkspaceRead,
    ) -> SdkResult<crate::runtime::ExecutionWorkspaceFile> {
        let job = self.inspect_execution_job(principal_id, job_id).await?;
        self.authorize_session(principal_id, &job.session_id)
            .await?;
        let file = self
            .runtime
            .read_execution_workspace_file(principal_id, job_id, request)
            .await
            .map_err(|message| SdkError::new(SdkErrorCode::Forbidden, message))?;
        self.authorize_session(principal_id, &job.session_id)
            .await?;
        Ok(file)
    }

    /// Read an authorized file on demand from the Session's resolved
    /// Execution Target (local or remote Edge Node) without creating a grant
    /// or model request.
    pub async fn read_session_target_file(
        &self,
        principal_id: &str,
        session_id: &str,
        request: crate::runtime::SessionTargetFileRead,
    ) -> SdkResult<crate::runtime::SessionTargetFileBytes> {
        self.authorize_session(principal_id, session_id).await?;
        let file = self
            .runtime
            .read_session_target_file(principal_id, session_id, request)
            .await?;
        self.authorize_session(principal_id, session_id).await?;
        Ok(file)
    }

    /// Use a native path only when the caller owns the resolved target.
    /// The supplied target is a delivery preference, never a permission.
    pub async fn prepare_session_target_file(
        &self,
        principal_id: &str,
        session_id: &str,
        request: crate::runtime::SessionTargetFileRead,
        local_open_target_id: Option<&str>,
    ) -> SdkResult<crate::runtime::SessionTargetFileDelivery> {
        self.deliver_session_target_file(
            principal_id,
            session_id,
            request,
            local_open_target_id,
            crate::runtime::FileDeliveryMode::Buffered,
        )
        .await
    }

    pub(crate) async fn deliver_session_target_file(
        &self,
        principal_id: &str,
        session_id: &str,
        request: crate::runtime::SessionTargetFileRead,
        local_open_target_id: Option<&str>,
        mode: crate::runtime::FileDeliveryMode,
    ) -> SdkResult<crate::runtime::SessionTargetFileDelivery> {
        self.authorize_session(principal_id, session_id).await?;
        let result = self
            .runtime
            .deliver_session_target_file(
                principal_id,
                session_id,
                request,
                local_open_target_id,
                mode,
            )
            .await?;
        self.authorize_session(principal_id, session_id).await?;
        Ok(result)
    }

    /// Read-only PTY projection. The initiating Human, Session membership and
    /// exact Context are checked before and after any physical screen read.
    pub async fn session_terminals(
        &self,
        principal_id: &str,
        session_id: &str,
        root_ids: Option<Vec<String>>,
        scope_ref: Option<String>,
        cursor: Option<String>,
        limit: usize,
    ) -> SdkResult<Vec<crate::memory::terminal::TerminalSessionRecord>> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .list(&crate::memory::terminal::TerminalSessionFilter {
                principal_id: principal_id.into(),
                session_id: session_id.into(),
                context_id: session.context_id,
                root_ids,
                scope_ref,
                cursor,
                limit,
            })
            .await
            .map_err(terminal_sdk_error)
    }

    pub async fn session_terminal(
        &self,
        principal_id: &str,
        session_id: &str,
        terminal_id: &str,
        scrollback: usize,
    ) -> SdkResult<crate::terminal::TerminalView> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .view(
                terminal_id,
                session_id,
                &session.context_id,
                principal_id,
                scrollback.min(500),
            )
            .await
            .map_err(terminal_sdk_error)
    }
    pub async fn session_terminal_metadata(
        &self,
        principal_id: &str,
        session_id: &str,
        terminal_id: &str,
    ) -> SdkResult<crate::memory::terminal::TerminalSessionRecord> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .metadata(terminal_id, session_id, &session.context_id, principal_id)
            .await
            .map_err(terminal_sdk_error)
    }

    pub async fn session_terminal_command(
        &self,
        principal_id: &str,
        session_id: &str,
        terminal_id: &str,
        command: crate::terminal::TerminalHumanCommand,
    ) -> SdkResult<serde_json::Value> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .human_control(
                principal_id,
                session_id,
                &session.context_id,
                terminal_id,
                command,
            )
            .await
            .map_err(terminal_sdk_error)
    }

    pub async fn session_terminal_open(
        &self,
        principal_id: &str,
        session_id: &str,
        request: crate::terminal::TerminalHumanOpen,
    ) -> SdkResult<crate::terminal::TerminalView> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .human_open(principal_id, session_id, &session.context_id, request)
            .await
            .map_err(terminal_sdk_error)
    }

    pub async fn inspect_execution_job_result(
        &self,
        principal_id: &str,
        job_id: &str,
    ) -> SdkResult<Option<Event>> {
        let job = self.inspect_execution_job(principal_id, job_id).await?;
        let Some(event_id) = job.result_event_id else {
            return Ok(None);
        };
        let events = self
            .runtime
            .query_events(QueryFilter {
                event_id: Some(event_id),
                session_id: Some(job.session_id),
                context_id: Some(job.context_id),
                ..Default::default()
            })
            .await
            .map_err(SdkError::internal)?;
        Ok(events.into_iter().next())
    }

    pub async fn cancel_execution_job(
        &self,
        principal_id: &str,
        job_id: &str,
        expected_revision: u64,
        reason: Option<&str>,
    ) -> SdkResult<ExecutionJobRecord> {
        self.inspect_execution_job(principal_id, job_id).await?;
        match self
            .runtime
            .request_execution_job_cancel(job_id, expected_revision, reason)
            .await
            .map_err(SdkError::internal)?
        {
            JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => Ok(job),
            JobReceipt::Conflict { current, .. } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Job revision conflict: current revision is {}",
                    current.revision
                ),
            )),
            JobReceipt::Rejected {
                current, reason, ..
            } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Job is currently {}; it cannot be cancelled: {reason}",
                    current.status.as_str()
                ),
            )),
            JobReceipt::NotFound { .. } => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Execution Job does not exist",
            )),
        }
    }

    fn execution_job_visible_to_principal(
        &self,
        job: &ExecutionJobRecord,
        principal_id: &str,
    ) -> bool {
        job.initiating_principal_id.as_deref() == Some(principal_id)
            || (job.initiating_principal_id.is_none()
                && self.runtime.identity().principal_id == principal_id)
    }

    pub(crate) async fn authenticate_node(
        &self,
        node_id: &str,
        device_token: &str,
    ) -> SdkResult<ExecutionNodeRecord> {
        if node_id.trim().is_empty() || device_token.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::Unauthorized,
                "Execution Node credential is missing",
            ));
        }
        let node = self
            .runtime
            .authenticate_execution_node(node_id, &hash_secret(device_token))
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::Unauthorized,
                    "invalid Execution Node credential",
                )
            })?;
        if node.status == ExecutionNodeStatus::Revoked {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Execution Node has been revoked",
            ));
        }
        if crate::browser_edge::is_browser_edge(node_id) {
            self.verify_browser_edge_session(&node).await?;
        }
        Ok(node)
    }

    async fn authorize_node_command(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
    ) -> SdkResult<EdgeCommandRecord> {
        self.authenticate_node(node_id, device_token).await?;
        let command = self
            .runtime
            .get_edge_command(job_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Edge Command does not exist"))?;
        if command.provider_node_id != node_id {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "an Execution Node cannot access another Node's commands",
            ));
        }
        Ok(command)
    }

    /// Authorizes the private Artifact byte channel. The existing device
    /// connection proves Node identity; the per-command claim token fences the
    /// current Worker lease. Neither credential is encoded into a Route or an
    /// Artifact descriptor.
    pub async fn authorize_edge_artifact_channel(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        claim_token: &str,
        expected_direction: EdgeArtifactDataDirection,
    ) -> SdkResult<(EdgeCommandRecord, EdgeArtifactDataChannel)> {
        if claim_token.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::Unauthorized,
                "Edge Artifact channel is missing a claim token",
            ));
        }
        let command = self
            .authorize_node_command(node_id, device_token, job_id)
            .await?;
        if command.tool_name != ARTIFACT_TRANSFER_TOOL_NAME {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge Command is not an Artifact Transfer",
            ));
        }
        if command.status != EdgeCommandStatus::Claimed
            || command.claim_token.as_deref() != Some(claim_token)
            || command
                .lease_expires_at
                .is_none_or(|expires_at| expires_at <= chrono::Utc::now())
        {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "the Edge Artifact channel's Command claim is no longer valid",
            ));
        }
        let channel = edge_artifact_data_channel_from_route(&command.route)
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "Edge Artifact Command is missing a private data channel",
                )
            })?;
        if channel.direction != expected_direction {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Edge Artifact channel direction does not match the frozen Route",
            ));
        }
        Ok((command, channel))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn browser_edge_viewer_requires_an_owned_fresh_session_route_and_bound_reply() {
        let id = "browser-edge-test".to_string();
        let now = chrono::Utc::now();
        let mut target = ExecutionTargetRecord {
            id: id.clone(),
            owner_principal_id: Some("alice".into()),
            provider_node_id: Some(id),
            kind: ExecutionTargetKind::EdgeNode,
            name: "test".into(),
            status: ExecutionTargetStatus::Online,
            platform: Some("browser".into()),
            workspace_root: Some("/workspace".into()),
            capabilities: vec![crate::host_tools::BROWSER_USE.into()],
            metadata: json!({"node_class":"browser","session_id":"session"}),
            policy_digest: "browser-edge-v1".into(),
            revision: 1,
            created_at: now,
            updated_at: now,
            last_seen_at: Some(now),
        };
        let tab = "tab:fcd217d2-0dcf-4109-b914-4065dbcef2bc";
        let view = crate::computer_use::Control::View {
            previous: None,
            thumbnail: true,
            menu_offset: None,
            key: None,
        };
        let allowed = |target: &ExecutionTargetRecord| {
            browser_viewer_route(target, "alice", "session", tab, &view)
        };
        assert!(allowed(&target));
        assert!(!browser_viewer_route(&target, "alice", "other", tab, &view));
        assert!(!browser_viewer_route(&target, "bob", "session", tab, &view));
        target.last_seen_at = Some(now - chrono::Duration::minutes(1));
        assert!(!allowed(&target));
        target.last_seen_at = Some(now);
        target.provider_node_id = Some("other".into());
        assert!(!allowed(&target));
        assert!(browser_viewer_reply(
            tab,
            &json!({"source":{"window":tab},"jpeg":"test"})
        ));
        assert!(browser_viewer_reply(tab, &json!({"delivered":true})));
        for reply in [
            json!({"source":{"window":"tab:other"},"unchanged":true}),
            json!({"jpeg":"test"}),
            json!({"rtc_available":true}),
            json!({"ticket":"other"}),
        ] {
            assert!(!browser_viewer_reply(tab, &reply));
        }
    }
}
