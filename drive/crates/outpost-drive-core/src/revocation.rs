//! Signed revocation decision flow and `lock` vs. `wipe` execution (ADR-0039).
//!
//! Never trusts an unverified SSE disconnect or network error to execute a
//! destructive wipe:
//! - On SSE `event: auth.revoked` (or failed refresh), confirms
//!   `revocation_action: "wipe" | "lock"` by calling `POST /api/v1/oauth/token`
//!   with the stored refresh token, serialized through the same per-account refresh
//!   lock as normal token renewal so concurrent refreshes can never collide on
//!   `attempt_id`.
//! - Persists the confirmed action (`pending_revocation`) durably BEFORE deleting
//!   credentials or starting teardown so a crash mid-wipe resumes cleanly as `wipe`
//!   rather than degrading to `lock`.
//! - Defaults safely to `RevocationAction::Lock` when no revocation notice exists
//!   (e.g. >90 days offline after `oauth_drive_revocations` pruning) or when the
//!   field is absent.
//! - `lock` drops credentials + disposable cache tier + already-synced
//!   `Available Offline` bytes while preserving `Available Offline` marks,
//!   durable `Pending Changes`, and unresolved conflicts.
//! - `wipe` drops credentials + disposable cache tier + durable tier completely.
//! - Adapter callback failures (e.g. a busy mount failing to unmount) are recorded
//!   best-effort and NEVER block security lock/wipe teardown.
//! - HTTP `426 app_too_old` and transient transport/5xx errors NEVER trigger
//!   a lock or wipe.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use uuid::Uuid;
use zeroize::Zeroizing;

use crate::adapter::{ContentStore, OsSyncAdapter};
use crate::auth::{account_refresh_lock, OAuthTokenResponse};
use crate::config::AccountKey;
use crate::error::{DriveError, Result};
use crate::http::DriveHttpClient;
use crate::keystore::{CredentialStore, StoredCredentials};
use crate::protocol::RevocationAction;
use crate::storage::{remove_dir_if_exists, AccountStorage, StorageRoots};

/// Async port for executing `POST /api/v1/oauth/token` refresh grants during
/// revocation verification.
///
/// [`RevocationCoordinator`] retains ownership of the per-account refresh lock
/// (`account_refresh_lock`), durable `pending_refresh_attempt_id` persistence,
/// and [`CredentialStore`] token rotation; implementations only perform the
/// remote token exchange for a given `(refresh_token, attempt_id)`.
///
/// # Error Contract
///
/// Implementations MUST enforce strict security classification of errors so
/// [`RevocationCoordinator`] never falsely locks or wipes a healthy account:
/// - Return [`DriveError::OAuthInvalidGrant`] **only** for a confirmed HTTP
///   `400` OAuth `invalid_grant` response from the Instance token endpoint.
/// - Map absent or unrecognized `revocation_action` values to `None` (so the
///   coordinator fails safe to [`RevocationAction::Lock`]).
/// - Map HTTP `426` (`app_too_old`) to [`DriveError::ProtocolTooOld`].
/// - Map all other failures (5xx responses, network/TLS errors, proxy/HTML
///   400s, or non-`invalid_grant` OAuth errors) to another [`DriveError`]
///   variant (never [`DriveError::OAuthInvalidGrant`]).
pub trait TokenRefreshPort: Send + Sync {
    /// Exchanges `refresh_token` with the durable `attempt_id` against the
    /// Instance token endpoint.
    fn refresh_tokens<'a>(
        &'a self,
        refresh_token: &'a str,
        attempt_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<OAuthTokenResponse>> + Send + 'a>>;
}

impl TokenRefreshPort for DriveHttpClient {
    fn refresh_tokens<'a>(
        &'a self,
        refresh_token: &'a str,
        attempt_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<OAuthTokenResponse>> + Send + 'a>> {
        Box::pin(crate::auth::refresh_tokens(self, refresh_token, attempt_id))
    }
}

/// Final resolved revocation decision after consulting `POST /api/v1/oauth/token`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RevocationDecision {
    /// Action to execute (`Wipe` or `Lock`).
    pub action: RevocationAction,
    /// `true` when the server explicitly returned `revocation_action: "wipe" | "lock"`,
    /// `false` when no notice existed (e.g. >90-day retention fallback) and the client
    /// defaulted safely to `Lock`.
    pub server_confirmed: bool,
}

/// Result of checking a stored refresh token against `POST /api/v1/oauth/token`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevocationVerification {
    /// Server rejected the dead refresh token with `400 invalid_grant` (or a prior
    /// confirmed revocation was already persisted before an interrupted crash).
    Confirmed(RevocationDecision),
    /// Token exchange actually succeeded; credentials were rotated and persisted.
    StillValid(StoredCredentials),
}

/// Result of running the full revocation decision + execution workflow.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevocationOutcome {
    /// Confirmed revocation action was executed on local storage and keystore.
    Executed {
        decision: RevocationDecision,
        trigger_reason: Option<String>,
    },
    /// Verification showed the refresh token is still valid; nothing was wiped or locked.
    TokenStillValid(StoredCredentials),
}

/// Classifies the optional `revocation_action` returned on `400 invalid_grant` into a
/// concrete [`RevocationDecision`], defaulting safely to [`RevocationAction::Lock`]
/// when no server notice is present.
pub fn classify_invalid_grant(revocation_action: Option<RevocationAction>) -> RevocationDecision {
    match revocation_action {
        Some(action) => RevocationDecision {
            action,
            server_confirmed: true,
        },
        None => RevocationDecision {
            action: RevocationAction::Lock,
            server_confirmed: false,
        },
    }
}

/// Outcome of reconciling existing local account storage when a User signs in
/// to `(instance_url, user_id)` (ADR-0039 single-account v1 lock-vs-wipe rule).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SignInReconciliation {
    /// `true` when the signing-in User matched a previously locked account on disk
    /// and unlocked it (preserving `Available Offline` marks, unsent `Pending Changes`,
    /// and unresolved conflicts).
    pub unlocked_same_user: bool,
    /// `true` when the signing-in User had an interrupted terminal `wipe` pending
    /// that was finished before opening fresh storage.
    pub completed_pending_wipe_for_same_user: bool,
    /// Other `(instance_url, user_id)` accounts whose locked or stale local caches,
    /// credentials, `Available Offline` marks, unsent `Pending Changes`, and conflicts
    /// were wiped because a different User signed in.
    pub wiped_other_accounts: Vec<AccountKey>,
}

/// Reconciles local on-disk account directories when `signing_in_key` signs in:
///
/// - If `signing_in_key` has a **locked** durable store from an earlier `lock`
///   revocation (e.g. password rotation or `sign-out-others`), unlocks it while
///   preserving its `Available Offline` marks, unsent `Pending Changes`, and
///   unresolved conflicts.
/// - If `signing_in_key` has an interrupted terminal `wipe` recorded, finishes
///   wiping its old storage directories so fresh state starts clean.
/// - Any **other** stored account (`other != signing_in_key`) has its credentials,
///   disposable cache tier, and durable tier (including locked `Pending Changes`,
///   staged payloads, conflicts, and `Available Offline` marks) completely wiped.
pub fn reconcile_accounts_on_sign_in(
    roots: &StorageRoots,
    keystore: &dyn CredentialStore,
    signing_in_key: &AccountKey,
) -> Result<SignInReconciliation> {
    let mut report = SignInReconciliation::default();
    let stored = roots.list_stored_accounts()?;

    for acct in stored {
        let paths = roots.account_paths(&acct.account_key);
        if acct.account_key == *signing_in_key {
            if acct
                .pending_revocation
                .as_ref()
                .is_some_and(|p| p.action == RevocationAction::Wipe)
            {
                remove_dir_if_exists(&paths.cache_dir)?;
                remove_dir_if_exists(&paths.data_dir)?;
                report.completed_pending_wipe_for_same_user = true;
            } else if acct.lock_status.locked
                || acct
                    .pending_revocation
                    .as_ref()
                    .is_some_and(|p| p.action == RevocationAction::Lock)
            {
                let storage = AccountStorage::open(roots, signing_in_key)?;
                storage.clear_locked()?;
                storage.clear_pending_revocation()?;
                storage.clear_revocation_verification_pending()?;
                report.unlocked_same_user = true;
            }
        } else {
            // Delete the other account's credentials BEFORE removing its durable directory
            // so a keystore error can never leave orphaned tokens behind for an undiscoverable account.
            keystore.delete(&acct.account_key)?;
            remove_dir_if_exists(&paths.cache_dir)?;
            remove_dir_if_exists(&paths.data_dir)?;
            report.wiped_other_accounts.push(acct.account_key);
        }
    }

    Ok(report)
}

/// Coordinates verification with `POST /api/v1/oauth/token` and executes `lock` or
/// `wipe` across keystore, two-tier storage, `ContentStore`, and `OsSyncAdapter`.
pub struct RevocationCoordinator<'a> {
    token_refresh: &'a dyn TokenRefreshPort,
    keystore: &'a dyn CredentialStore,
    account_key: &'a AccountKey,
    storage: &'a Arc<AccountStorage>,
    content_store: &'a Arc<dyn ContentStore>,
    os_adapter: &'a Arc<dyn OsSyncAdapter>,
}

impl<'a> RevocationCoordinator<'a> {
    /// Constructs a coordinator for one `(instance_url, user_id)` account.
    ///
    /// Accepts either `&DriveHttpClient` (which implements [`TokenRefreshPort`])
    /// or any `&dyn TokenRefreshPort`.
    pub fn new(
        token_refresh: &'a dyn TokenRefreshPort,
        keystore: &'a dyn CredentialStore,
        account_key: &'a AccountKey,
        storage: &'a Arc<AccountStorage>,
        content_store: &'a Arc<dyn ContentStore>,
        os_adapter: &'a Arc<dyn OsSyncAdapter>,
    ) -> Self {
        Self {
            token_refresh,
            keystore,
            account_key,
            storage,
            content_store,
            os_adapter,
        }
    }

    /// Resumes any previously confirmed revocation action (`wipe` or `lock`) that was
    /// interrupted by a crash before completing, returning `Ok(None)` when none is pending.
    pub fn resume_pending_revocation(&self) -> Result<Option<RevocationOutcome>> {
        let Some(pending) = self.storage.pending_revocation()? else {
            return Ok(None);
        };
        let reason_opt = pending.reason.as_deref();
        let _ = self.os_adapter.on_revocation_started(reason_opt);
        self.execute_action(pending.action, reason_opt)?;
        Ok(Some(RevocationOutcome::Executed {
            decision: RevocationDecision {
                action: pending.action,
                server_confirmed: true,
            },
            trigger_reason: pending.reason,
        }))
    }

    /// Calls `POST /api/v1/oauth/token` with the stored refresh token (serialized behind
    /// the shared per-account refresh lock) to confirm whether the server recorded
    /// `revocation_action: "wipe"` or `"lock"`.
    ///
    /// - If a confirmed `pending_revocation` is already persisted in `durable.sqlite`
    ///   (e.g. crash mid-wipe after credentials were deleted), immediately returns that
    ///   exact confirmed action rather than degrading to `Lock`.
    /// - Never executes a destructive wipe on network errors, 5xx errors, or
    ///   `426 app_too_old`.
    /// - If no refresh token is stored locally and no pending revocation was recorded,
    ///   fails safe to `Lock` (`server_confirmed = false`).
    pub async fn verify_with_token_endpoint(&self) -> Result<RevocationVerification> {
        if let Some(pending) = self.storage.pending_revocation()? {
            return Ok(RevocationVerification::Confirmed(RevocationDecision {
                action: pending.action,
                server_confirmed: true,
            }));
        }

        let lock = account_refresh_lock(self.account_key);
        let _guard = lock.lock().await;

        if let Some(pending) = self.storage.pending_revocation()? {
            return Ok(RevocationVerification::Confirmed(RevocationDecision {
                action: pending.action,
                server_confirmed: true,
            }));
        }

        let Some(creds) = self.keystore.load(self.account_key)? else {
            return Ok(RevocationVerification::Confirmed(classify_invalid_grant(
                None,
            )));
        };

        if creds
            .refresh_token
            .as_ref()
            .filter(|t| !t.is_empty())
            .is_none()
        {
            return Ok(RevocationVerification::Confirmed(classify_invalid_grant(
                None,
            )));
        }

        match self.refresh_and_persist_locked(creds).await {
            Ok(updated) => Ok(RevocationVerification::StillValid(updated)),
            Err(DriveError::OAuthInvalidGrant {
                revocation_action, ..
            }) => Ok(RevocationVerification::Confirmed(classify_invalid_grant(
                revocation_action,
            ))),
            Err(DriveError::ProtocolTooOld {
                min_revision,
                message,
            }) => {
                let _ = self.os_adapter.on_protocol_too_old(min_revision);
                Err(DriveError::ProtocolTooOld {
                    min_revision,
                    message,
                })
            }
            Err(err) => Err(err),
        }
    }

    async fn refresh_and_persist_locked(
        &self,
        mut creds: StoredCredentials,
    ) -> Result<StoredCredentials> {
        let refresh_token = creds
            .refresh_token
            .as_ref()
            .filter(|t| !t.is_empty())
            .ok_or_else(|| {
                DriveError::InvalidConfig("stored credentials have no refresh_token".to_string())
            })?
            .expose_secret()
            .to_string();
        let refresh_token = Zeroizing::new(refresh_token);

        let attempt_id = match creds.pending_refresh_attempt_id.clone() {
            Some(existing) if !existing.trim().is_empty() => existing,
            _ => {
                let new_id = Uuid::new_v4().to_string();
                creds.pending_refresh_attempt_id = Some(new_id.clone());
                self.keystore.save(self.account_key, &creds)?;
                new_id
            }
        };

        let response = self
            .token_refresh
            .refresh_tokens(refresh_token.as_str(), &attempt_id)
            .await?;
        let mut updated = response.into_stored_credentials(
            self.account_key.instance_url.clone(),
            &self.account_key.user_id,
        );
        if updated.family_id.is_none() {
            updated.family_id = creds.family_id;
        }
        if updated.refresh_token.is_none() {
            updated.refresh_token = creds.refresh_token;
        }
        updated.pending_refresh_attempt_id = None;
        self.keystore.save(self.account_key, &updated)?;
        Ok(updated)
    }

    /// Handles an online SSE `event: auth.revoked` notification:
    /// 1. Persists `revocation_verification_pending` durably and immediately notifies
    ///    `OsSyncAdapter::on_revocation_started` best-effort (unmounts drive without
    ///    letting an adapter error block teardown).
    /// 2. Confirms `revocation_action: "wipe" | "lock"` via `POST /api/v1/oauth/token`
    ///    using the stored refresh token.
    /// 3. If still valid (false alarm), clears pending verification, notifies
    ///    `OsSyncAdapter::on_revocation_aborted`, and preserves all data.
    /// 4. If confirmed, executes `lock` or `wipe` (defaulting to `lock` if no notice exists).
    pub async fn handle_sse_auth_revoked(&self, reason: &str) -> Result<RevocationOutcome> {
        let trimmed = reason.trim();
        let reason_opt = (!trimmed.is_empty()).then_some(trimmed);
        let _ = self.storage.set_revocation_verification_pending(reason_opt);
        let _ = self.os_adapter.on_revocation_started(reason_opt);

        match self.verify_with_token_endpoint().await? {
            RevocationVerification::StillValid(creds) => {
                let _ = self.storage.clear_revocation_verification_pending();
                let _ = self.os_adapter.on_revocation_aborted();
                Ok(RevocationOutcome::TokenStillValid(creds))
            }
            RevocationVerification::Confirmed(decision) => {
                self.execute_action(decision.action, reason_opt)?;
                Ok(RevocationOutcome::Executed {
                    decision,
                    trigger_reason: reason_opt.map(str::to_string),
                })
            }
        }
    }

    /// Handles an already-received `400 invalid_grant` refresh error (e.g. offline
    /// reconnect where `refresh_and_persist` already consulted `POST /api/v1/oauth/token`).
    pub fn handle_refresh_invalid_grant(
        &self,
        revocation_action: Option<RevocationAction>,
        reason: Option<&str>,
    ) -> Result<RevocationOutcome> {
        let decision = if let Some(pending) = self.storage.pending_revocation()? {
            RevocationDecision {
                action: pending.action,
                server_confirmed: true,
            }
        } else {
            classify_invalid_grant(revocation_action)
        };
        let _ = self.os_adapter.on_revocation_started(reason);
        self.execute_action(decision.action, reason)?;
        Ok(RevocationOutcome::Executed {
            decision,
            trigger_reason: reason.map(str::to_string),
        })
    }

    /// Executes the confirmed `RevocationAction` (`Lock` or `Wipe`) across durable intent
    /// persistence, byte caches, two-tier SQLite storage, credentials, and the OS adapter.
    ///
    /// Order guarantees crash safety:
    /// - `pending_revocation` is committed to `durable.sqlite` BEFORE credentials are
    ///   deleted so an interrupted wipe always resumes as `Wipe`.
    /// - Adapter notifications are best-effort and never block deletion of credentials/data.
    pub fn execute_action(&self, action: RevocationAction, reason: Option<&str>) -> Result<()> {
        match action {
            RevocationAction::Lock => {
                self.storage.set_pending_revocation(action, reason)?;
                self.storage.mark_locked(reason)?;
                self.content_store.purge_synced_offline_bytes()?;
                self.storage.delete_cache_tier()?;
                self.keystore.delete(self.account_key)?;
                self.storage.clear_pending_revocation()?;
                let _ = self.storage.clear_revocation_verification_pending();
                let _ = self.os_adapter.on_account_locked(reason);
                Ok(())
            }
            RevocationAction::Wipe => {
                self.storage.set_pending_revocation(action, reason)?;
                self.content_store.purge_all_bytes()?;
                self.storage.delete_cache_tier()?;
                self.keystore.delete(self.account_key)?;
                self.storage.delete_durable_tier()?;
                let _ = self.os_adapter.on_account_wiped(reason);
                Ok(())
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::fs;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use tokio::sync::Notify;

    use crate::adapter::{LocalContentStore, TreeChangeBatch};
    use crate::auth::OAuthTokenResponse;
    use crate::config::{DriveClientConfig, InstanceUrl};
    use crate::keystore::{passphrase_secret, FileKeySource, FileKeystore, SecretString};
    use crate::storage::{
        AvailableOfflineMark, ConflictRecord, PendingChangeRecord, RemoteDriveItem, StorageRoots,
    };

    #[derive(Default)]
    struct RecordingOsAdapter {
        events: Mutex<Vec<String>>,
        fail_on_revocation_started: bool,
    }

    impl RecordingOsAdapter {
        fn events(&self) -> Vec<String> {
            self.events.lock().unwrap().clone()
        }
    }

    impl OsSyncAdapter for RecordingOsAdapter {
        fn on_tree_reconciled(&self, _batch: &TreeChangeBatch) -> Result<()> {
            self.events.lock().unwrap().push("reconciled".to_string());
            Ok(())
        }

        fn on_revocation_started(&self, reason: Option<&str>) -> Result<()> {
            self.events
                .lock()
                .unwrap()
                .push(format!("started:{}", reason.unwrap_or("")));
            if self.fail_on_revocation_started {
                return Err(DriveError::InvalidConfig("mount busy".to_string()));
            }
            Ok(())
        }

        fn on_revocation_aborted(&self) -> Result<()> {
            self.events.lock().unwrap().push("aborted".to_string());
            Ok(())
        }

        fn on_account_locked(&self, reason: Option<&str>) -> Result<()> {
            self.events
                .lock()
                .unwrap()
                .push(format!("locked:{}", reason.unwrap_or("")));
            Ok(())
        }

        fn on_account_wiped(&self, reason: Option<&str>) -> Result<()> {
            self.events
                .lock()
                .unwrap()
                .push(format!("wiped:{}", reason.unwrap_or("")));
            Ok(())
        }

        fn on_protocol_too_old(&self, min_revision: u32) -> Result<()> {
            self.events
                .lock()
                .unwrap()
                .push(format!("too_old:{min_revision}"));
            Ok(())
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct RecordedRefreshCall {
        refresh_token: String,
        attempt_id: String,
    }

    struct FakeTokenRefreshPort {
        responses: Mutex<VecDeque<Result<OAuthTokenResponse>>>,
        calls: Mutex<Vec<RecordedRefreshCall>>,
    }

    impl FakeTokenRefreshPort {
        fn new(responses: Vec<Result<OAuthTokenResponse>>) -> Self {
            Self {
                responses: Mutex::new(responses.into()),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn single(response: Result<OAuthTokenResponse>) -> Self {
            Self::new(vec![response])
        }

        fn calls(&self) -> Vec<RecordedRefreshCall> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl TokenRefreshPort for FakeTokenRefreshPort {
        fn refresh_tokens<'a>(
            &'a self,
            refresh_token: &'a str,
            attempt_id: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<OAuthTokenResponse>> + Send + 'a>> {
            self.calls.lock().unwrap().push(RecordedRefreshCall {
                refresh_token: refresh_token.to_string(),
                attempt_id: attempt_id.to_string(),
            });
            let res = self
                .responses
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| {
                    Err(DriveError::InvalidConfig(
                        "unexpected extra refresh_tokens call".to_string(),
                    ))
                });
            Box::pin(async move { res })
        }
    }

    struct Fixture {
        _tmp: tempfile::TempDir,
        roots: StorageRoots,
        client: DriveHttpClient,
        keystore: FileKeystore,
        account_key: AccountKey,
        storage: Arc<AccountStorage>,
        content_store: Arc<dyn ContentStore>,
        local_content: LocalContentStore,
        os_adapter: Arc<RecordingOsAdapter>,
        os_adapter_dyn: Arc<dyn OsSyncAdapter>,
    }

    fn setup_fixture_with_adapter(user_id: &str, adapter: RecordingOsAdapter) -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse("https://drive.example.com").unwrap();
        let account_key = AccountKey::new(url.clone(), user_id).unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url.clone())).unwrap();
        let keystore = FileKeystore::open(
            tmp.path().join("creds.enc"),
            FileKeySource::Passphrase(passphrase_secret("test-revocation-key")),
        )
        .unwrap();
        let creds = StoredCredentials {
            instance_url: url,
            user_id: user_id.to_string(),
            family_id: Some("oaf_1".to_string()),
            access_token: SecretString::new("acc_dead"),
            refresh_token: Some(SecretString::new("ref_dead")),
            scope: "drive:read drive:write offline_access".to_string(),
            expires_at_unix: 1_900_000_000,
            pending_refresh_attempt_id: None,
        };
        keystore.save(&account_key, &creds).unwrap();

        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &account_key).unwrap());
        storage
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "drv_1".to_string(),
                    parent_id: String::new(),
                    name: "doc.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 12,
                    modified_at: None,
                    path: "doc.md".to_string(),
                    mime_type: Some("text/markdown".to_string()),
                    write_etag: Some("etag-1".to_string()),
                    content_sha256: None,
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                10,
            )
            .unwrap();
        fs::write(storage.paths().blocks_dir.join("drv_1.0.blk"), b"block").unwrap();

        let local_content = LocalContentStore::new(storage.paths().clone());
        local_content
            .write_offline_bytes("drv_1", b"synced-offline-bytes")
            .unwrap();
        storage
            .set_available_offline_mark(&AvailableOfflineMark {
                item_id: "drv_1".to_string(),
                marked_at: 10,
                recursive: false,
                synced_write_etag: Some("etag-1".to_string()),
                synced_content_sha256: None,
            })
            .unwrap();
        storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_1".to_string(),
                item_id: Some("drv_1".to_string()),
                parent_id: None,
                op: "upload".to_string(),
                payload_path: Some("staged/pch_1.bin".to_string()),
                expected_write_etag: Some("etag-1".to_string()),
                idempotency_key: Some("idem-1".to_string()),
                created_at: 11,
                state: "queued".to_string(),
                last_error: None,
                ..Default::default()
            })
            .unwrap();
        fs::write(storage.paths().staged_dir.join("pch_1.bin"), b"unsent-edit").unwrap();
        storage
            .upsert_conflict(&ConflictRecord {
                id: "cnf_1".to_string(),
                item_id: "drv_1".to_string(),
                local_path: "doc.md".to_string(),
                server_copy_path: Some("conflicts/cnf_1.bin".to_string()),
                local_modified_at: None,
                server_modified_at: None,
                server_write_etag: None,
                server_content_sha256: None,
                server_device_name: None,
                server_source: None,
                reason: "version_conflict".to_string(),
                created_at: 12,
                ..Default::default()
            })
            .unwrap();
        fs::write(
            storage.paths().conflicts_dir.join("cnf_1.bin"),
            b"server-copy",
        )
        .unwrap();

        let content_store: Arc<dyn ContentStore> = Arc::new(local_content.clone());
        let os_adapter = Arc::new(adapter);
        let os_adapter_dyn: Arc<dyn OsSyncAdapter> = os_adapter.clone();

        Fixture {
            _tmp: tmp,
            roots,
            client,
            keystore,
            account_key,
            storage,
            content_store,
            local_content,
            os_adapter,
            os_adapter_dyn,
        }
    }

    fn setup_fixture(user_id: &str) -> Fixture {
        setup_fixture_with_adapter(user_id, RecordingOsAdapter::default())
    }

    #[tokio::test]
    async fn sse_revoked_confirms_wipe_even_when_unmount_adapter_errors() {
        let port = FakeTokenRefreshPort::single(Err(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Wipe),
            description: "device revoked".to_string(),
        }));
        let port_dyn: &dyn TokenRefreshPort = &port;
        let f = setup_fixture_with_adapter(
            "usr_wipe",
            RecordingOsAdapter {
                events: Mutex::new(Vec::new()),
                fail_on_revocation_started: true,
            },
        );
        let coord = RevocationCoordinator::new(
            port_dyn,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );

        let outcome = coord
            .handle_sse_auth_revoked("device_revoked")
            .await
            .unwrap();
        assert_eq!(
            outcome,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Wipe,
                    server_confirmed: true,
                },
                trigger_reason: Some("device_revoked".to_string()),
            }
        );

        assert_eq!(port.calls().len(), 1);
        assert_eq!(port.calls()[0].refresh_token, "ref_dead");
        assert!(!port.calls()[0].attempt_id.is_empty());
        assert_eq!(f.keystore.load(&f.account_key).unwrap(), None);
        assert!(!f.storage.paths().cache_dir.exists());
        assert!(!f.storage.paths().data_dir.exists());
        assert_eq!(
            f.os_adapter.events(),
            vec!["started:device_revoked", "wiped:device_revoked"]
        );
    }

    #[tokio::test]
    async fn sse_revoked_lock_and_no_notice_default_preserve_marks_pending_and_conflicts() {
        // 1. No-notice invalid_grant defaults safely to Lock (server_confirmed = false).
        let port_default = FakeTokenRefreshPort::single(Err(DriveError::OAuthInvalidGrant {
            revocation_action: None,
            description: "expired".to_string(),
        }));
        let f = setup_fixture("usr_lock_default");
        let coord = RevocationCoordinator::new(
            &port_default,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );

        let outcome = coord
            .handle_sse_auth_revoked("password_changed")
            .await
            .unwrap();
        assert_eq!(
            outcome,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Lock,
                    server_confirmed: false,
                },
                trigger_reason: Some("password_changed".to_string()),
            }
        );

        assert_eq!(f.keystore.load(&f.account_key).unwrap(), None);
        assert!(!f.storage.paths().cache_dir.exists());
        assert!(!f.local_content.has_offline_bytes("drv_1").unwrap());
        assert!(f.storage.lock_status().unwrap().locked);
        assert_eq!(f.storage.pending_revocation().unwrap(), None);
        assert_eq!(f.storage.revocation_verification_pending().unwrap(), None);
        assert_eq!(f.storage.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(f.storage.list_pending_changes().unwrap().len(), 1);
        assert_eq!(
            fs::read(f.storage.paths().staged_dir.join("pch_1.bin")).unwrap(),
            b"unsent-edit"
        );
        assert_eq!(f.storage.list_conflicts().unwrap().len(), 1);
        assert_eq!(
            fs::read(f.storage.paths().conflicts_dir.join("cnf_1.bin")).unwrap(),
            b"server-copy"
        );
        assert_eq!(
            f.os_adapter.events(),
            vec!["started:password_changed", "locked:password_changed"]
        );

        // 2. Explicit server-confirmed Lock sets server_confirmed = true and preserves durable work.
        let port_lock = FakeTokenRefreshPort::single(Err(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Lock),
            description: "password rotated".to_string(),
        }));
        let f2 = setup_fixture("usr_lock_explicit");
        let coord2 = RevocationCoordinator::new(
            &port_lock,
            &f2.keystore,
            &f2.account_key,
            &f2.storage,
            &f2.content_store,
            &f2.os_adapter_dyn,
        );
        let outcome2 = coord2
            .handle_sse_auth_revoked("password_changed")
            .await
            .unwrap();
        assert_eq!(
            outcome2,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Lock,
                    server_confirmed: true,
                },
                trigger_reason: Some("password_changed".to_string()),
            }
        );
        assert!(f2.storage.lock_status().unwrap().locked);
        assert_eq!(f2.storage.list_pending_changes().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn false_alarm_still_valid_persists_rotated_tokens_and_aborts_revocation() {
        let port = FakeTokenRefreshPort::single(Ok(OAuthTokenResponse {
            access_token: SecretString::new("acc_fresh"),
            token_type: "Bearer".to_string(),
            expires_in: 3600,
            refresh_token: Some(SecretString::new("ref_fresh")),
            scope: "drive:read drive:write offline_access".to_string(),
            family_id: None,
        }));
        let f = setup_fixture("usr_still_valid");
        let coord = RevocationCoordinator::new(
            &port,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );

        let outcome = coord
            .handle_sse_auth_revoked("device_revoked")
            .await
            .unwrap();
        match outcome {
            RevocationOutcome::TokenStillValid(creds) => {
                assert_eq!(creds.access_token.expose_secret(), "acc_fresh");
                assert_eq!(
                    creds.refresh_token.as_ref().unwrap().expose_secret(),
                    "ref_fresh"
                );
                assert_eq!(creds.family_id.as_deref(), Some("oaf_1"));
                assert_eq!(creds.pending_refresh_attempt_id, None);
            }
            other => panic!("expected TokenStillValid, got {other:?}"),
        }

        // Rotated credentials persisted to CredentialStore with pending_refresh_attempt_id cleared.
        let persisted = f.keystore.load(&f.account_key).unwrap().unwrap();
        assert_eq!(persisted.access_token.expose_secret(), "acc_fresh");
        assert_eq!(
            persisted.refresh_token.as_ref().unwrap().expose_secret(),
            "ref_fresh"
        );
        assert_eq!(persisted.family_id.as_deref(), Some("oaf_1"));
        assert_eq!(persisted.pending_refresh_attempt_id, None);

        // Everything stays intact and mount gets on_revocation_aborted.
        assert!(f.storage.paths().cache_dir.exists());
        assert!(f.local_content.has_offline_bytes("drv_1").unwrap());
        assert!(!f.storage.lock_status().unwrap().locked);
        assert_eq!(f.storage.revocation_verification_pending().unwrap(), None);
        assert_eq!(
            f.os_adapter.events(),
            vec!["started:device_revoked", "aborted"]
        );
    }

    #[tokio::test]
    async fn interrupted_wipe_resumes_as_wipe_even_after_credentials_are_deleted() {
        let f = setup_fixture("usr_resume_wipe");

        // Simulate crash mid-wipe: pending_revocation=wipe recorded, credentials already gone,
        // but durable tier still exists on disk.
        f.storage
            .set_pending_revocation(RevocationAction::Wipe, Some("device_revoked"))
            .unwrap();
        f.keystore.delete(&f.account_key).unwrap();
        assert!(f.storage.paths().data_dir.exists());

        // Reopen storage and verify both verify_with_token_endpoint() and resume_pending_revocation()
        // honor persisted pending_revocation without contacting TokenRefreshPort.
        let reopened = Arc::new(AccountStorage::open(&f.roots, &f.account_key).unwrap());
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(reopened.paths().clone()));
        let unused_port = FakeTokenRefreshPort::new(vec![]);
        let coord_port = RevocationCoordinator::new(
            &unused_port,
            &f.keystore,
            &f.account_key,
            &reopened,
            &content_store,
            &f.os_adapter_dyn,
        );
        assert_eq!(
            coord_port.verify_with_token_endpoint().await.unwrap(),
            RevocationVerification::Confirmed(RevocationDecision {
                action: RevocationAction::Wipe,
                server_confirmed: true,
            })
        );
        assert!(unused_port.calls().is_empty());

        // Also verify constructing RevocationCoordinator directly with &DriveHttpClient.
        let coord = RevocationCoordinator::new(
            &f.client,
            &f.keystore,
            &f.account_key,
            &reopened,
            &content_store,
            &f.os_adapter_dyn,
        );

        let resumed = coord
            .resume_pending_revocation()
            .unwrap()
            .expect("pending wipe must resume");
        assert_eq!(
            resumed,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Wipe,
                    server_confirmed: true,
                },
                trigger_reason: Some("device_revoked".to_string()),
            }
        );
        assert!(!reopened.paths().cache_dir.exists());
        assert!(!reopened.paths().data_dir.exists());
    }

    #[tokio::test]
    async fn interrupted_lock_resumes_and_clears_pending_flags_preserving_pending_changes() {
        let f = setup_fixture("usr_resume_lock");

        // Simulate crash mid-lock: pending_revocation=lock and revocation_verification_pending
        // recorded, credentials already removed, cache and offline bytes still on disk.
        f.storage
            .set_revocation_verification_pending(Some("password_changed"))
            .unwrap();
        f.storage
            .set_pending_revocation(RevocationAction::Lock, Some("password_changed"))
            .unwrap();
        f.keystore.delete(&f.account_key).unwrap();
        assert!(f.storage.paths().cache_dir.exists());
        assert!(f.local_content.has_offline_bytes("drv_1").unwrap());

        let reopened = Arc::new(AccountStorage::open(&f.roots, &f.account_key).unwrap());
        let reopened_local = LocalContentStore::new(reopened.paths().clone());
        let content_store: Arc<dyn ContentStore> = Arc::new(reopened_local.clone());
        let unused_port = FakeTokenRefreshPort::new(vec![]);
        let coord = RevocationCoordinator::new(
            &unused_port,
            &f.keystore,
            &f.account_key,
            &reopened,
            &content_store,
            &f.os_adapter_dyn,
        );

        let resumed = coord
            .resume_pending_revocation()
            .unwrap()
            .expect("pending lock must resume");
        assert_eq!(
            resumed,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Lock,
                    server_confirmed: true,
                },
                trigger_reason: Some("password_changed".to_string()),
            }
        );
        assert!(unused_port.calls().is_empty());
        assert!(reopened.lock_status().unwrap().locked);
        assert_eq!(reopened.pending_revocation().unwrap(), None);
        assert_eq!(reopened.revocation_verification_pending().unwrap(), None);
        assert!(!reopened.paths().cache_dir.exists());
        assert!(!reopened_local.has_offline_bytes("drv_1").unwrap());
        assert_eq!(reopened.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(reopened.list_pending_changes().unwrap().len(), 1);
        assert_eq!(
            fs::read(reopened.paths().staged_dir.join("pch_1.bin")).unwrap(),
            b"unsent-edit"
        );
        assert_eq!(reopened.list_conflicts().unwrap().len(), 1);
        assert_eq!(
            f.os_adapter.events(),
            vec!["started:password_changed", "locked:password_changed"]
        );
    }

    #[tokio::test]
    async fn verify_honors_pending_revocation_written_while_waiting_on_refresh_lock() {
        let f = setup_fixture("usr_post_lock_pending");
        let unused_port = FakeTokenRefreshPort::new(vec![]);
        let coord = RevocationCoordinator::new(
            &unused_port,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );

        // Hold account_refresh_lock so verify_with_token_endpoint() passes its pre-lock
        // check (pending_revocation is None) and blocks waiting on account_refresh_lock.
        let lock = account_refresh_lock(&f.account_key);
        let guard = lock.lock().await;
        let mut verify_fut = Box::pin(coord.verify_with_token_endpoint());
        tokio::select! {
            biased;
            res = &mut verify_fut => {
                panic!("verify_with_token_endpoint must wait on account_refresh_lock, got {res:?}");
            }
            _ = tokio::task::yield_now() => {}
        }

        // While the verifier is parked on the lock, another path persists pending_revocation=Wipe
        // and deletes credentials from the keystore.
        f.storage
            .set_pending_revocation(RevocationAction::Wipe, Some("device_revoked"))
            .unwrap();
        f.keystore.delete(&f.account_key).unwrap();
        drop(guard);

        // After acquiring the lock, the post-lock pending_revocation check must return Wipe
        // (server_confirmed=true) rather than degrading to Lock due to deleted credentials.
        let verified = verify_fut.await.unwrap();
        assert_eq!(
            verified,
            RevocationVerification::Confirmed(RevocationDecision {
                action: RevocationAction::Wipe,
                server_confirmed: true,
            })
        );
        assert!(unused_port.calls().is_empty());
    }

    #[tokio::test]
    async fn missing_credentials_without_pending_wipe_fails_safe_to_lock() {
        let f = setup_fixture("usr_missing_creds");
        f.keystore.delete(&f.account_key).unwrap();

        let coord = RevocationCoordinator::new(
            &f.client,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );
        let verified = coord.verify_with_token_endpoint().await.unwrap();
        assert_eq!(
            verified,
            RevocationVerification::Confirmed(RevocationDecision {
                action: RevocationAction::Lock,
                server_confirmed: false,
            })
        );
    }

    #[tokio::test]
    async fn sse_revoked_does_not_wipe_on_500_or_426_and_reuses_persisted_attempt_id_on_retry() {
        let port = FakeTokenRefreshPort::new(vec![
            Err(DriveError::OAuthError {
                error: "internal_error".to_string(),
                description: "temporary outage".to_string(),
            }),
            Ok(OAuthTokenResponse {
                access_token: SecretString::new("acc_recovered"),
                token_type: "Bearer".to_string(),
                expires_in: 3600,
                refresh_token: Some(SecretString::new("ref_recovered")),
                scope: "drive:read drive:write offline_access".to_string(),
                family_id: Some("oaf_1".to_string()),
            }),
        ]);
        let f = setup_fixture("usr_500_retry");
        let coord = RevocationCoordinator::new(
            &port,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );
        let err = coord
            .handle_sse_auth_revoked("device_revoked")
            .await
            .expect_err("500 must fail without destructive wipe");
        assert!(matches!(err, DriveError::OAuthError { .. }));
        assert!(f.storage.paths().data_dir.exists());
        assert!(f.local_content.has_offline_bytes("drv_1").unwrap());
        // Verification pending AND pending_refresh_attempt_id stay persisted for safe retry.
        assert_eq!(
            f.storage
                .revocation_verification_pending()
                .unwrap()
                .as_deref(),
            Some("device_revoked")
        );
        let persisted_after_500 = f.keystore.load(&f.account_key).unwrap().unwrap();
        let saved_attempt_id = persisted_after_500
            .pending_refresh_attempt_id
            .clone()
            .expect("attempt_id must be persisted before calling TokenRefreshPort");
        assert_eq!(port.calls().len(), 1);
        assert_eq!(port.calls()[0].attempt_id, saved_attempt_id);

        // Retrying verification MUST reuse the exact same attempt_id and clear pending flags on StillValid.
        let retry_outcome = coord
            .handle_sse_auth_revoked("device_revoked")
            .await
            .unwrap();
        assert!(matches!(
            retry_outcome,
            RevocationOutcome::TokenStillValid(_)
        ));
        assert_eq!(port.calls().len(), 2);
        assert_eq!(port.calls()[1].attempt_id, saved_attempt_id);
        assert_eq!(f.storage.revocation_verification_pending().unwrap(), None);
        assert_eq!(
            f.keystore
                .load(&f.account_key)
                .unwrap()
                .unwrap()
                .pending_refresh_attempt_id,
            None
        );

        // 426 app_too_old must never lock or wipe and must notify on_protocol_too_old.
        let port_426 = FakeTokenRefreshPort::single(Err(DriveError::ProtocolTooOld {
            min_revision: 4,
            message: "update drive".to_string(),
        }));
        let f2 = setup_fixture("usr_426");
        let coord2 = RevocationCoordinator::new(
            &port_426,
            &f2.keystore,
            &f2.account_key,
            &f2.storage,
            &f2.content_store,
            &f2.os_adapter_dyn,
        );
        let err2 = coord2
            .handle_sse_auth_revoked("device_revoked")
            .await
            .expect_err("426 must never lock or wipe");
        assert!(err2.is_protocol_too_old());
        assert!(f2.keystore.load(&f2.account_key).unwrap().is_some());
        assert!(f2.storage.paths().data_dir.exists());
        assert_eq!(
            f2.storage
                .revocation_verification_pending()
                .unwrap()
                .as_deref(),
            Some("device_revoked")
        );
        assert_eq!(
            f2.os_adapter.events(),
            vec!["started:device_revoked", "too_old:4"]
        );
    }

    #[tokio::test]
    async fn account_refresh_lock_serializes_concurrent_verifications_and_rotates_token() {
        struct BarrierTokenRefreshPort {
            entered: Notify,
            release: Notify,
            in_flight: AtomicUsize,
            max_in_flight: AtomicUsize,
            tokens_seen: Mutex<Vec<String>>,
        }

        impl TokenRefreshPort for BarrierTokenRefreshPort {
            fn refresh_tokens<'a>(
                &'a self,
                refresh_token: &'a str,
                _attempt_id: &'a str,
            ) -> Pin<Box<dyn Future<Output = Result<OAuthTokenResponse>> + Send + 'a>> {
                let token = refresh_token.to_string();
                Box::pin(async move {
                    let active = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                    self.max_in_flight.fetch_max(active, Ordering::SeqCst);
                    let call_idx = {
                        let mut seen = self.tokens_seen.lock().unwrap();
                        seen.push(token.clone());
                        seen.len()
                    };
                    if call_idx == 1 {
                        self.entered.notify_one();
                        self.release.notified().await;
                    }
                    self.in_flight.fetch_sub(1, Ordering::SeqCst);
                    Ok(OAuthTokenResponse {
                        access_token: SecretString::new(format!("acc_{call_idx}")),
                        token_type: "Bearer".to_string(),
                        expires_in: 3600,
                        refresh_token: Some(SecretString::new(format!("ref_{call_idx}"))),
                        scope: "drive:read drive:write offline_access".to_string(),
                        family_id: Some("oaf_1".to_string()),
                    })
                })
            }
        }

        let port = Arc::new(BarrierTokenRefreshPort {
            entered: Notify::new(),
            release: Notify::new(),
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            tokens_seen: Mutex::new(Vec::new()),
        });
        let f = setup_fixture("usr_lock_serial");

        let coord1 = RevocationCoordinator::new(
            port.as_ref(),
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );
        let coord2 = RevocationCoordinator::new(
            port.as_ref(),
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );

        let fut1 = coord1.verify_with_token_endpoint();
        let fut2 = coord2.verify_with_token_endpoint();
        let driver = async {
            port.entered.notified().await;
            // While call 1 is paused inside refresh_tokens, call 2 MUST be blocked on
            // account_refresh_lock (never overlapping inside TokenRefreshPort).
            assert_eq!(port.max_in_flight.load(Ordering::SeqCst), 1);
            port.release.notify_one();
        };

        let (res1, res2, ()) = tokio::join!(fut1, fut2, driver);
        assert!(matches!(
            res1.unwrap(),
            RevocationVerification::StillValid(_)
        ));
        assert!(matches!(
            res2.unwrap(),
            RevocationVerification::StillValid(_)
        ));
        assert_eq!(port.max_in_flight.load(Ordering::SeqCst), 1);
        // Call 2 saw the rotated refresh token persisted by call 1!
        assert_eq!(
            *port.tokens_seen.lock().unwrap(),
            vec!["ref_dead".to_string(), "ref_1".to_string()]
        );
    }

    #[tokio::test]
    async fn sign_in_reconciliation_unlocks_same_user_and_wipes_locked_different_user() {
        let port = FakeTokenRefreshPort::single(Err(DriveError::OAuthInvalidGrant {
            revocation_action: Some(RevocationAction::Lock),
            description: "password rotated".to_string(),
        }));
        let f = setup_fixture("usr_reconcile_1");
        let coord = RevocationCoordinator::new(
            &port,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );
        coord
            .handle_sse_auth_revoked("password_changed")
            .await
            .unwrap();
        assert!(f.storage.lock_status().unwrap().locked);

        // Same User signs back in -> unlocks and preserves marks, Pending Changes, and conflicts!
        let same = reconcile_accounts_on_sign_in(&f.roots, &f.keystore, &f.account_key).unwrap();
        assert!(same.unlocked_same_user);
        assert!(same.wiped_other_accounts.is_empty());
        let reopened = AccountStorage::open(&f.roots, &f.account_key).unwrap();
        assert!(!reopened.lock_status().unwrap().locked);
        assert_eq!(reopened.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(reopened.list_pending_changes().unwrap().len(), 1);
        assert_eq!(reopened.list_conflicts().unwrap().len(), 1);

        // Lock again, then a DIFFERENT User signs in -> wipes usr_reconcile_1's locked state completely!
        reopened.mark_locked(Some("bulk_devices_revoked")).unwrap();
        drop(reopened);
        let other_key = AccountKey::new(
            InstanceUrl::parse("https://drive.example.com").unwrap(),
            "usr_reconcile_2",
        )
        .unwrap();
        let diff = reconcile_accounts_on_sign_in(&f.roots, &f.keystore, &other_key).unwrap();
        assert!(!diff.unlocked_same_user);
        assert_eq!(diff.wiped_other_accounts, vec![f.account_key.clone()]);
        assert!(!f.storage.paths().cache_dir.exists());
        assert!(!f.storage.paths().data_dir.exists());
    }
}
