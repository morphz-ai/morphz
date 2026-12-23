use crate::memory::{is_transient_storage_contention, NodePairingCodeError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;

pub(super) fn custom_sdk_error(error: Box<dyn std::error::Error + Send + Sync>) -> SdkError {
    let code = match error.downcast_ref::<crate::context::CustomError>() {
        Some(crate::context::CustomError::Invalid(_)) => SdkErrorCode::InvalidArgument,
        Some(crate::context::CustomError::CommandReuse) => SdkErrorCode::Conflict,
        _ => SdkErrorCode::Internal,
    };
    SdkError::new(code, error.to_string())
}

pub(super) fn trajectory_commit_sdk_error(
    error: Box<dyn std::error::Error + Send + Sync>,
) -> SdkError {
    let code = match error.downcast_ref::<crate::trajectory::TrajectoryCommitError>() {
        Some(crate::trajectory::TrajectoryCommitError::NotFound(_)) => SdkErrorCode::NotFound,
        Some(crate::trajectory::TrajectoryCommitError::InvalidArgument(_)) => {
            SdkErrorCode::InvalidArgument
        }
        None => SdkErrorCode::Internal,
    };
    SdkError::new(code, error.to_string())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SdkErrorCode {
    InvalidArgument,
    ResourceExhausted,
    Unauthorized,
    Forbidden,
    NotFound,
    Conflict,
    Unavailable,
    CredentialMissing,
    Internal,
}

impl SdkErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidArgument => "invalid_argument",
            Self::ResourceExhausted => "resource_exhausted",
            Self::Unauthorized => "unauthorized",
            Self::Forbidden => "forbidden",
            Self::NotFound => "not_found",
            Self::Conflict => "conflict",
            Self::Unavailable => "unavailable",
            Self::CredentialMissing => "credential_missing",
            Self::Internal => "internal",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SdkError {
    pub code: SdkErrorCode,
    pub message: String,
}

impl SdkError {
    pub fn new(code: SdkErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub(super) fn internal(error: impl fmt::Display) -> Self {
        Self::new(SdkErrorCode::Internal, error.to_string())
    }
}

impl fmt::Display for SdkError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for SdkError {}

pub type SdkResult<T> = Result<T, SdkError>;

pub(super) fn provider_diagnostic_sdk_error(error: crate::provider::ProviderError) -> SdkError {
    if error.is::<crate::provider::MissingProviderCredential>() {
        SdkError::new(
            SdkErrorCode::CredentialMissing,
            "Provider credential is missing",
        )
    } else {
        SdkError::internal(error)
    }
}

pub(super) fn classify_provider_oauth_start_error(error: impl fmt::Display) -> SdkError {
    let raw = error.to_string();
    let lower = raw.to_ascii_lowercase();
    if lower.contains("unsupported_country_region_territory")
        || lower.contains("region is not supported")
    {
        tracing::warn!(
            event_code = "sdk.oauth.start_region_unsupported",
            error = %raw,
            "OAuth login start rejected due to unsupported server region"
        );
        return SdkError::new(
            SdkErrorCode::Unavailable,
            "OAuth provider rejected login because the Runtime server's region is not supported (unsupported_country_region_territory)",
        );
    }
    if lower.contains("device-code login") && lower.contains("not enabled") {
        return SdkError::new(
            SdkErrorCode::InvalidArgument,
            "the current ChatGPT account or workspace has not enabled Codex device-code login. Enable Device Code in ChatGPT security settings or workspace permissions, or continue with the browser callback",
        );
    }
    if lower.contains("returned http 403") {
        tracing::warn!(
            event_code = "sdk.oauth.start_upstream_forbidden",
            error = %raw,
            "OAuth provider rejected login start with HTTP 403"
        );
        return SdkError::new(
            SdkErrorCode::Unavailable,
            "OAuth provider rejected the login request (HTTP 403); the Runtime server IP or region may be blocked by the provider",
        );
    }
    if lower.contains("request failed:")
        || lower.contains("system proxy discovery failed")
        || lower.contains("http client configuration failed")
    {
        tracing::warn!(
            event_code = "sdk.oauth.start_transport_failed",
            error = %raw,
            "OAuth login start could not reach provider"
        );
        return SdkError::new(
            SdkErrorCode::Unavailable,
            "OAuth provider could not be reached from the Runtime server; check outbound network or proxy settings",
        );
    }
    if lower.contains("failed to listen for oauth callback at http://127.0.0.1:") {
        tracing::warn!(
            event_code = "sdk.oauth.start_loopback_busy",
            error = %raw,
            "OAuth loopback callback port unavailable"
        );
        return SdkError::new(
            SdkErrorCode::Unavailable,
            "OAuth local callback port is already in use on this machine; close the conflicting process and retry",
        );
    }
    SdkError::internal(raw)
}

pub(super) fn terminal_sdk_error(error: Box<dyn std::error::Error + Send + Sync>) -> SdkError {
    match error.downcast_ref::<crate::terminal::TerminalAccessError>() {
        Some(crate::terminal::TerminalAccessError::NotFound) => {
            SdkError::new(SdkErrorCode::NotFound, error.to_string())
        }
        Some(crate::terminal::TerminalAccessError::Forbidden) => {
            SdkError::new(SdkErrorCode::Forbidden, error.to_string())
        }
        None => SdkError::internal(error),
    }
}

pub(super) fn classify_message_attachment_stage_error(
    error: crate::model_input::MessageAttachmentStageError,
) -> SdkError {
    use crate::model_input::MessageAttachmentStageErrorKind;
    let code = match error.kind {
        MessageAttachmentStageErrorKind::InvalidArgument => SdkErrorCode::InvalidArgument,
        MessageAttachmentStageErrorKind::NotFound => SdkErrorCode::NotFound,
        MessageAttachmentStageErrorKind::Forbidden => SdkErrorCode::Forbidden,
        MessageAttachmentStageErrorKind::Conflict => SdkErrorCode::Conflict,
        MessageAttachmentStageErrorKind::ResourceExhausted => SdkErrorCode::ResourceExhausted,
        MessageAttachmentStageErrorKind::Internal => SdkErrorCode::Internal,
    };
    SdkError::new(code, error.message)
}

pub(super) fn classify_node_pairing_store_error(
    error: Box<dyn std::error::Error + Send + Sync>,
) -> SdkError {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(error.as_ref());
    while let Some(candidate) = current {
        if let Some(pairing_error) = candidate.downcast_ref::<NodePairingCodeError>() {
            return SdkError::new(SdkErrorCode::Unauthorized, pairing_error.to_string());
        }
        current = candidate.source();
    }

    if is_transient_storage_contention(error.as_ref()) {
        tracing::warn!(
            error = %error,
            event_code = "sdk.edge_pairing.storage_unavailable",
            "Edge pairing could not acquire its durable storage write slot"
        );
        return SdkError::new(
            SdkErrorCode::Unavailable,
            "Edge pairing storage is temporarily unavailable; retry the same request",
        );
    }

    SdkError::internal(error)
}

pub(super) fn hash_secret(secret: &str) -> String {
    format!("{:x}", Sha256::digest(secret.as_bytes()))
}

pub(super) fn classify_session_approval_error(
    error: crate::runtime::SessionApprovalError,
) -> SdkError {
    use crate::runtime::SessionApprovalError;
    let code = match &error {
        SessionApprovalError::NotFound => SdkErrorCode::NotFound,
        SessionApprovalError::Conflict(_) => SdkErrorCode::Conflict,
        SessionApprovalError::Unavailable => SdkErrorCode::Unavailable,
    };
    SdkError::new(code, error.to_string())
}

pub(super) fn classify_cognitive_version_error(
    error: Box<dyn std::error::Error + Send + Sync>,
) -> SdkError {
    let msg = error.to_string();
    let lower = msg.to_ascii_lowercase();
    let code = if lower.contains("disabled") || lower.contains("unavailable") {
        SdkErrorCode::Unavailable
    } else if lower.contains("unauthorized") || lower.contains("forbidden") {
        SdkErrorCode::Forbidden
    } else if lower.contains("version gap")
        || lower.contains("missing")
        || lower.contains("not found")
    {
        SdkErrorCode::NotFound
    } else if lower.contains("expired")
        || lower.contains("invalidated")
        || lower.contains("conflict")
        || lower.contains("moved")
        || lower.contains("occupied")
        || lower.contains("insufficient")
        || lower.contains("exceeds")
        || lower.contains("external material")
    {
        SdkErrorCode::Conflict
    } else if lower.contains("invalid") || lower.contains("ambiguous") {
        SdkErrorCode::InvalidArgument
    } else {
        SdkErrorCode::Internal
    };
    SdkError::new(code, msg)
}

/// Canonical bytes signed by an Edge Node when exchanging a one-shot
/// challenge for a short-lived connection credential.
pub fn execution_node_connection_proof_message(
    node_id: &str,
    challenge_id: &str,
    nonce: &str,
) -> Vec<u8> {
    format!("morphz-edge-connect-v1\0{node_id}\0{challenge_id}\0{nonce}").into_bytes()
}

pub(super) fn decode_hex(value: &str) -> Result<Vec<u8>, &'static str> {
    if !value.len().is_multiple_of(2) {
        return Err("hex length must be even");
    }
    value
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let high = hex_nibble(pair[0]).ok_or("contains a non-hex character")?;
            let low = hex_nibble(pair[1]).ok_or("contains a non-hex character")?;
            Ok((high << 4) | low)
        })
        .collect()
}

pub(super) fn hex_nibble(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

pub(super) fn random_secret(prefix: &str, byte_count: usize) -> SdkResult<String> {
    let mut bytes = vec![0_u8; byte_count];
    getrandom::fill(&mut bytes).map_err(|error| {
        SdkError::new(
            SdkErrorCode::Internal,
            format!("operating system random number generation failed: {error}"),
        )
    })?;
    let mut encoded = String::with_capacity(prefix.len() + 1 + byte_count * 2);
    encoded.push_str(prefix);
    encoded.push('_');
    use std::fmt::Write as _;
    for byte in bytes {
        write!(&mut encoded, "{byte:02x}").expect("writing to String cannot fail");
    }
    Ok(encoded)
}

pub(super) fn validate_product_page(
    scope: String,
    cursor: Option<&str>,
    limit: usize,
) -> SdkResult<()> {
    crate::memory::product_page::ReadPage::new(scope, cursor.map(str::to_owned), limit)
        .key()
        .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
    Ok(())
}
