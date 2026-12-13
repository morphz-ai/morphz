use super::errors::{classify_node_pairing_store_error, decode_hex, hash_secret};
use super::{CreateNodePairingCodeCommand, MorphzSdk, SdkError, SdkErrorCode, SdkResult};
use crate::browser_edge::{FILE_CAPABILITIES, PREFIX, PROGRAM_TOOL, WORKSPACE};
use crate::memory::{
    ExecutionNodeRecord, ExecutionNodeStatus, ExecutionTargetKind, ExecutionTargetRegistration,
    ExecutionTargetStatus, PairExecutionNode, SessionStatus, SessionUpdate,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProvisionBrowserEdge {
    pub public_key: String,
    pub profile_public_key: Option<String>,
    pub profile_signature: Option<String>,
    pub display_name: Option<String>,
    #[serde(default)]
    pub update_display_name: bool,
    #[serde(default)]
    pub prefer_as_default: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct BrowserEdgeBinding {
    pub target_id: String,
    pub node_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
}

// A browser has a stable identity and distinct session credentials. The
// profile signature associates a workspace key, never authorizes commands.
// Scope the public identifier to the owner even if a caller reuses a key.
fn verified_profile(
    principal: &str,
    workspace_key: &str,
    profile_key: Option<&str>,
    signature: Option<&str>,
) -> SdkResult<Option<String>> {
    if profile_key.is_none() && signature.is_none() {
        return Ok(None);
    }
    let invalid = || {
        SdkError::new(
            SdkErrorCode::InvalidArgument,
            "Invalid browser profile proof",
        )
    };
    let key = profile_key
        .filter(|v| v.len() == 64)
        .and_then(|v| decode_hex(v).ok())
        .ok_or_else(invalid)?;
    let sig = signature
        .filter(|v| v.len() == 128)
        .and_then(|v| decode_hex(v).ok())
        .ok_or_else(invalid)?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &key)
        .verify(
            format!("morphz-browser-profile-v1\0{workspace_key}").as_bytes(),
            &sig,
        )
        .map_err(|_| invalid())?;
    let mut hash = Sha256::new();
    hash.update(b"morphz-browser-profile-id-v1\0");
    hash.update(principal.as_bytes());
    hash.update(key);
    Ok(Some(format!("browser-profile-{:x}", hash.finalize())))
}

fn capabilities(program_available: bool, web: bool) -> Vec<String> {
    FILE_CAPABILITIES
        .iter()
        .copied()
        .chain(program_available.then_some(PROGRAM_TOOL))
        .chain(web.then_some(crate::host_tools::BROWSER_USE))
        .map(str::to_owned)
        .collect()
}

impl MorphzSdk {
    pub(crate) async fn subscribe_browser_edge_jobs(
        &self,
        node_id: &str,
        token: &str,
    ) -> SdkResult<tokio::sync::broadcast::Receiver<String>> {
        if !crate::browser_edge::is_browser_edge(node_id) {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Browser Edge is unavailable",
            ));
        }
        self.authenticate_node(node_id, token).await?;
        self.runtime.subscribe_browser_edge_jobs().ok_or_else(|| {
            SdkError::new(
                SdkErrorCode::NotFound,
                "Browser Edge notifications are unavailable",
            )
        })
    }
    pub(super) async fn verify_browser_edge_session(
        &self,
        node: &ExecutionNodeRecord,
    ) -> SdkResult<()> {
        let session_id = node.metadata["session_id"].as_str().ok_or_else(|| {
            SdkError::new(
                SdkErrorCode::Forbidden,
                "Browser Edge has no Session binding",
            )
        })?;
        let session = self
            .authorize_session(&node.owner_principal_id, session_id)
            .await?;
        if session.status != SessionStatus::Active {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Browser Edge requires an active Session",
            ));
        }
        Ok(())
    }

    pub(crate) async fn provision_browser_edge(
        &self,
        principal_id: &str,
        session_id: &str,
        command: ProvisionBrowserEdge,
    ) -> SdkResult<BrowserEdgeBinding> {
        let session = self.authorize_session(principal_id, session_id).await?;
        if session.status != SessionStatus::Active {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Browser Edge requires an active Session",
            ));
        }
        let public_key = command.public_key.to_ascii_lowercase();
        let name = command
            .display_name
            .as_deref()
            .map(str::trim)
            .unwrap_or("Browser");
        if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Invalid Browser Edge display name",
            ));
        }
        let key = decode_hex(&public_key)
            .ok()
            .filter(|bytes| bytes.len() == 32)
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "Expected a raw Ed25519 public key",
                )
            })?;
        let profile_id = verified_profile(
            principal_id,
            &public_key,
            command.profile_public_key.as_deref(),
            command.profile_signature.as_deref(),
        )?;
        let identity = serde_json::to_vec(&(principal_id, session_id, &public_key))
            .map_err(SdkError::internal)?;
        let node_id = format!("{PREFIX}{:x}", Sha256::digest(identity));
        let existing = self
            .runtime
            .get_owned_execution_node(&node_id, principal_id)
            .await
            .map_err(SdkError::internal)?;
        let node = match existing {
            Some(node) => node,
            None => {
                let code = self
                    .create_node_pairing_code(
                        principal_id,
                        CreateNodePairingCodeCommand {
                            expires_in_seconds: 60,
                        },
                    )
                    .await?;
                let paired = self
                    .runtime
                    .pair_execution_node(PairExecutionNode {
                        code_hash: hash_secret(&code.code),
                        node_id: node_id.clone(),
                        name: name.into(),
                        device_key_fingerprint: format!("sha256:{:x}", Sha256::digest(key)),
                        device_public_key: public_key.clone(),
                        protocol_version: 1,
                        platform: Some("browser".into()),
                        capabilities: capabilities(false, false),
                        metadata: json!({"node_class": "browser", "session_id": session_id}),
                    })
                    .await;
                match paired {
                    Ok(node) => node,
                    Err(error) => self
                        .runtime
                        .get_owned_execution_node(&node_id, principal_id)
                        .await
                        .map_err(SdkError::internal)?
                        .ok_or_else(|| classify_node_pairing_store_error(error))?,
                }
            }
        };
        if node.device_public_key != public_key
            || node.metadata["session_id"].as_str() != Some(session_id)
            || node.metadata["browser_profile_id"]
                .as_str()
                .zip(profile_id.as_deref())
                .is_some_and(|(old, new)| old != new)
            || node.status == ExecutionNodeStatus::Revoked
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Browser Edge binding is unavailable",
            ));
        }
        if command.update_display_name && command.display_name.is_some() {
            self.runtime
                .set_browser_target_name(&node.id, principal_id, session_id, name)
                .await
                .map_err(SdkError::internal)?;
        }
        if command.prefer_as_default
            && session.default_target_id.is_none()
            && !self.runtime.config().execution_targets.local_enabled
        {
            let target = self
                .inspect_execution_target(principal_id, &node.id)
                .await?;
            if crate::browser_edge::accepts_session(&target, session_id)
                && target.status.accepts_jobs()
                && target
                    .last_seen_at
                    .is_some_and(|seen| seen >= crate::browser_edge::freshness_cutoff())
            {
                self.update_session(
                    principal_id,
                    session_id,
                    SessionUpdate {
                        default_target_id: Some(Some(target.id)),
                        default_target_if_unset: true,
                        ..Default::default()
                    },
                )
                .await?;
            }
        }
        Ok(BrowserEdgeBinding {
            target_id: node.id.clone(),
            node_id: node.id,
            profile_id,
        })
    }

    pub(super) async fn heartbeat_browser_edge(
        &self,
        mut node: ExecutionNodeRecord,
        program_available: bool,
        web: bool,
        metadata: &serde_json::Value,
    ) -> SdkResult<ExecutionNodeRecord> {
        // Only a challenge-authenticated worker may attach a profile to the
        // durable session descriptor. Existing routes and keys stay intact.
        if let Some(proof) = metadata.get("browser_profile") {
            let Some(id) = verified_profile(
                &node.owner_principal_id,
                &node.device_public_key,
                proof["public_key"].as_str(),
                proof["signature"].as_str(),
            )?
            else {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "Missing browser profile proof",
                ));
            };
            if node.metadata["browser_profile_id"]
                .as_str()
                .is_some_and(|old| old != id)
            {
                return Err(SdkError::new(
                    SdkErrorCode::Forbidden,
                    "Browser profile changed",
                ));
            }
            node.metadata["browser_profile_id"] = json!(id);
        }
        let capabilities = capabilities(program_available, web);
        let online = self
            .runtime
            .heartbeat_execution_node(
                &node.id,
                node.platform.clone(),
                capabilities.clone(),
                node.metadata.clone(),
            )
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Browser Edge is unavailable"))?;
        self.runtime
            .register_execution_target(ExecutionTargetRegistration {
                id: node.id.clone(),
                owner_principal_id: Some(node.owner_principal_id),
                provider_node_id: Some(node.id),
                kind: ExecutionTargetKind::EdgeNode,
                name: node.name,
                status: ExecutionTargetStatus::Online,
                platform: node.platform,
                workspace_root: Some(WORKSPACE.into()),
                capabilities,
                metadata: node.metadata,
                policy_digest: "browser-edge-v1".into(),
                last_seen_at: online.last_seen_at,
            })
            .await
            .map_err(SdkError::internal)?;
        Ok(online)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    #[test]
    fn browser_profile_proof_links_workspaces_without_sharing_session_keys() {
        fn hex(bytes: &[u8]) -> String {
            use std::fmt::Write;
            let mut s = String::new();
            for b in bytes {
                write!(s, "{b:02x}").unwrap()
            }
            s
        }
        let profile = Ed25519KeyPair::from_seed_unchecked(&[18; 32]).unwrap();
        let key = hex(profile.public_key().as_ref());
        let a = "aa".repeat(32);
        let b = "bb".repeat(32);
        let sign = |workspace: &str| {
            hex(profile
                .sign(format!("morphz-browser-profile-v1\0{workspace}").as_bytes())
                .as_ref())
        };
        let first = sign(&a);
        let second = sign(&b);
        let id = verified_profile("a", &a, Some(&key), Some(&first))
            .unwrap()
            .unwrap();
        assert!(id.starts_with("browser-profile-"));
        assert_eq!(
            verified_profile("a", &b, Some(&key), Some(&second))
                .unwrap()
                .unwrap(),
            id
        );
        assert_ne!(
            verified_profile("b", &a, Some(&key), Some(&first))
                .unwrap()
                .unwrap(),
            id
        );
        assert!(verified_profile("a", &b, Some(&key), Some(&first)).is_err());
        assert!(verified_profile("a", &a, None, Some(&first)).is_err());
        assert!(verified_profile("a", &a, Some(&key), None).is_err());
        assert!(verified_profile("a", &a, None, None).unwrap().is_none());
    }
}
