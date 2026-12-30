//! OS-neutral Outpost Drive runtime foundation and control plane
//! (Spec #1629 / Tickets #1638, #1640 / ADR-0039).
//!
//! Houses runtime error types (`error`), typed broadcast events (`event`), OS-neutral
//! configuration and section-preserving TOML persistence (`config`), explicit host/remote
//! port seams (`ports`), the production HTTP Instance gateway (`gateway`), the
//! fail-closed sign-out module (`logout`), serialized mount lifecycle (`mount_lifecycle`),
//! status DTOs (`status`), and the core runtime control plane (`runtime`).
//!
//! Strictly free of OS-specific, FUSE, IPC, CLI, or desktop tray dependencies (enforced
//! via the `cargo tree` denylist in `drive/ci/10-rust-checks.sh`).

pub mod config;
pub mod control;
pub mod error;
pub mod event;
pub mod gateway;
pub mod logout;
pub mod mount_lifecycle;
pub mod ports;
pub mod runtime;
pub mod status;
mod supervisor;

pub use config::{
    load_runtime_config_file, merge_runtime_config_into_toml, parse_runtime_config_toml,
    resolve_active_account_key, save_runtime_config_file, update_runtime_config_file,
    InMemoryRuntimeConfigStore, RuntimeCacheConfig, RuntimeConfig, RuntimeConfigStore,
};
pub use control::{
    is_trash_impact_hold_reason, ConflictResolutionChoice, ConflictResolutionFailure,
    ConflictResolutionFailureKind, ConflictSummary, ConflictTarget, CreateShareInput,
    CreateShareOutcome, FreeUpSpaceTarget, LogoutOptions, LogoutOutcome, OfflineItemSnapshot,
    OfflineListSnapshot, ResolveConflictOutcome, ResolveConflictRequest, ShareTarget,
    CONFLICT_KIND_TRASH_IMPACT_HOLD,
};
pub use error::{Result, RuntimeError};
pub use event::RuntimeEvent;
pub use gateway::{
    HttpInstanceEventStream, HttpInstanceGateway, HttpInstanceGatewayConfig, HttpInstanceSession,
};
pub use logout::{
    export_unsaved_copies, normalize_lexical_path, revoke_and_wipe_account,
    revoke_and_wipe_account_with_timeout, unsaved_work_summary, validate_export_dir,
    wipe_account_dirs_and_config, SessionTokenRevoker, TokenRevoker, LOGOUT_REVOKE_TIMEOUT,
};
pub use mount_lifecycle::{MountLifecycle, MountLifecycleState, MountOwner};
pub use ports::{
    BoxFuture, Clock, CoreUpdateCheckAdapter, CredentialStore, FilesystemStats, HydrationStore,
    HydrationStoreContext, HydrationStoreFactory, InstanceEventStream, InstanceGateway,
    InstanceSession, InstanceSessionContext, LocalMutationCallback, MountContext,
    MountedDriveSession, OfflineEngineContext, OnlineAccessHandle, OnlineAccessState, OsMountPort,
    RuntimeTimer, StaticHydrationStoreFactory, TokenRefreshPort, TokioRuntimeTimer,
    UpdateCheckInput, UpdateCheckPort,
};
pub use runtime::{
    project_offline_items, DriveRuntime, DriveRuntimeBuilder, DEFAULT_EVENT_CHANNEL_CAPACITY,
    DEFAULT_UNMOUNT_TIMEOUT,
};
pub use status::{
    AccountRuntimeStatus, MountStatusOutcome, RuntimeStatus, StatusBatchSnapshot,
    SyncControlOutcome, SyncRuntimeStatus,
};
