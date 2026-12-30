//! OS-neutral Outpost Drive runtime foundation (Spec #1629 / Ticket #1638 / ADR-0039).
//!
//! Houses runtime error types (`error`), typed broadcast events (`event`), OS-neutral
//! configuration and section-preserving TOML persistence (`config`), explicit host/remote
//! port seams (`ports`), the production HTTP Instance gateway (`gateway`), and the
//! fail-closed sign-out module (`logout`).
//!
//! Strictly free of OS-specific, FUSE, IPC, CLI, or desktop tray dependencies (enforced
//! via the `cargo tree` denylist in `drive/ci/10-rust-checks.sh`).

pub mod config;
pub mod error;
pub mod event;
pub mod gateway;
pub mod logout;
pub mod ports;

pub use config::{
    load_runtime_config_file, merge_runtime_config_into_toml, parse_runtime_config_toml,
    save_runtime_config_file, update_runtime_config_file, InMemoryRuntimeConfigStore,
    RuntimeCacheConfig, RuntimeConfig, RuntimeConfigStore,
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
pub use ports::{
    BoxFuture, CoreUpdateCheckAdapter, HydrationStore, HydrationStoreContext,
    HydrationStoreFactory, InstanceEventStream, InstanceGateway, InstanceSession,
    InstanceSessionContext, LocalMutationCallback, MountContext, MountedDriveSession,
    OfflineEngineContext, OnlineAccessHandle, OnlineAccessState, OsMountPort,
    StaticHydrationStoreFactory, UpdateCheckInput, UpdateCheckPort,
};
