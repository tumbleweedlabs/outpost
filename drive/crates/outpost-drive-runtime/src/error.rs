//! Structured OS-neutral errors for `outpost-drive-runtime`.

use std::path::PathBuf;

use outpost_drive_core::DriveError;
use thiserror::Error;

/// Result alias for `outpost-drive-runtime`.
pub type Result<T> = std::result::Result<T, RuntimeError>;

/// Structured runtime errors mapped across host adapters (CLI, IPC, Linux, Windows).
#[derive(Debug, Error)]
pub enum RuntimeError {
    #[error("configuration error: {0}")]
    Config(String),

    #[error("invalid argument: {0}")]
    InvalidArgument(String),

    #[error("{0}")]
    BlockedByGuard(String),

    #[error("{message}")]
    UnsavedChanges {
        pending_changes: usize,
        conflicts: usize,
        message: String,
    },

    #[error("{0}")]
    ExportFailed(String),

    #[error("{0}")]
    NotSignedIn(String),

    #[error("{0}")]
    AuthRequired(String),

    #[error("{0}")]
    NotFound(String),

    #[error("{0}")]
    ProtocolIncompatible(String),

    #[error("mount error: {0}")]
    Mount(String),

    #[error("I/O error at {path:?}: {source}")]
    Io {
        path: Option<PathBuf>,
        #[source]
        source: std::io::Error,
    },

    #[error(transparent)]
    Core(#[from] DriveError),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

impl RuntimeError {
    /// Returns a stable machine-readable error code aligned with CLI/IPC wire codes.
    pub fn code(&self) -> &str {
        match self {
            Self::Config(_) => "config_error",
            Self::InvalidArgument(_) => "invalid_argument",
            Self::BlockedByGuard(_) => "blocked_by_guard",
            Self::UnsavedChanges { .. } => "unsaved_changes",
            Self::ExportFailed(_) => "export_failed",
            Self::NotSignedIn(_) => "not_signed_in",
            Self::AuthRequired(_) => "auth_required",
            Self::NotFound(_) => "not_found",
            Self::ProtocolIncompatible(_) => "protocol_incompatible",
            Self::Mount(_) => "mount_error",
            Self::Io { .. } => "io_error",
            Self::Core(err) => match err {
                DriveError::ProtocolTooOld { .. } => "protocol_too_old",
                DriveError::FreeUpSpaceBlocked { .. } => "blocked_by_pending_changes",
                DriveError::ItemNotFound { .. }
                | DriveError::ConflictNotFound { .. }
                | DriveError::ShareLinkNotFound { .. } => "not_found",
                DriveError::AccountLocked { .. } => "account_locked",
                DriveError::OAuthInvalidGrant { .. } | DriveError::OAuthDenied => "auth_required",
                DriveError::HttpTransport(_) => "network_error",
                DriveError::KeystoreUnavailable { .. }
                | DriveError::KeystoreInvalidConfig(_)
                | DriveError::KeystoreIo(_)
                | DriveError::KeystoreDecryptionFailed(_) => "keystore_error",
                DriveError::InvalidInstanceUrl(_) | DriveError::InvalidConfig(_) => {
                    "invalid_argument"
                }
                _ => "core_error",
            },
            Self::Json(_) => "json_error",
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn runtime_error_codes_map_runtime_and_core_variants_stably() {
        assert_eq!(RuntimeError::Config("bad".into()).code(), "config_error");
        assert_eq!(
            RuntimeError::InvalidArgument("bad".into()).code(),
            "invalid_argument"
        );
        assert_eq!(
            RuntimeError::BlockedByGuard("unsaved".into()).code(),
            "blocked_by_guard"
        );
        assert_eq!(
            RuntimeError::UnsavedChanges {
                pending_changes: 2,
                conflicts: 1,
                message: "unsaved work".into(),
            }
            .code(),
            "unsaved_changes"
        );
        assert_eq!(
            RuntimeError::ExportFailed("disk full".into()).code(),
            "export_failed"
        );
        assert_eq!(
            RuntimeError::NotSignedIn("none".into()).code(),
            "not_signed_in"
        );
        assert_eq!(RuntimeError::NotFound("missing".into()).code(), "not_found");
        assert_eq!(
            RuntimeError::ProtocolIncompatible("old".into()).code(),
            "protocol_incompatible"
        );
        assert_eq!(RuntimeError::Mount("busy".into()).code(), "mount_error");
        assert_eq!(
            RuntimeError::Core(DriveError::ProtocolTooOld {
                min_revision: 2,
                message: "upgrade".into(),
            })
            .code(),
            "protocol_too_old"
        );
        assert_eq!(
            RuntimeError::Core(DriveError::FreeUpSpaceBlocked {
                item_id: "drv_1".into(),
                pending_changes: 1,
                conflicts: 0,
            })
            .code(),
            "blocked_by_pending_changes"
        );
        assert_eq!(
            RuntimeError::Core(DriveError::AccountLocked { reason: None }).code(),
            "account_locked"
        );
        assert_eq!(
            RuntimeError::Core(DriveError::ItemNotFound {
                item_id: "drv_1".into(),
            })
            .code(),
            "not_found"
        );
    }
}
