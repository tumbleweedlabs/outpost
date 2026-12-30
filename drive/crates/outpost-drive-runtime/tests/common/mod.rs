//! Reusable pure-Rust in-memory test doubles for `outpost-drive-runtime`
//! integration tests (Spec #1629 / Tickets #1640, #1641, #1642).
//!
//! Zero wall-clock sleeps: all synchronization uses channels, `Notify`, or
//! explicit fake clocks/stats.

#![allow(dead_code, clippy::unwrap_used, clippy::expect_used)]

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use outpost_drive_core::adapter::{
    ContentStore, LocalContentStore, NoopOsSyncAdapter, OsSyncAdapter, TreeChangeBatch,
};
use outpost_drive_core::auth::OAuthTokenResponse;
use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
use outpost_drive_core::content::{
    AutoCacheCap, CacheCapSnapshot, CacheStatusSummary, Clock, EvictionReport, FilesystemStats,
    FreeUpSpaceReport, OfflineSyncReport,
};
use outpost_drive_core::http::{CapabilitiesResponse, DriveHttpClient, InstanceMeta, OAuthMeta};
use outpost_drive_core::keystore::{CredentialStore, SecretString, StoredCredentials};
use outpost_drive_core::offline::{
    ConflictResolution, ConflictResolutionOutcome, OfflineWriteEngine, ReplayReport,
    ReplayStepOutcome, TrashImpactResolution,
};
use outpost_drive_core::projection::{FileHydrationVerdict, HydrationSnapshot, MountLiveState};
use outpost_drive_core::protocol::DRIVE_PROTOCOL_REVISION;
use outpost_drive_core::revocation::TokenRefreshPort;
use outpost_drive_core::shares::{
    CreateShareLinkRequest, ShareLink, ShareLinkLifecycle, ShareLinkStatus,
};
use outpost_drive_core::sse::SseEvent;
use outpost_drive_core::storage::{AccountStorage, AvailableOfflineMark, RemoteDriveItem};
use outpost_drive_core::sync::{SseEventOutcome, SyncStepResult};
use outpost_drive_core::tree::{EffectiveTree, EffectiveTreeCache};
use outpost_drive_core::updates::{
    CompatibilityStatus, UpdateAndCompatibilityStatus, UpdateStatus, UpdateStatusKind,
};
use outpost_drive_core::DriveError;
use outpost_drive_runtime::{
    BoxFuture, HydrationStore, HydrationStoreContext, HydrationStoreFactory,
    InMemoryRuntimeConfigStore, InstanceEventStream, InstanceGateway, InstanceSession,
    InstanceSessionContext, LocalMutationCallback, MountContext, MountedDriveSession,
    OfflineEngineContext, OnlineAccessHandle, OsMountPort, Result, RuntimeConfig, RuntimeError,
    RuntimeEvent, RuntimeTimer, UpdateCheckInput, UpdateCheckPort,
};
use tokio::sync::{broadcast, mpsc, oneshot, Notify};

// ---------------------------------------------------------------------------
// 1. FakeClock & FakeFilesystemStats
// ---------------------------------------------------------------------------

/// Deterministic injectable [`Clock`] with zero wall-clock sleeps.
#[derive(Debug)]
pub struct FakeClock {
    now_unix: AtomicI64,
}

impl FakeClock {
    pub fn new(initial_unix: i64) -> Self {
        Self {
            now_unix: AtomicI64::new(initial_unix),
        }
    }

    pub fn set_unix(&self, ts: i64) {
        self.now_unix.store(ts, Ordering::SeqCst);
    }

    pub fn advance_secs(&self, delta: i64) -> i64 {
        self.now_unix.fetch_add(delta, Ordering::SeqCst) + delta
    }
}

impl Default for FakeClock {
    fn default() -> Self {
        Self::new(1_760_000_000)
    }
}

impl Clock for FakeClock {
    fn now_unix_secs(&self) -> i64 {
        self.now_unix.load(Ordering::SeqCst)
    }
}

/// Handle representing one armed timer registered with [`ManualTimer`].
pub struct ArmedTimer {
    pub duration: Duration,
    fire_tx: Option<oneshot::Sender<()>>,
    cancelled: Arc<AtomicBool>,
}

impl ArmedTimer {
    /// Returns `true` when the runtime cancelled/dropped this sleep before it fired.
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// Fires the timer immediately (returns `false` if already cancelled).
    pub fn fire(mut self) -> bool {
        self.fire_tx.take().is_some_and(|tx| tx.send(()).is_ok())
    }
}

struct TimerDropGuard {
    fired: bool,
    cancelled: Arc<AtomicBool>,
    cancelled_notify: Arc<Notify>,
}

impl Drop for TimerDropGuard {
    fn drop(&mut self) {
        if !self.fired {
            self.cancelled.store(true, Ordering::SeqCst);
            self.cancelled_notify.notify_waiters();
        }
    }
}

/// Deterministic manual [`RuntimeTimer`] for zero-wall-clock-sleep testing of
/// backoff progression, progress reset, pause/clean-pass cancellation, and daily ticks.
#[derive(Default)]
pub struct ManualTimer {
    pending: Mutex<VecDeque<ArmedTimer>>,
    recorded_durations: Mutex<Vec<Duration>>,
    armed_notify: Notify,
    cancelled_notify: Arc<Notify>,
}

impl ManualTimer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns all durations scheduled so far, in order.
    pub fn recorded_durations(&self) -> Vec<Duration> {
        self.recorded_durations.lock().unwrap().clone()
    }

    /// Takes the next armed timer whose duration matches `predicate`, waiting until
    /// one is scheduled if none matches yet.
    pub async fn take_next_matching<F>(&self, mut predicate: F) -> ArmedTimer
    where
        F: FnMut(Duration) -> bool,
    {
        loop {
            let notified = self.armed_notify.notified();
            {
                let mut guard = self.pending.lock().unwrap();
                if let Some(pos) = guard
                    .iter()
                    .position(|t| !t.is_cancelled() && predicate(t.duration))
                {
                    return guard.remove(pos).unwrap();
                }
                // Drop already-cancelled stale timers from the queue.
                guard.retain(|t| !t.is_cancelled());
            }
            notified.await;
        }
    }

    /// Takes the next non-cancelled armed timer (of any duration).
    pub async fn take_next(&self) -> ArmedTimer {
        self.take_next_matching(|_| true).await
    }

    /// Returns durations of currently active (non-cancelled) armed timers.
    pub fn active_durations(&self) -> Vec<Duration> {
        let mut guard = self.pending.lock().unwrap();
        guard.retain(|t| !t.is_cancelled());
        guard.iter().map(|t| t.duration).collect()
    }

    /// Waits until `timer` is marked cancelled by the runtime dropping its sleep future.
    pub async fn wait_cancelled(&self, timer: &ArmedTimer) {
        loop {
            let notified = self.cancelled_notify.notified();
            if timer.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

impl RuntimeTimer for ManualTimer {
    fn sleep(&self, duration: Duration) -> BoxFuture<'_, ()> {
        let (fire_tx, fire_rx) = oneshot::channel();
        let cancelled = Arc::new(AtomicBool::new(false));
        let guard_cancelled = Arc::clone(&cancelled);
        let cancelled_notify = Arc::clone(&self.cancelled_notify);

        self.recorded_durations.lock().unwrap().push(duration);
        self.pending.lock().unwrap().push_back(ArmedTimer {
            duration,
            fire_tx: Some(fire_tx),
            cancelled,
        });
        self.armed_notify.notify_waiters();

        Box::pin(async move {
            let mut drop_guard = TimerDropGuard {
                fired: false,
                cancelled: guard_cancelled,
                cancelled_notify,
            };
            let _ = fire_rx.await;
            drop_guard.fired = true;
        })
    }
}

/// Deterministic injectable [`FilesystemStats`] for cache-cap and eviction tests.
#[derive(Debug)]
pub struct FakeFilesystemStats {
    available_bytes: AtomicU64,
    fail_with: Mutex<Option<String>>,
}

impl FakeFilesystemStats {
    pub fn new(available_bytes: u64) -> Self {
        Self {
            available_bytes: AtomicU64::new(available_bytes),
            fail_with: Mutex::new(None),
        }
    }

    pub fn set_available_bytes(&self, bytes: u64) {
        self.available_bytes.store(bytes, Ordering::SeqCst);
    }

    pub fn set_error(&self, err: Option<String>) {
        *self.fail_with.lock().unwrap() = err;
    }
}

impl Default for FakeFilesystemStats {
    fn default() -> Self {
        Self::new(50 * 1024 * 1024 * 1024)
    }
}

impl FilesystemStats for FakeFilesystemStats {
    fn available_bytes(&self, path: &Path) -> outpost_drive_core::Result<u64> {
        if let Some(msg) = self.fail_with.lock().unwrap().clone() {
            return Err(DriveError::Io {
                path: path.to_path_buf(),
                source: std::io::Error::other(msg),
            });
        }
        Ok(self.available_bytes.load(Ordering::SeqCst))
    }
}

// ---------------------------------------------------------------------------
// 2. InMemoryCredentialStore
// ---------------------------------------------------------------------------

/// Thread-safe in-memory [`CredentialStore`] with optional load/delete error injection.
#[derive(Debug, Default)]
pub struct InMemoryCredentialStore {
    entries: RwLock<HashMap<AccountKey, StoredCredentials>>,
    load_error: Mutex<Option<String>>,
    delete_error: Mutex<Option<String>>,
    save_calls: AtomicUsize,
    load_calls: AtomicUsize,
    delete_calls: AtomicUsize,
}

impl InMemoryCredentialStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn seed(&self, key: &AccountKey, creds: StoredCredentials) {
        self.entries.write().unwrap().insert(key.clone(), creds);
    }

    pub fn set_load_error(&self, err: Option<String>) {
        *self.load_error.lock().unwrap() = err;
    }

    pub fn set_delete_error(&self, err: Option<String>) {
        *self.delete_error.lock().unwrap() = err;
    }

    pub fn save_calls(&self) -> usize {
        self.save_calls.load(Ordering::SeqCst)
    }

    pub fn load_calls(&self) -> usize {
        self.load_calls.load(Ordering::SeqCst)
    }

    pub fn delete_calls(&self) -> usize {
        self.delete_calls.load(Ordering::SeqCst)
    }
}

impl CredentialStore for InMemoryCredentialStore {
    fn save(&self, key: &AccountKey, creds: &StoredCredentials) -> outpost_drive_core::Result<()> {
        self.save_calls.fetch_add(1, Ordering::SeqCst);
        self.entries
            .write()
            .unwrap()
            .insert(key.clone(), creds.clone());
        Ok(())
    }

    fn load(&self, key: &AccountKey) -> outpost_drive_core::Result<Option<StoredCredentials>> {
        self.load_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(msg) = self.load_error.lock().unwrap().clone() {
            return Err(DriveError::KeystoreUnavailable { detail: msg });
        }
        Ok(self.entries.read().unwrap().get(key).cloned())
    }

    fn delete(&self, key: &AccountKey) -> outpost_drive_core::Result<()> {
        self.delete_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(msg) = self.delete_error.lock().unwrap().clone() {
            return Err(DriveError::KeystoreUnavailable { detail: msg });
        }
        self.entries.write().unwrap().remove(key);
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// 3. InMemoryUpdateCheckPort
// ---------------------------------------------------------------------------

/// Deterministic [`UpdateCheckPort`] recording inputs and notifying on calls.
pub struct InMemoryUpdateCheckPort {
    responses: Mutex<VecDeque<UpdateAndCompatibilityStatus>>,
    default_response: RwLock<UpdateAndCompatibilityStatus>,
    inputs: Mutex<Vec<UpdateCheckInput>>,
    called: Notify,
}

impl InMemoryUpdateCheckPort {
    pub fn new() -> Self {
        Self {
            responses: Mutex::new(VecDeque::new()),
            default_response: RwLock::new(default_update_status()),
            inputs: Mutex::new(Vec::new()),
            called: Notify::new(),
        }
    }

    pub fn set_default_response(&self, status: UpdateAndCompatibilityStatus) {
        *self.default_response.write().unwrap() = status;
    }

    pub fn push_response(&self, status: UpdateAndCompatibilityStatus) {
        self.responses.lock().unwrap().push_back(status);
    }

    pub fn recorded_inputs(&self) -> Vec<UpdateCheckInput> {
        self.inputs.lock().unwrap().clone()
    }

    pub async fn wait_called(&self) {
        self.called.notified().await;
    }
}

impl Default for InMemoryUpdateCheckPort {
    fn default() -> Self {
        Self::new()
    }
}

impl UpdateCheckPort for InMemoryUpdateCheckPort {
    fn check_if_due<'a>(
        &'a self,
        input: UpdateCheckInput,
    ) -> BoxFuture<'a, UpdateAndCompatibilityStatus> {
        self.inputs.lock().unwrap().push(input);
        let resp = self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| self.default_response.read().unwrap().clone());
        self.called.notify_waiters();
        Box::pin(async move { resp })
    }
}

pub fn default_update_status() -> UpdateAndCompatibilityStatus {
    UpdateAndCompatibilityStatus::from_parts(
        CompatibilityStatus::default(),
        UpdateStatus {
            state: UpdateStatusKind::UpToDate,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            latest_version: Some(env!("CARGO_PKG_VERSION").to_string()),
            release_tag: None,
            release_url: None,
            published_at: None,
            last_checked_at_unix: Some(1_760_000_000),
            next_check_after_unix: Some(1_760_086_400),
            check_enabled_locally: true,
            allowed_by_instance: Some(true),
            notice_headline: None,
            notice_detail: None,
            last_error: None,
        },
    )
}

// ---------------------------------------------------------------------------
// 4. InMemoryTokenRefreshPort
// ---------------------------------------------------------------------------

/// Scriptable [`TokenRefreshPort`] feeding the real [`outpost_drive_core::revocation::RevocationCoordinator`].
#[derive(Default)]
pub struct InMemoryTokenRefreshPort {
    responses: Mutex<VecDeque<outpost_drive_core::Result<OAuthTokenResponse>>>,
    calls: Mutex<Vec<(String, String)>>,
    gate: Mutex<Option<MountGate>>,
    called: Notify,
}

impl InMemoryTokenRefreshPort {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push_response(&self, resp: outpost_drive_core::Result<OAuthTokenResponse>) {
        self.responses.lock().unwrap().push_back(resp);
    }

    pub fn pause_next_refresh(&self) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        *self.gate.lock().unwrap() = Some(MountGate {
            entered_tx,
            release_rx,
        });
        (entered_rx, release_tx)
    }

    pub fn calls(&self) -> Vec<(String, String)> {
        self.calls.lock().unwrap().clone()
    }

    pub async fn wait_called(&self) {
        self.called.notified().await;
    }
}

impl TokenRefreshPort for InMemoryTokenRefreshPort {
    fn refresh_tokens<'a>(
        &'a self,
        refresh_token: &'a str,
        attempt_id: &'a str,
    ) -> BoxFuture<'a, outpost_drive_core::Result<OAuthTokenResponse>> {
        self.calls
            .lock()
            .unwrap()
            .push((refresh_token.to_string(), attempt_id.to_string()));
        let gate = self.gate.lock().unwrap().take();
        let next = self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| {
                Err(DriveError::ApiError {
                    status: 503,
                    code: "service_unavailable".to_string(),
                    message: "unscripted token refresh".to_string(),
                })
            });
        self.called.notify_waiters();
        Box::pin(async move {
            if let Some(gate) = gate {
                let _ = gate.entered_tx.send(());
                let _ = gate.release_rx.await;
            }
            next
        })
    }
}

// ---------------------------------------------------------------------------
// 5. InMemoryMountAdapter & InMemoryMountedSession
// ---------------------------------------------------------------------------

struct RecordingMountOsSyncAdapter {
    revocation_started: Arc<AtomicUsize>,
    reconciled_batches: Arc<Mutex<Vec<TreeChangeBatch>>>,
}

impl OsSyncAdapter for RecordingMountOsSyncAdapter {
    fn on_tree_reconciled(&self, batch: &TreeChangeBatch) -> outpost_drive_core::Result<()> {
        self.reconciled_batches.lock().unwrap().push(batch.clone());
        Ok(())
    }

    fn on_revocation_started(&self, _reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.revocation_started.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn on_account_locked(&self, _reason: Option<&str>) -> outpost_drive_core::Result<()> {
        Ok(())
    }

    fn on_account_wiped(&self, _reason: Option<&str>) -> outpost_drive_core::Result<()> {
        Ok(())
    }

    fn on_protocol_too_old(&self, _min_revision: u32) -> outpost_drive_core::Result<()> {
        Ok(())
    }
}

/// Inspectable in-memory [`MountedDriveSession`] capturing `MountContext` handles,
/// live dirty/vacated state, status overrides, and unmount invocations.
pub struct InMemoryMountedSession {
    mountpoint: PathBuf,
    pub account_key: AccountKey,
    pub storage: Arc<AccountStorage>,
    pub tree_cache: Arc<EffectiveTreeCache>,
    pub offline_engine: Arc<OfflineWriteEngine>,
    pub online_access: Arc<OnlineAccessHandle>,
    on_local_mutation: LocalMutationCallback,
    live_state: RwLock<MountLiveState>,
    mounted: AtomicBool,
    alive: AtomicBool,
    unmount_calls: AtomicUsize,
    unmount_timeouts: Mutex<Vec<Duration>>,
    fail_unmount_queue: Mutex<VecDeque<String>>,
    on_unmount_hook: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    after_unmount_gate: Mutex<Option<MountGate>>,
    revocation_started: Arc<AtomicUsize>,
    reconciled_batches: Arc<Mutex<Vec<TreeChangeBatch>>>,
}

impl InMemoryMountedSession {
    pub fn is_mounted(&self) -> bool {
        self.mounted.load(Ordering::SeqCst)
    }

    pub fn set_alive(&self, alive: bool) {
        self.alive.store(alive, Ordering::SeqCst);
    }

    pub fn unmount_calls(&self) -> usize {
        self.unmount_calls.load(Ordering::SeqCst)
    }

    pub fn unmount_timeouts(&self) -> Vec<Duration> {
        self.unmount_timeouts.lock().unwrap().clone()
    }

    pub fn revocation_started_count(&self) -> usize {
        self.revocation_started.load(Ordering::SeqCst)
    }

    pub fn fail_next_unmount(&self, message: impl Into<String>) {
        self.fail_unmount_queue
            .lock()
            .unwrap()
            .push_back(message.into());
    }

    /// Registers a one-shot callback invoked deterministically during the next
    /// `unmount()` call (simulating a late desktop write before unmount completes).
    pub fn on_next_unmount<F>(&self, f: F)
    where
        F: FnOnce() + Send + 'static,
    {
        *self.on_unmount_hook.lock().unwrap() = Some(Box::new(f));
    }

    /// Arms a deterministic barrier that pauses right after `unmount()` marks the
    /// session unmounted until the returned `oneshot::Sender<()>` is fired.
    pub fn pause_after_next_unmount(&self) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        *self.after_unmount_gate.lock().unwrap() = Some(MountGate {
            entered_tx,
            release_rx,
        });
        (entered_rx, release_tx)
    }

    pub fn trigger_local_mutation(&self) {
        (self.on_local_mutation)();
    }

    pub fn set_dirty_item(&self, item_id: impl Into<String>) {
        self.live_state
            .write()
            .unwrap()
            .active_dirty_item_ids
            .insert(item_id.into());
    }

    pub fn clear_dirty_item(&self, item_id: &str) {
        self.live_state
            .write()
            .unwrap()
            .active_dirty_item_ids
            .remove(item_id);
    }

    pub fn set_vacated_item(&self, item_id: impl Into<String>) {
        self.live_state
            .write()
            .unwrap()
            .vacated_item_ids
            .insert(item_id.into());
    }

    pub fn clear_vacated_item(&self, item_id: &str) {
        self.live_state
            .write()
            .unwrap()
            .vacated_item_ids
            .remove(item_id);
    }
}

impl MountedDriveSession for InMemoryMountedSession {
    fn mountpoint(&self) -> &Path {
        &self.mountpoint
    }

    fn os_sync_adapter(&self) -> Arc<dyn OsSyncAdapter> {
        Arc::new(RecordingMountOsSyncAdapter {
            revocation_started: Arc::clone(&self.revocation_started),
            reconciled_batches: Arc::clone(&self.reconciled_batches),
        })
    }

    fn live_state(&self) -> MountLiveState {
        self.live_state.read().unwrap().clone()
    }

    fn set_mount_status_override(&self, status: Option<&str>) {
        self.live_state.write().unwrap().mount_status_override = status.map(str::to_string);
    }

    fn is_alive(&self) -> bool {
        self.mounted.load(Ordering::SeqCst) && self.alive.load(Ordering::SeqCst)
    }

    fn unmount(&self, timeout: Duration) -> BoxFuture<'_, Result<()>> {
        self.unmount_calls.fetch_add(1, Ordering::SeqCst);
        self.unmount_timeouts.lock().unwrap().push(timeout);
        let failure = self.fail_unmount_queue.lock().unwrap().pop_front();
        let hook = self.on_unmount_hook.lock().unwrap().take();
        let gate = self.after_unmount_gate.lock().unwrap().take();
        Box::pin(async move {
            if let Some(f) = hook {
                f();
            }
            if let Some(msg) = failure {
                return Err(RuntimeError::Mount(msg));
            }
            self.mounted.store(false, Ordering::SeqCst);
            if let Some(gate) = gate {
                let _ = gate.entered_tx.send(());
                let _ = gate.release_rx.await;
            }
            Ok(())
        })
    }
}

struct MountGate {
    entered_tx: oneshot::Sender<()>,
    release_rx: oneshot::Receiver<()>,
}

/// Deterministic in-memory [`OsMountPort`] supporting mid-mount barriers, unmount
/// failure injection, and live-state manipulation with zero sleeps.
#[derive(Default)]
pub struct InMemoryMountAdapter {
    sessions: Mutex<Vec<Arc<InMemoryMountedSession>>>,
    mount_calls: AtomicUsize,
    fail_mount_queue: Mutex<VecDeque<String>>,
    fail_next_session_unmount: Mutex<VecDeque<String>>,
    next_gate: Mutex<Option<MountGate>>,
}

impl InMemoryMountAdapter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn mount_calls(&self) -> usize {
        self.mount_calls.load(Ordering::SeqCst)
    }

    pub fn fail_next_mount(&self, msg: impl Into<String>) {
        self.fail_mount_queue.lock().unwrap().push_back(msg.into());
    }

    /// Pre-arms the next created session so its first `unmount()` fails with `msg`.
    pub fn fail_next_session_unmount(&self, msg: impl Into<String>) {
        self.fail_next_session_unmount
            .lock()
            .unwrap()
            .push_back(msg.into());
    }

    /// Arms a deterministic barrier that pauses the next [`OsMountPort::mount`] call
    /// after entering `mount()` until the returned `oneshot::Sender<()>` is fired.
    pub fn pause_next_mount(&self) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        *self.next_gate.lock().unwrap() = Some(MountGate {
            entered_tx,
            release_rx,
        });
        (entered_rx, release_tx)
    }

    pub fn last_session(&self) -> Option<Arc<InMemoryMountedSession>> {
        self.sessions.lock().unwrap().last().cloned()
    }

    pub fn all_sessions(&self) -> Vec<Arc<InMemoryMountedSession>> {
        self.sessions.lock().unwrap().clone()
    }
}

impl OsMountPort for InMemoryMountAdapter {
    fn mount<'a>(
        &'a self,
        account_key: &'a AccountKey,
        mountpoint: &'a Path,
        ctx: MountContext,
    ) -> BoxFuture<'a, Result<Arc<dyn MountedDriveSession>>> {
        self.mount_calls.fetch_add(1, Ordering::SeqCst);
        let fail_msg = self.fail_mount_queue.lock().unwrap().pop_front();
        let initial_unmount_fail = self.fail_next_session_unmount.lock().unwrap().pop_front();
        let gate = self.next_gate.lock().unwrap().take();
        let mp = mountpoint.to_path_buf();
        let key = account_key.clone();
        Box::pin(async move {
            if let Some(gate) = gate {
                let _ = gate.entered_tx.send(());
                let _ = gate.release_rx.await;
            }
            if let Some(msg) = fail_msg {
                return Err(RuntimeError::Mount(msg));
            }
            let initial_override = ctx.initial_paused.then(|| "paused".to_string());
            let mut fail_unmount_queue = VecDeque::new();
            if let Some(um_fail) = initial_unmount_fail {
                fail_unmount_queue.push_back(um_fail);
            }
            let session = Arc::new(InMemoryMountedSession {
                mountpoint: mp,
                account_key: key,
                storage: ctx.storage,
                tree_cache: ctx.tree_cache,
                offline_engine: ctx.offline_engine,
                online_access: ctx.online_access,
                on_local_mutation: ctx.on_local_mutation,
                live_state: RwLock::new(MountLiveState {
                    mount_status_override: initial_override,
                    ..MountLiveState::default()
                }),
                mounted: AtomicBool::new(true),
                alive: AtomicBool::new(true),
                unmount_calls: AtomicUsize::new(0),
                unmount_timeouts: Mutex::new(Vec::new()),
                fail_unmount_queue: Mutex::new(fail_unmount_queue),
                on_unmount_hook: Mutex::new(None),
                after_unmount_gate: Mutex::new(None),
                revocation_started: Arc::new(AtomicUsize::new(0)),
                reconciled_batches: Arc::new(Mutex::new(Vec::new())),
            });
            self.sessions.lock().unwrap().push(Arc::clone(&session));
            let dyn_session: Arc<dyn MountedDriveSession> = session;
            Ok(dyn_session)
        })
    }
}

// ---------------------------------------------------------------------------
// 6. InMemoryHydrationStore & InMemoryHydrationStoreFactory
// ---------------------------------------------------------------------------

/// Deterministic in-memory [`HydrationStore`] backed by real [`AccountStorage`]
/// and [`LocalContentStore`] on `TempDir` for revocation purges.
pub struct InMemoryHydrationStore {
    storage: Arc<AccountStorage>,
    content_store: Arc<dyn ContentStore>,
    verdicts: RwLock<HashMap<String, FileHydrationVerdict>>,
    cap: RwLock<AutoCacheCap>,
    clock: Arc<dyn Clock>,
    fs_stats: Arc<dyn FilesystemStats>,
    auto_cache_bytes: AtomicU64,
    available_offline_bytes: AtomicU64,
    sync_now_reports: Mutex<VecDeque<Result<OfflineSyncReport>>>,
    sync_now_calls: Mutex<Vec<Option<String>>>,
    reconcile_calls: AtomicUsize,
    reconcile_done: Notify,
    invalidate_calls: AtomicUsize,
    load_snapshot_calls: AtomicUsize,
    snapshot_error: Mutex<Option<String>>,
    set_cap_calls: Mutex<Vec<AutoCacheCap>>,
    evict_calls: AtomicUsize,
}

impl InMemoryHydrationStore {
    pub fn new(
        storage: Arc<AccountStorage>,
        cap: AutoCacheCap,
        clock: Arc<dyn Clock>,
        fs_stats: Arc<dyn FilesystemStats>,
    ) -> Self {
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(storage.paths().clone()));
        Self {
            storage,
            content_store,
            verdicts: RwLock::new(HashMap::new()),
            cap: RwLock::new(cap),
            clock,
            fs_stats,
            auto_cache_bytes: AtomicU64::new(0),
            available_offline_bytes: AtomicU64::new(0),
            sync_now_reports: Mutex::new(VecDeque::new()),
            sync_now_calls: Mutex::new(Vec::new()),
            reconcile_calls: AtomicUsize::new(0),
            reconcile_done: Notify::new(),
            invalidate_calls: AtomicUsize::new(0),
            load_snapshot_calls: AtomicUsize::new(0),
            snapshot_error: Mutex::new(None),
            set_cap_calls: Mutex::new(Vec::new()),
            evict_calls: AtomicUsize::new(0),
        }
    }

    pub fn set_verdict(&self, item_id: impl Into<String>, verdict: FileHydrationVerdict) {
        self.verdicts
            .write()
            .unwrap()
            .insert(item_id.into(), verdict);
    }

    pub fn set_snapshot_error(&self, err: Option<String>) {
        *self.snapshot_error.lock().unwrap() = err;
    }

    pub fn push_sync_now_result(&self, res: Result<OfflineSyncReport>) {
        self.sync_now_reports.lock().unwrap().push_back(res);
    }

    pub fn sync_now_calls(&self) -> Vec<Option<String>> {
        self.sync_now_calls.lock().unwrap().clone()
    }

    pub fn reconcile_calls(&self) -> usize {
        self.reconcile_calls.load(Ordering::SeqCst)
    }

    pub async fn wait_reconcile_called(&self) {
        self.reconcile_done.notified().await;
    }

    pub fn invalidate_calls(&self) -> usize {
        self.invalidate_calls.load(Ordering::SeqCst)
    }

    pub fn load_snapshot_calls(&self) -> usize {
        self.load_snapshot_calls.load(Ordering::SeqCst)
    }

    pub fn set_cap_calls(&self) -> Vec<AutoCacheCap> {
        self.set_cap_calls.lock().unwrap().clone()
    }

    pub fn evict_calls(&self) -> usize {
        self.evict_calls.load(Ordering::SeqCst)
    }

    pub fn set_auto_cache_bytes(&self, bytes: u64) {
        self.auto_cache_bytes.store(bytes, Ordering::SeqCst);
    }

    pub fn set_available_offline_bytes(&self, bytes: u64) {
        self.available_offline_bytes.store(bytes, Ordering::SeqCst);
    }
}

impl HydrationStore for InMemoryHydrationStore {
    fn mark_available_offline(&self, item_id: &str) -> Result<AvailableOfflineMark> {
        let item = self
            .storage
            .get_remote_item(item_id)?
            .ok_or_else(|| RuntimeError::NotFound(format!("Drive item not found: {item_id}")))?;
        let mark = AvailableOfflineMark {
            item_id: item.id,
            recursive: item.kind == "folder",
            marked_at: self.clock.now_unix_secs(),
            synced_write_etag: item.write_etag,
            synced_content_sha256: item.content_sha256,
        };
        outpost_drive_core::storage::test_support::set_available_offline_mark(
            &self.storage,
            &mark,
        )?;
        Ok(mark)
    }

    fn mark_available_offline_by_path(&self, rel_path: &str) -> Result<AvailableOfflineMark> {
        let item = self
            .storage
            .get_remote_item_by_path(rel_path)?
            .ok_or_else(|| RuntimeError::NotFound(format!("Drive item not found: {rel_path}")))?;
        self.mark_available_offline(&item.id)
    }

    fn free_up_space_item(&self, item_id: &str) -> Result<FreeUpSpaceReport> {
        self.verdicts.write().unwrap().remove(item_id);
        Ok(FreeUpSpaceReport::default())
    }

    fn free_up_space_path(&self, rel_path: &str) -> Result<FreeUpSpaceReport> {
        if let Some(item) = self.storage.get_remote_item_by_path(rel_path)? {
            self.verdicts.write().unwrap().remove(&item.id);
        }
        Ok(FreeUpSpaceReport::default())
    }

    fn free_up_space_global(&self) -> Result<FreeUpSpaceReport> {
        let freed = self.auto_cache_bytes.swap(0, Ordering::SeqCst);
        self.verdicts
            .write()
            .unwrap()
            .retain(|_, v| v.offline_hydrated);
        Ok(FreeUpSpaceReport {
            freed_auto_cache_bytes: freed,
            ..FreeUpSpaceReport::default()
        })
    }

    fn reconcile_available_offline<'a>(
        &'a self,
        _access_token: &'a str,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>> {
        self.reconcile_calls.fetch_add(1, Ordering::SeqCst);
        self.reconcile_done.notify_waiters();
        Box::pin(async { Ok(OfflineSyncReport::default()) })
    }

    fn reconcile_after_tree_sync<'a>(
        &'a self,
        _access_token: &'a str,
        _batch: &'a TreeChangeBatch,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>> {
        self.reconcile_calls.fetch_add(1, Ordering::SeqCst);
        self.reconcile_done.notify_waiters();
        Box::pin(async { Ok(OfflineSyncReport::default()) })
    }

    fn sync_now<'a>(
        &'a self,
        _access_token: &'a str,
        priority_path: Option<&'a str>,
    ) -> BoxFuture<'a, Result<OfflineSyncReport>> {
        self.sync_now_calls
            .lock()
            .unwrap()
            .push(priority_path.map(str::to_string));
        let next = self
            .sync_now_reports
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(OfflineSyncReport::default()));
        Box::pin(async move { next })
    }

    fn cache_status(&self) -> Result<CacheStatusSummary> {
        let cap = *self.cap.read().unwrap();
        let free = self
            .fs_stats
            .available_bytes(&self.storage.paths().blocks_dir)
            .unwrap_or(0);
        let current = self.auto_cache_bytes.load(Ordering::SeqCst);
        let now = self.clock.now_unix_secs();
        let snap = outpost_drive_core::content::compute_cache_cap(
            free,
            current,
            cap,
            outpost_drive_core::content::FREE_DISK_FLOOR_BYTES,
            now,
        );
        let offline_items_count = self.storage.list_available_offline_marks()?.len();
        Ok(CacheStatusSummary {
            computed_at: now,
            configured_cap: cap,
            auto_cache_bytes: current,
            available_offline_bytes: self.available_offline_bytes.load(Ordering::SeqCst),
            effective_cap_bytes: snap.effective_cap_bytes,
            raw_cap_bytes: snap.raw_cap_bytes,
            filesystem_free_bytes: snap.filesystem_free_bytes,
            auto_cache_paused: snap.auto_cache_paused,
            offline_items_count,
        })
    }

    fn set_cap(&self, cap: AutoCacheCap) -> Result<(CacheCapSnapshot, EvictionReport)> {
        cap.validate()?;
        *self.cap.write().unwrap() = cap;
        self.set_cap_calls.lock().unwrap().push(cap);
        let report = self.evict_auto_cache()?;
        Ok((report.cap_snapshot, report))
    }

    fn evict_auto_cache(&self) -> Result<EvictionReport> {
        self.evict_calls.fetch_add(1, Ordering::SeqCst);
        let cap = *self.cap.read().unwrap();
        let free = self
            .fs_stats
            .available_bytes(&self.storage.paths().blocks_dir)
            .unwrap_or(0);
        let current = self.auto_cache_bytes.load(Ordering::SeqCst);
        let now = self.clock.now_unix_secs();
        let snap = outpost_drive_core::content::compute_cache_cap(
            free,
            current,
            cap,
            outpost_drive_core::content::FREE_DISK_FLOOR_BYTES,
            now,
        );
        let evicted = current.saturating_sub(snap.effective_cap_bytes);
        let remaining = current.saturating_sub(evicted);
        self.auto_cache_bytes.store(remaining, Ordering::SeqCst);
        Ok(EvictionReport {
            cap_snapshot: snap,
            evicted_blocks: usize::from(evicted > 0),
            evicted_bytes: evicted,
            remaining_auto_cache_bytes: remaining,
        })
    }

    fn load_hydration_snapshot(&self, _tree: &EffectiveTree) -> Result<HydrationSnapshot> {
        self.load_snapshot_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(msg) = self.snapshot_error.lock().unwrap().clone() {
            return Err(RuntimeError::Config(msg));
        }
        Ok(HydrationSnapshot::from_map(
            self.verdicts.read().unwrap().clone(),
        ))
    }

    fn invalidate_hydration_snapshot(&self) {
        self.invalidate_calls.fetch_add(1, Ordering::SeqCst);
    }

    fn content_store(&self) -> Arc<dyn ContentStore> {
        Arc::clone(&self.content_store)
    }
}

struct SharedInMemoryHydrationEntry {
    store: Arc<InMemoryHydrationStore>,
    ca_cert_path: Option<PathBuf>,
}

/// Reusable [`HydrationStoreFactory`] caching one [`InMemoryHydrationStore`] per account.
///
/// Mirrors [`LinuxContentCacheFactory::open`] by failing closed if an account already
/// has an open hydration store backed by a different `Arc<AccountStorage>` or
/// `ca_cert_path` unless `drop_account()` was called first.
pub struct InMemoryHydrationStoreFactory {
    stores: Mutex<HashMap<AccountKey, SharedInMemoryHydrationEntry>>,
    dropped_accounts: Mutex<Vec<AccountKey>>,
    clock: Arc<dyn Clock>,
    fs_stats: Arc<dyn FilesystemStats>,
}

impl InMemoryHydrationStoreFactory {
    pub fn new(clock: Arc<dyn Clock>, fs_stats: Arc<dyn FilesystemStats>) -> Self {
        Self {
            stores: Mutex::new(HashMap::new()),
            dropped_accounts: Mutex::new(Vec::new()),
            clock,
            fs_stats,
        }
    }

    pub fn store_for(&self, key: &AccountKey) -> Option<Arc<InMemoryHydrationStore>> {
        self.stores
            .lock()
            .unwrap()
            .get(key)
            .map(|e| Arc::clone(&e.store))
    }

    pub fn dropped_accounts(&self) -> Vec<AccountKey> {
        self.dropped_accounts.lock().unwrap().clone()
    }
}

impl HydrationStoreFactory for InMemoryHydrationStoreFactory {
    fn open(&self, ctx: &HydrationStoreContext) -> Result<Arc<dyn HydrationStore>> {
        let mut guard = self.stores.lock().unwrap();
        if let Some(existing) = guard.get(&ctx.account_key) {
            if !Arc::ptr_eq(&existing.store.storage, &ctx.storage) {
                return Err(RuntimeError::Config(format!(
                    "InMemoryHydrationStore already open for account {} with a different AccountStorage; call drop_account() before reopening",
                    ctx.account_key.storage_id()
                )));
            }
            if existing.ca_cert_path != ctx.ca_cert_path {
                return Err(RuntimeError::Config(format!(
                    "InMemoryHydrationStore already open for account {} with a different ca_cert_path; call drop_account() before reopening",
                    ctx.account_key.storage_id()
                )));
            }
            let store = Arc::clone(&existing.store);
            let dyn_store: Arc<dyn HydrationStore> = store;
            return Ok(dyn_store);
        }

        let store = Arc::new(InMemoryHydrationStore::new(
            Arc::clone(&ctx.storage),
            ctx.cache_config.cap,
            Arc::clone(&self.clock),
            Arc::clone(&self.fs_stats),
        ));
        guard.insert(
            ctx.account_key.clone(),
            SharedInMemoryHydrationEntry {
                store: Arc::clone(&store),
                ca_cert_path: ctx.ca_cert_path.clone(),
            },
        );
        let dyn_store: Arc<dyn HydrationStore> = store;
        Ok(dyn_store)
    }

    fn drop_account(&self, account_key: &AccountKey) {
        self.stores.lock().unwrap().remove(account_key);
        self.dropped_accounts
            .lock()
            .unwrap()
            .push(account_key.clone());
    }
}

// ---------------------------------------------------------------------------
// 7. InMemoryInstanceGateway, InMemoryInstanceSession & InMemoryEventStream
// ---------------------------------------------------------------------------

/// Channel-backed [`InstanceEventStream`] with zero wall-clock sleeps and an explicit
/// poll counter/notifier so tests can wait deterministically until a delivered event has
/// been fully processed by the supervisor loop.
pub struct InMemoryEventStream {
    latest_seq: Option<i64>,
    rx: mpsc::UnboundedReceiver<Result<SseEvent>>,
    poll_count: Arc<AtomicUsize>,
    polled: Arc<Notify>,
}

/// Companion observer for [`InMemoryEventStream`] tracking `next_event()` polls.
#[derive(Clone)]
pub struct EventStreamObserver {
    poll_count: Arc<AtomicUsize>,
    polled: Arc<Notify>,
}

impl EventStreamObserver {
    pub fn poll_count(&self) -> usize {
        self.poll_count.load(Ordering::SeqCst)
    }

    /// Waits until `next_event()` has been entered at least `target` times.
    pub async fn wait_polls(&self, target: usize) {
        loop {
            let notified = self.polled.notified();
            if self.poll_count.load(Ordering::SeqCst) >= target {
                return;
            }
            notified.await;
        }
    }
}

impl InMemoryEventStream {
    pub fn channel(latest_seq: Option<i64>) -> (mpsc::UnboundedSender<Result<SseEvent>>, Self) {
        let (tx, _obs, stream) = Self::channel_with_observer(latest_seq);
        (tx, stream)
    }

    pub fn channel_with_observer(
        latest_seq: Option<i64>,
    ) -> (
        mpsc::UnboundedSender<Result<SseEvent>>,
        EventStreamObserver,
        Self,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        let poll_count = Arc::new(AtomicUsize::new(0));
        let polled = Arc::new(Notify::new());
        let observer = EventStreamObserver {
            poll_count: Arc::clone(&poll_count),
            polled: Arc::clone(&polled),
        };
        (
            tx,
            observer,
            Self {
                latest_seq,
                rx,
                poll_count,
                polled,
            },
        )
    }
}

impl InstanceEventStream for InMemoryEventStream {
    fn latest_seq(&self) -> Option<i64> {
        self.latest_seq
    }

    fn next_event(&mut self) -> BoxFuture<'_, Result<Option<SseEvent>>> {
        self.poll_count.fetch_add(1, Ordering::SeqCst);
        self.polled.notify_waiters();
        Box::pin(async move {
            match self.rx.recv().await {
                Some(Ok(ev)) => Ok(Some(ev)),
                Some(Err(err)) => Err(err),
                None => Ok(None),
            }
        })
    }
}

struct ReplayGate {
    entered_tx: oneshot::Sender<()>,
    release_rx: oneshot::Receiver<()>,
    aborted_tx: oneshot::Sender<()>,
}

struct AbortDetector {
    completed: bool,
    aborted_tx: Option<oneshot::Sender<()>>,
}

impl Drop for AbortDetector {
    fn drop(&mut self) {
        if !self.completed {
            if let Some(tx) = self.aborted_tx.take() {
                let _ = tx.send(());
            }
        }
    }
}

/// Scriptable in-memory [`InstanceSession`] sharing the runtime-owned
/// `Arc<OfflineWriteEngine>` and [`InMemoryTokenRefreshPort`].
pub struct InMemoryInstanceSession {
    pub account_key: AccountKey,
    pub storage: Arc<AccountStorage>,
    pub offline_engine: Arc<OfflineWriteEngine>,
    token_refresh: Arc<InMemoryTokenRefreshPort>,
    hold_unscripted_sse: Arc<AtomicBool>,
    sync_results: Mutex<VecDeque<Result<SyncStepResult>>>,
    sync_gate: Mutex<Option<MountGate>>,
    replay_results: Mutex<VecDeque<Result<ReplayReport>>>,
    replay_gate: Mutex<Option<ReplayGate>>,
    sse_streams: Mutex<VecDeque<Result<Box<dyn InstanceEventStream>>>>,
    meta_results: Mutex<VecDeque<Result<InstanceMeta>>>,
    capabilities_results: Mutex<VecDeque<Result<CapabilitiesResponse>>>,
    shares: Mutex<Vec<ShareLink>>,
    revoked_tokens: Mutex<Vec<String>>,
    revoke_token_gate: Mutex<Option<MountGate>>,
    sync_calls: AtomicUsize,
    replay_calls: AtomicUsize,
    open_sse_calls: AtomicUsize,
    sync_and_open_sse_calls: AtomicUsize,
    sse_connected: Notify,
    replay_done: Notify,
    meta: RwLock<InstanceMeta>,
    capabilities: RwLock<CapabilitiesResponse>,
}

impl InMemoryInstanceSession {
    pub fn token_refresh(&self) -> &Arc<InMemoryTokenRefreshPort> {
        &self.token_refresh
    }

    pub fn push_sync_result(&self, res: Result<SyncStepResult>) {
        self.sync_results.lock().unwrap().push_back(res);
    }

    pub fn pause_next_sync_delta(&self) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        *self.sync_gate.lock().unwrap() = Some(MountGate {
            entered_tx,
            release_rx,
        });
        (entered_rx, release_tx)
    }

    pub fn push_replay_result(&self, res: Result<ReplayReport>) {
        self.replay_results.lock().unwrap().push_back(res);
    }

    /// Pauses the next `replay_all` call and signals `aborted_rx` immediately if the
    /// future is dropped/aborted before `release_tx` completes it.
    pub fn pause_next_replay(
        &self,
    ) -> (
        oneshot::Receiver<()>,
        oneshot::Sender<()>,
        oneshot::Receiver<()>,
    ) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let (aborted_tx, aborted_rx) = oneshot::channel();
        *self.replay_gate.lock().unwrap() = Some(ReplayGate {
            entered_tx,
            release_rx,
            aborted_tx,
        });
        (entered_rx, release_tx, aborted_rx)
    }

    pub fn push_sse_stream(&self, stream: Box<dyn InstanceEventStream>) {
        self.sse_streams.lock().unwrap().push_back(Ok(stream));
    }

    pub fn push_sse_error(&self, err: RuntimeError) {
        self.sse_streams.lock().unwrap().push_back(Err(err));
    }

    pub fn set_meta(&self, meta: InstanceMeta) {
        *self.meta.write().unwrap() = meta;
    }

    pub fn push_meta_result(&self, res: Result<InstanceMeta>) {
        self.meta_results.lock().unwrap().push_back(res);
    }

    pub fn push_capabilities_result(&self, res: Result<CapabilitiesResponse>) {
        self.capabilities_results.lock().unwrap().push_back(res);
    }

    pub fn sync_calls(&self) -> usize {
        self.sync_calls.load(Ordering::SeqCst)
    }

    pub fn replay_calls(&self) -> usize {
        self.replay_calls.load(Ordering::SeqCst)
    }

    pub fn open_sse_calls(&self) -> usize {
        self.open_sse_calls.load(Ordering::SeqCst)
    }

    pub fn sync_and_open_sse_calls(&self) -> usize {
        self.sync_and_open_sse_calls.load(Ordering::SeqCst)
    }

    pub async fn wait_sse_connected(&self) {
        self.sse_connected.notified().await;
    }

    pub async fn wait_replay_done(&self) {
        self.replay_done.notified().await;
    }

    pub fn revoked_tokens(&self) -> Vec<String> {
        self.revoked_tokens.lock().unwrap().clone()
    }

    pub fn pause_next_revoke_token(&self) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        *self.revoke_token_gate.lock().unwrap() = Some(MountGate {
            entered_tx,
            release_rx,
        });
        (entered_rx, release_tx)
    }
}

impl InstanceSession for InMemoryInstanceSession {
    fn sync_delta_or_recover<'a>(
        &'a self,
        _access_token: &'a str,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> BoxFuture<'a, Result<SyncStepResult>> {
        self.sync_calls.fetch_add(1, Ordering::SeqCst);
        let gate = self.sync_gate.lock().unwrap().take();
        let next = self
            .sync_results
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| {
                Ok(SyncStepResult::Delta(TreeChangeBatch {
                    upserted: Vec::new(),
                    removed: Vec::new(),
                    cursor_seq: self.storage.sync_state().map(|s| s.cursor_seq).unwrap_or(0),
                    full_snapshot: false,
                }))
            });
        Box::pin(async move {
            if let Some(gate) = gate {
                let _ = gate.entered_tx.send(());
                let _ = gate.release_rx.await;
            }
            let step = next?;
            match step {
                SyncStepResult::Delta(ref batch)
                | SyncStepResult::InitialSnapshot(ref batch)
                | SyncStepResult::RecoveredFromCursorExpired { ref batch, .. } => {
                    let _ = os_adapter.on_tree_reconciled(batch);
                }
            }
            Ok(step)
        })
    }

    fn open_events_stream<'a>(
        &'a self,
        _access_token: &'a str,
        _last_event_id: Option<i64>,
    ) -> BoxFuture<'a, Result<Box<dyn InstanceEventStream>>> {
        let next = self.sse_streams.lock().unwrap().pop_front();
        let hold = self.hold_unscripted_sse.load(Ordering::SeqCst);
        Box::pin(async move {
            match next {
                Some(res) => {
                    self.open_sse_calls.fetch_add(1, Ordering::SeqCst);
                    let stream = res?;
                    self.sse_connected.notify_waiters();
                    Ok(stream)
                }
                None if hold => std::future::pending().await,
                None => {
                    self.open_sse_calls.fetch_add(1, Ordering::SeqCst);
                    let (_tx, stream) = InMemoryEventStream::channel(None);
                    let boxed: Box<dyn InstanceEventStream> = Box::new(stream);
                    self.sse_connected.notify_waiters();
                    Ok(boxed)
                }
            }
        })
    }

    fn sync_and_open_sse<'a>(
        &'a self,
        access_token: &'a str,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> BoxFuture<'a, Result<(SyncStepResult, Box<dyn InstanceEventStream>)>> {
        let has_scripted_sse = !self.sse_streams.lock().unwrap().is_empty();
        let has_scripted_sync = !self.sync_results.lock().unwrap().is_empty();
        let hold = self.hold_unscripted_sse.load(Ordering::SeqCst)
            && !has_scripted_sse
            && !has_scripted_sync;
        Box::pin(async move {
            if hold {
                std::future::pending::<()>().await;
            }
            self.sync_and_open_sse_calls.fetch_add(1, Ordering::SeqCst);
            let step = self.sync_delta_or_recover(access_token, os_adapter).await?;
            let stream = self.open_events_stream(access_token, None).await?;
            Ok((step, stream))
        })
    }

    fn apply_sse_event<'a>(
        &'a self,
        _access_token: &'a str,
        event: SseEvent,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> BoxFuture<'a, Result<SseEventOutcome>> {
        Box::pin(async move {
            match event {
                SseEvent::AuthRevoked(ev) => Ok(SseEventOutcome::AuthRevoked { reason: ev.reason }),
                SseEvent::AuthExpired(ev) => Ok(SseEventOutcome::AuthExpired { reason: ev.reason }),
                SseEvent::ItemChanged(ev) => {
                    let batch = TreeChangeBatch {
                        upserted: Vec::new(),
                        removed: Vec::new(),
                        cursor_seq: ev.seq,
                        full_snapshot: false,
                    };
                    let _ = os_adapter.on_tree_reconciled(&batch);
                    Ok(SseEventOutcome::Applied(batch))
                }
                other => Ok(SseEventOutcome::Operational(other)),
            }
        })
    }

    fn replay_all<'a>(&'a self, _access_token: &'a str) -> BoxFuture<'a, Result<ReplayReport>> {
        self.replay_calls.fetch_add(1, Ordering::SeqCst);
        let gate = self.replay_gate.lock().unwrap().take();
        let next = self
            .replay_results
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(ReplayReport::default()));
        Box::pin(async move {
            if let Some(gate) = gate {
                let mut detector = AbortDetector {
                    completed: false,
                    aborted_tx: Some(gate.aborted_tx),
                };
                let _ = gate.entered_tx.send(());
                let _ = gate.release_rx.await;
                detector.completed = true;
            }
            self.replay_done.notify_waiters();
            next
        })
    }

    fn resolve_conflict<'a>(
        &'a self,
        access_token: &'a str,
        conflict_id: &'a str,
        resolution: ConflictResolution,
    ) -> BoxFuture<'a, Result<ConflictResolutionOutcome>> {
        Box::pin(async move {
            Ok(self
                .offline_engine
                .resolve_conflict(access_token, conflict_id, resolution)
                .await?)
        })
    }

    fn resolve_trash_impact<'a>(
        &'a self,
        access_token: &'a str,
        conflict_id: &'a str,
        resolution: TrashImpactResolution,
    ) -> BoxFuture<'a, Result<ReplayStepOutcome>> {
        Box::pin(async move {
            Ok(self
                .offline_engine
                .resolve_trash_impact(access_token, conflict_id, resolution)
                .await?)
        })
    }

    fn list_shares<'a>(
        &'a self,
        _access_token: &'a str,
        lifecycle: ShareLinkLifecycle,
    ) -> BoxFuture<'a, Result<Vec<ShareLink>>> {
        let shares = self
            .shares
            .lock()
            .unwrap()
            .iter()
            .filter(|s| match lifecycle {
                ShareLinkLifecycle::Current => s.status == ShareLinkStatus::Active,
                ShareLinkLifecycle::Archived => s.status != ShareLinkStatus::Active,
            })
            .cloned()
            .collect();
        Box::pin(async move { Ok(shares) })
    }

    fn create_share<'a>(
        &'a self,
        _access_token: &'a str,
        req: &'a CreateShareLinkRequest,
    ) -> BoxFuture<'a, Result<ShareLink>> {
        let mut shares = self.shares.lock().unwrap();
        let id = format!("shr_{}", shares.len() + 1);
        let link = ShareLink {
            id: id.clone(),
            item_id: req.item_id.clone(),
            item_name: None,
            item_kind: None,
            item_path: None,
            label: req.label.clone().unwrap_or_default(),
            permission: "read".to_string(),
            status: ShareLinkStatus::Active,
            url: Some(format!("/s/{id}")),
            can_copy: true,
            password_protected: req.password.is_some(),
            can_reveal_password: false,
            last_accessed_at: None,
            expires_at: req.expires_at.clone(),
            revoked_at: None,
            revoked_reason: None,
            view_count: 0,
            download_count: 0,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
        };
        shares.push(link.clone());
        Box::pin(async move { Ok(link) })
    }

    fn revoke_share<'a>(
        &'a self,
        _access_token: &'a str,
        share_id: &'a str,
    ) -> BoxFuture<'a, Result<()>> {
        let mut shares = self.shares.lock().unwrap();
        let Some(link) = shares.iter_mut().find(|s| s.id == share_id) else {
            let missing = share_id.to_string();
            return Box::pin(async move {
                Err(RuntimeError::NotFound(format!(
                    "share link not found: {missing}"
                )))
            });
        };
        link.status = ShareLinkStatus::Revoked;
        link.can_copy = false;
        Box::pin(async { Ok(()) })
    }

    fn copyable_share_url(&self, link: &ShareLink) -> Option<String> {
        if !link.can_copy {
            return None;
        }
        link.url
            .as_deref()
            .map(|rel| format!("{}{}", self.account_key.instance_url, rel))
    }

    fn token_refresh_port(&self) -> Arc<dyn TokenRefreshPort> {
        Arc::clone(&self.token_refresh) as Arc<dyn TokenRefreshPort>
    }

    fn revoke_token<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<()>> {
        self.revoked_tokens.lock().unwrap().push(token.to_string());
        let gate = self.revoke_token_gate.lock().unwrap().take();
        Box::pin(async move {
            if let Some(gate) = gate {
                let _ = gate.entered_tx.send(());
                let _ = gate.release_rx.await;
            }
            Ok(())
        })
    }

    fn get_instance_meta(&self) -> BoxFuture<'_, Result<InstanceMeta>> {
        let next = self
            .meta_results
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(self.meta.read().unwrap().clone()));
        Box::pin(async move { next })
    }

    fn get_capabilities<'a>(
        &'a self,
        _access_token: &'a str,
    ) -> BoxFuture<'a, Result<CapabilitiesResponse>> {
        let next = self
            .capabilities_results
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(self.capabilities.read().unwrap().clone()));
        Box::pin(async move { next })
    }
}

/// Pure-Rust in-memory [`InstanceGateway`] creating real runtime-owned
/// [`OfflineWriteEngine`] instances and inspectable [`InMemoryInstanceSession`]s.
pub struct InMemoryInstanceGateway {
    token_refresh: Arc<InMemoryTokenRefreshPort>,
    hold_unscripted_sse: Arc<AtomicBool>,
    sessions: Mutex<HashMap<AccountKey, Arc<InMemoryInstanceSession>>>,
    created_engines: Mutex<Vec<Arc<OfflineWriteEngine>>>,
    preseeded_sse_streams: Mutex<VecDeque<Result<Box<dyn InstanceEventStream>>>>,
    preseeded_sync_results: Mutex<VecDeque<Result<SyncStepResult>>>,
    preseeded_meta_results: Mutex<VecDeque<Result<InstanceMeta>>>,
}

impl InMemoryInstanceGateway {
    pub fn new(token_refresh: Arc<InMemoryTokenRefreshPort>) -> Self {
        Self {
            token_refresh,
            hold_unscripted_sse: Arc::new(AtomicBool::new(false)),
            sessions: Mutex::new(HashMap::new()),
            created_engines: Mutex::new(Vec::new()),
            preseeded_sse_streams: Mutex::new(VecDeque::new()),
            preseeded_sync_results: Mutex::new(VecDeque::new()),
            preseeded_meta_results: Mutex::new(VecDeque::new()),
        }
    }

    /// When enabled, unscripted `sync_and_open_sse` and `open_events_stream` calls
    /// stay pending instead of returning an immediately-EOF stream.
    pub fn set_hold_unscripted_sse(&self, hold: bool) {
        self.hold_unscripted_sse.store(hold, Ordering::SeqCst);
    }

    /// Pre-queues an SSE stream onto the next session opened by `open_session`.
    pub fn preseed_sse_stream(&self, stream: Box<dyn InstanceEventStream>) {
        self.preseeded_sse_streams
            .lock()
            .unwrap()
            .push_back(Ok(stream));
    }

    /// Pre-queues an SSE open error onto the next session opened by `open_session`.
    pub fn preseed_sse_error(&self, err: RuntimeError) {
        self.preseeded_sse_streams
            .lock()
            .unwrap()
            .push_back(Err(err));
    }

    /// Pre-queues a sync result onto the next session opened by `open_session`.
    pub fn preseed_sync_result(&self, res: Result<SyncStepResult>) {
        self.preseeded_sync_results.lock().unwrap().push_back(res);
    }

    /// Pre-queues a `get_instance_meta` result onto the next session opened by `open_session`.
    pub fn preseed_meta_result(&self, res: Result<InstanceMeta>) {
        self.preseeded_meta_results.lock().unwrap().push_back(res);
    }

    pub fn session_for(&self, key: &AccountKey) -> Option<Arc<InMemoryInstanceSession>> {
        self.sessions.lock().unwrap().get(key).cloned()
    }

    pub fn created_engines(&self) -> Vec<Arc<OfflineWriteEngine>> {
        self.created_engines.lock().unwrap().clone()
    }
}

impl Default for InMemoryInstanceGateway {
    fn default() -> Self {
        Self::new(Arc::new(InMemoryTokenRefreshPort::new()))
    }
}

impl InstanceGateway for InMemoryInstanceGateway {
    fn create_offline_engine(&self, ctx: OfflineEngineContext) -> Result<Arc<OfflineWriteEngine>> {
        let client = DriveHttpClient::new(DriveClientConfig::new(ctx.account_key.instance_url))?;
        let engine = Arc::new(OfflineWriteEngine::with_clock(
            client,
            ctx.storage,
            ctx.content_store,
            ctx.replay_config,
            ctx.clock,
        ));
        self.created_engines
            .lock()
            .unwrap()
            .push(Arc::clone(&engine));
        Ok(engine)
    }

    fn open_session(&self, ctx: InstanceSessionContext) -> Result<Arc<dyn InstanceSession>> {
        let preseeded_sse = std::mem::take(&mut *self.preseeded_sse_streams.lock().unwrap());
        let preseeded_sync = std::mem::take(&mut *self.preseeded_sync_results.lock().unwrap());
        let preseeded_meta = std::mem::take(&mut *self.preseeded_meta_results.lock().unwrap());
        let session = Arc::new(InMemoryInstanceSession {
            account_key: ctx.account_key.clone(),
            storage: ctx.storage,
            offline_engine: ctx.offline_engine,
            token_refresh: Arc::clone(&self.token_refresh),
            hold_unscripted_sse: Arc::clone(&self.hold_unscripted_sse),
            sync_results: Mutex::new(preseeded_sync),
            sync_gate: Mutex::new(None),
            replay_results: Mutex::new(VecDeque::new()),
            replay_gate: Mutex::new(None),
            sse_streams: Mutex::new(preseeded_sse),
            meta_results: Mutex::new(preseeded_meta),
            capabilities_results: Mutex::new(VecDeque::new()),
            shares: Mutex::new(Vec::new()),
            revoked_tokens: Mutex::new(Vec::new()),
            revoke_token_gate: Mutex::new(None),
            sync_calls: AtomicUsize::new(0),
            replay_calls: AtomicUsize::new(0),
            open_sse_calls: AtomicUsize::new(0),
            sync_and_open_sse_calls: AtomicUsize::new(0),
            sse_connected: Notify::new(),
            replay_done: Notify::new(),
            meta: RwLock::new(InstanceMeta {
                instance_name: "Test Instance".to_string(),
                server_version: "1.0.0".to_string(),
                api_version: "1".to_string(),
                drive_protocol_revision: DRIVE_PROTOCOL_REVISION,
                min_drive_protocol_revision: DRIVE_PROTOCOL_REVISION,
                warn_drive_protocol_revision: DRIVE_PROTOCOL_REVISION,
                capabilities: vec!["drive_oauth".to_string()],
                initialized: true,
                oauth: OAuthMeta {
                    authorization_endpoint: "/oauth/authorize".to_string(),
                    token_endpoint: "/api/v1/oauth/token".to_string(),
                    revocation_endpoint: "/api/v1/oauth/revoke".to_string(),
                },
            }),
            capabilities: RwLock::new(CapabilitiesResponse::default()),
        });
        self.sessions
            .lock()
            .unwrap()
            .insert(ctx.account_key, Arc::clone(&session));
        let dyn_session: Arc<dyn InstanceSession> = session;
        Ok(dyn_session)
    }
}

// ---------------------------------------------------------------------------
// 8. Fixture Builders & Event Helpers
// ---------------------------------------------------------------------------

pub fn test_account_key(user_id: &str) -> AccountKey {
    AccountKey::new(
        InstanceUrl::parse("http://127.0.0.1:18080").unwrap(),
        user_id,
    )
    .unwrap()
}

pub fn test_credentials(key: &AccountKey, access: &str, refresh: &str) -> StoredCredentials {
    StoredCredentials {
        instance_url: key.instance_url.clone(),
        user_id: key.user_id.clone(),
        family_id: Some("fam_1".to_string()),
        access_token: SecretString::new(access),
        refresh_token: Some(SecretString::new(refresh)),
        scope: "drive:rw".to_string(),
        expires_at_unix: 1_900_000_000,
        pending_refresh_attempt_id: None,
    }
}

pub fn remote_file(
    id: &str,
    parent_id: &str,
    name: &str,
    path: &str,
    size: i64,
) -> RemoteDriveItem {
    RemoteDriveItem {
        id: id.to_string(),
        parent_id: parent_id.to_string(),
        name: name.to_string(),
        path: path.to_string(),
        kind: "file".to_string(),
        size_bytes: size,
        modified_at: Some("2026-01-01T00:00:00Z".to_string()),
        mime_type: Some("text/plain".to_string()),
        write_etag: Some(format!("etag-{id}")),
        content_sha256: Some(format!("sha-{id}")),
        last_modified_device_name: None,
        last_modified_source: None,
        starred: false,
        hidden: false,
    }
}

pub fn remote_folder(id: &str, parent_id: &str, name: &str, path: &str) -> RemoteDriveItem {
    RemoteDriveItem {
        id: id.to_string(),
        parent_id: parent_id.to_string(),
        name: name.to_string(),
        path: path.to_string(),
        kind: "folder".to_string(),
        size_bytes: 0,
        modified_at: Some("2026-01-01T00:00:00Z".to_string()),
        mime_type: None,
        write_etag: Some(format!("etag-{id}")),
        content_sha256: None,
        last_modified_device_name: None,
        last_modified_source: None,
        starred: false,
        hidden: false,
    }
}

pub fn config_for_account(key: &AccountKey, mountpoint: &Path) -> RuntimeConfig {
    RuntimeConfig {
        instance_url: Some(key.instance_url.to_string()),
        user_id: Some(key.user_id.clone()),
        mountpoint: Some(mountpoint.to_path_buf()),
        ..RuntimeConfig::default()
    }
}

pub fn new_config_store(cfg: RuntimeConfig) -> Arc<InMemoryRuntimeConfigStore> {
    Arc::new(InMemoryRuntimeConfigStore::new(cfg))
}

/// Drains all currently queued events from a broadcast receiver without sleeping.
pub fn drain_events(rx: &mut broadcast::Receiver<RuntimeEvent>) -> Vec<RuntimeEvent> {
    let mut out = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        out.push(ev);
    }
    out
}

/// Helper for using `NoopOsSyncAdapter` cleanly in tests.
pub fn noop_os_adapter() -> Arc<dyn OsSyncAdapter> {
    Arc::new(NoopOsSyncAdapter)
}
