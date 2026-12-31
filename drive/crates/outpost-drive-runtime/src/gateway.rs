//! Production HTTP [`InstanceGateway`] shared by Linux and Wave 3 Windows
//! (Spec #1629 / Ticket #1638 / ADR-0039).
//!
//! Wraps [`SyncEngine`], runtime-owned [`OfflineWriteEngine`], [`ShareLinksClient`],
//! [`DriveHttpClient::open_events_stream`] / [`SseStream`], and [`TokenRefreshPort`]
//! without modifying `outpost-drive-core`'s HTTP, shares, or SSE transport internals.

use std::path::PathBuf;
use std::sync::Arc;

use outpost_drive_core::adapter::{ContentStore, OsSyncAdapter};
use outpost_drive_core::auth::revoke_token as core_revoke_token;
use outpost_drive_core::config::{DeviceMetadata, DriveClientConfig, InstanceUrl};
use outpost_drive_core::http::{CapabilitiesResponse, DriveHttpClient, InstanceMeta};
use outpost_drive_core::offline::{
    ConflictResolution, ConflictResolutionOutcome, OfflineWriteEngine, ReplayReport,
    ReplayStepOutcome, TrashImpactResolution,
};
use outpost_drive_core::protocol::DRIVE_PROTOCOL_REVISION;
use outpost_drive_core::revocation::TokenRefreshPort;
use outpost_drive_core::shares::{
    CreateShareLinkRequest, ListShareLinksOptions, ShareLink, ShareLinkLifecycle, ShareLinksClient,
};
use outpost_drive_core::sse::{SseEvent, SseStream};
use outpost_drive_core::storage::AccountStorage;
use outpost_drive_core::sync::{SseEventOutcome, SyncConfig, SyncEngine, SyncStepResult};

use crate::error::{Result, RuntimeError};
use crate::ports::{
    BoxFuture, InstanceEventStream, InstanceGateway, InstanceSession, InstanceSessionContext,
    OfflineEngineContext,
};

const MAX_ARCHIVED_SHARE_PAGES: usize = 500;

/// Configuration for [`HttpInstanceGateway`].
#[derive(Debug, Clone)]
pub struct HttpInstanceGatewayConfig {
    pub protocol_revision: u32,
    pub device: DeviceMetadata,
    pub sync_config: SyncConfig,
}

impl Default for HttpInstanceGatewayConfig {
    fn default() -> Self {
        Self {
            protocol_revision: DRIVE_PROTOCOL_REVISION,
            device: DeviceMetadata::current(
                DeviceMetadata::default_device_name(),
                env!("CARGO_PKG_VERSION"),
            ),
            sync_config: SyncConfig::default(),
        }
    }
}

/// Production [`InstanceGateway`] communicating with an Outpost Instance over HTTPS
/// (or loopback HTTP for local development/tests).
#[derive(Debug, Clone, Default)]
pub struct HttpInstanceGateway {
    config: HttpInstanceGatewayConfig,
}

impl HttpInstanceGateway {
    /// Creates an `HttpInstanceGateway` with explicit protocol/device/sync settings.
    pub fn new(config: HttpInstanceGatewayConfig) -> Self {
        Self { config }
    }

    /// Returns the gateway's configuration.
    pub fn config(&self) -> &HttpInstanceGatewayConfig {
        &self.config
    }

    /// Builds a [`DriveHttpClient`] for `instance_url` and optional custom PEM CA path
    /// using this gateway's exact protocol revision and device metadata.
    pub fn build_http_client(
        &self,
        instance_url: InstanceUrl,
        ca_cert_path: Option<PathBuf>,
    ) -> Result<DriveHttpClient> {
        let client_cfg = DriveClientConfig {
            instance_url,
            ca_cert_path,
            protocol_revision: self.config.protocol_revision,
            device: self.config.device.clone(),
        };
        Ok(DriveHttpClient::new(client_cfg)?)
    }
}

impl InstanceGateway for HttpInstanceGateway {
    fn create_offline_engine(&self, ctx: OfflineEngineContext) -> Result<Arc<OfflineWriteEngine>> {
        let client = self.build_http_client(ctx.account_key.instance_url, ctx.ca_cert_path)?;
        Ok(Arc::new(OfflineWriteEngine::with_clock(
            client,
            ctx.storage,
            ctx.content_store,
            ctx.replay_config,
            ctx.clock,
        )))
    }

    fn open_session(&self, ctx: InstanceSessionContext) -> Result<Arc<dyn InstanceSession>> {
        let client = self.build_http_client(ctx.account_key.instance_url, ctx.ca_cert_path)?;
        Ok(Arc::new(HttpInstanceSession::from_parts(
            client,
            ctx.storage,
            ctx.content_store,
            ctx.offline_engine,
            self.config.sync_config,
        )))
    }
}

/// Production [`InstanceEventStream`] wrapping `outpost_drive_core::sse::SseStream`.
pub struct HttpInstanceEventStream {
    inner: SseStream,
}

impl HttpInstanceEventStream {
    /// Wraps a core [`SseStream`].
    pub fn new(inner: SseStream) -> Self {
        Self { inner }
    }
}

impl InstanceEventStream for HttpInstanceEventStream {
    fn latest_seq(&self) -> Option<i64> {
        self.inner.latest_seq()
    }

    fn next_event(&mut self) -> BoxFuture<'_, Result<Option<SseEvent>>> {
        Box::pin(async move { Ok(self.inner.next_event().await?) })
    }
}

/// Production [`InstanceSession`] backed by [`DriveHttpClient`], [`SyncEngine`],
/// the runtime-owned [`OfflineWriteEngine`], and [`ShareLinksClient`].
pub struct HttpInstanceSession {
    client: DriveHttpClient,
    storage: Arc<AccountStorage>,
    content_store: Arc<dyn ContentStore>,
    offline_engine: Arc<OfflineWriteEngine>,
    shares_client: ShareLinksClient,
    sync_config: SyncConfig,
}

impl HttpInstanceSession {
    /// Constructs an `HttpInstanceSession` from already-built components.
    pub fn from_parts(
        client: DriveHttpClient,
        storage: Arc<AccountStorage>,
        content_store: Arc<dyn ContentStore>,
        offline_engine: Arc<OfflineWriteEngine>,
        sync_config: SyncConfig,
    ) -> Self {
        let shares_client = ShareLinksClient::new(client.clone());
        Self {
            client,
            storage,
            content_store,
            offline_engine,
            shares_client,
            sync_config,
        }
    }

    /// Returns a reference to the underlying [`DriveHttpClient`].
    pub fn http_client(&self) -> &DriveHttpClient {
        &self.client
    }

    fn sync_engine(&self, os_adapter: Arc<dyn OsSyncAdapter>) -> SyncEngine {
        SyncEngine::with_config(
            self.client.clone(),
            Arc::clone(&self.storage),
            Arc::clone(&self.content_store),
            os_adapter,
            self.sync_config,
        )
    }
}

impl InstanceSession for HttpInstanceSession {
    fn sync_delta_or_recover<'a>(
        &'a self,
        access_token: &'a str,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> BoxFuture<'a, Result<SyncStepResult>> {
        Box::pin(async move {
            let engine = self.sync_engine(os_adapter);
            Ok(engine.sync_delta_or_recover(access_token).await?)
        })
    }

    fn open_events_stream<'a>(
        &'a self,
        access_token: &'a str,
        last_event_id: Option<i64>,
    ) -> BoxFuture<'a, Result<Box<dyn InstanceEventStream>>> {
        Box::pin(async move {
            let stream = self
                .client
                .open_events_stream(access_token, last_event_id)
                .await?;
            let boxed: Box<dyn InstanceEventStream> =
                Box::new(HttpInstanceEventStream::new(stream));
            Ok(boxed)
        })
    }

    fn sync_and_open_sse<'a>(
        &'a self,
        access_token: &'a str,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> BoxFuture<'a, Result<(SyncStepResult, Box<dyn InstanceEventStream>)>> {
        Box::pin(async move {
            let engine = self.sync_engine(os_adapter);
            let (step, stream) = engine.sync_and_open_sse(access_token).await?;
            let boxed: Box<dyn InstanceEventStream> =
                Box::new(HttpInstanceEventStream::new(stream));
            Ok((step, boxed))
        })
    }

    fn apply_sse_event<'a>(
        &'a self,
        access_token: &'a str,
        event: SseEvent,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> BoxFuture<'a, Result<SseEventOutcome>> {
        Box::pin(async move {
            let engine = self.sync_engine(os_adapter);
            Ok(engine.apply_sse_event(access_token, event).await?)
        })
    }

    fn replay_all<'a>(&'a self, access_token: &'a str) -> BoxFuture<'a, Result<ReplayReport>> {
        Box::pin(async move { Ok(self.offline_engine.replay_all(access_token).await?) })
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
        access_token: &'a str,
        lifecycle: ShareLinkLifecycle,
    ) -> BoxFuture<'a, Result<Vec<ShareLink>>> {
        Box::pin(async move {
            match lifecycle {
                ShareLinkLifecycle::Current => Ok(self
                    .shares_client
                    .list_current_share_links(access_token, None)
                    .await?),
                ShareLinkLifecycle::Archived => {
                    let mut all = Vec::new();
                    let mut cursor: Option<String> = None;
                    for _ in 0..MAX_ARCHIVED_SHARE_PAGES {
                        let page = self
                            .shares_client
                            .list_share_links_page(
                                access_token,
                                &ListShareLinksOptions {
                                    lifecycle: Some(ShareLinkLifecycle::Archived),
                                    cursor: cursor.clone(),
                                    ..Default::default()
                                },
                            )
                            .await?;
                        all.extend(page.items);
                        match page.next_cursor {
                            Some(next) if !next.is_empty() && Some(&next) != cursor.as_ref() => {
                                cursor = Some(next);
                            }
                            _ => return Ok(all),
                        }
                    }
                    Err(RuntimeError::Config(format!(
                        "archived share links pagination exceeded safety cap of {MAX_ARCHIVED_SHARE_PAGES} pages"
                    )))
                }
            }
        })
    }

    fn create_share<'a>(
        &'a self,
        access_token: &'a str,
        req: &'a CreateShareLinkRequest,
    ) -> BoxFuture<'a, Result<ShareLink>> {
        Box::pin(async move {
            Ok(self
                .shares_client
                .create_share_link(access_token, req)
                .await?)
        })
    }

    fn revoke_share<'a>(
        &'a self,
        access_token: &'a str,
        share_id: &'a str,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            Ok(self
                .shares_client
                .revoke_share_link(access_token, share_id)
                .await?)
        })
    }

    fn copyable_share_url(&self, link: &ShareLink) -> Option<String> {
        self.shares_client.copyable_url_for(link)
    }

    fn token_refresh_port(&self) -> Arc<dyn TokenRefreshPort> {
        Arc::new(self.client.clone())
    }

    fn revoke_token<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move { Ok(core_revoke_token(&self.client, token).await?) })
    }

    fn get_instance_meta(&self) -> BoxFuture<'_, Result<InstanceMeta>> {
        Box::pin(async move { Ok(self.client.get_meta().await?) })
    }

    fn get_capabilities<'a>(
        &'a self,
        access_token: &'a str,
    ) -> BoxFuture<'a, Result<CapabilitiesResponse>> {
        Box::pin(async move { Ok(self.client.get_capabilities(access_token).await?) })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use outpost_drive_core::adapter::{NoopOsSyncAdapter, OsManagedContentStore};
    use outpost_drive_core::config::AccountKey;
    use outpost_drive_core::content::SystemClock;
    use outpost_drive_core::offline::ReplayConfig;
    use outpost_drive_core::protocol::RevocationAction;
    use outpost_drive_core::storage::StorageRoots;
    use outpost_drive_core::DriveError;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_instance() -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("");

                    let (status, content_type, extra_headers, body) = match (method, path) {
                        ("GET", "/api/v1/meta") => (
                            "200 OK",
                            "application/json",
                            "",
                            r#"{"instance_name":"Test","server_version":"1.2.0","api_version":"1","drive_protocol_revision":1,"min_drive_protocol_revision":1,"warn_drive_protocol_revision":1,"capabilities":["drive_oauth"],"initialized":true,"oauth":{"authorization_endpoint":"/oauth/authorize","token_endpoint":"/api/v1/oauth/token","revocation_endpoint":"/api/v1/oauth/revoke"}}"#,
                        ),
                        ("GET", "/api/v1/me/capabilities") => (
                            "200 OK",
                            "application/json",
                            "",
                            r#"{"features":{"external_lookups":true}}"#,
                        ),
                        ("GET", p) if p.starts_with("/api/v1/drive/items?recursive=true") => (
                            "200 OK",
                            "application/json",
                            "X-Outpost-Latest-Seq: 7\r\n",
                            r#"{"items":[{"id":"drv_1","parent_id":"","name":"readme.txt","path":"readme.txt","kind":"file","size_bytes":5,"write_etag":"etag-1","modified_at":"2026-01-01T00:00:00Z"}],"next_cursor":null}"#,
                        ),
                        ("GET", p) if p.starts_with("/api/v1/sync/changes") => (
                            "200 OK",
                            "application/json",
                            "",
                            r#"{"items":[],"latest_seq":7,"has_more":false}"#,
                        ),
                        ("GET", p) if p.starts_with("/api/v1/events") => (
                            "200 OK",
                            "text/event-stream",
                            "X-Outpost-Latest-Seq: 7\r\n",
                            "event: auth.revoked\ndata: {\"reason\":\"device_revoked\"}\n\n",
                        ),
                        ("POST", "/api/v1/drive/items/folders") => (
                            "201 Created",
                            "application/json",
                            "",
                            r#"{"id":"drv_folder_1","parent_id":"","name":"NewFolder","path":"NewFolder","kind":"folder","size_bytes":0,"write_etag":"etag-f1","modified_at":"2026-01-01T00:00:00Z"}"#,
                        ),
                        ("POST", "/api/v1/shares") => (
                            "201 Created",
                            "application/json",
                            "",
                            r#"{"id":"shr_1","item_id":"drv_1","label":"Team","permission":"read","status":"active","url":"/s/tok123","can_copy":true,"password_protected":false,"can_reveal_password":false,"view_count":0,"download_count":0,"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}"#,
                        ),
                        ("GET", p)
                            if p.starts_with("/api/v1/shares")
                                && p.contains("lifecycle=archived")
                                && p.contains("cursor=page2") =>
                        {
                            (
                                "200 OK",
                                "application/json",
                                "",
                                r#"{"items":[{"id":"shr_arch_2","item_id":"drv_1","label":"Old 2","permission":"read","status":"revoked","url":null,"can_copy":false,"password_protected":false,"can_reveal_password":false,"view_count":0,"download_count":0,"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}],"next_cursor":null}"#,
                            )
                        }
                        ("GET", p)
                            if p.starts_with("/api/v1/shares")
                                && p.contains("lifecycle=archived") =>
                        {
                            (
                                "200 OK",
                                "application/json",
                                "",
                                r#"{"items":[{"id":"shr_arch_1","item_id":"drv_1","label":"Old 1","permission":"read","status":"expired","url":null,"can_copy":false,"password_protected":false,"can_reveal_password":false,"view_count":0,"download_count":0,"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}],"next_cursor":"page2"}"#,
                            )
                        }
                        ("GET", p) if p.starts_with("/api/v1/shares") => (
                            "200 OK",
                            "application/json",
                            "",
                            r#"{"items":[{"id":"shr_1","item_id":"drv_1","label":"Team","permission":"read","status":"active","url":"/s/tok123","can_copy":true,"password_protected":false,"can_reveal_password":false,"view_count":0,"download_count":0,"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}],"next_cursor":null}"#,
                        ),
                        ("DELETE", "/api/v1/shares/shr_1") => {
                            ("204 No Content", "application/json", "", "")
                        }
                        ("POST", "/api/v1/oauth/revoke") => {
                            ("200 OK", "application/json", "", "{}")
                        }
                        ("POST", "/api/v1/oauth/token") => (
                            "400 Bad Request",
                            "application/json",
                            "",
                            r#"{"error":"invalid_grant","revocation_action":"wipe"}"#,
                        ),
                        _ => (
                            "404 Not Found",
                            "application/json",
                            "",
                            r#"{"error":"not_found"}"#,
                        ),
                    };

                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn http_instance_gateway_wraps_sync_sse_replay_shares_refresh_and_revoke() {
        let (base_url, server_handle) = spawn_mock_instance().await;
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(InstanceUrl::parse(&base_url).unwrap(), "usr_1").unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let content_store: Arc<dyn ContentStore> = Arc::new(OsManagedContentStore);
        let gateway = HttpInstanceGateway::default();

        // Runtime creates the single OfflineWriteEngine through the gateway factory so
        // it shares the gateway's exact DriveHttpClient / CA / device / protocol config.
        let offline_engine = gateway
            .create_offline_engine(OfflineEngineContext {
                account_key: key.clone(),
                storage: Arc::clone(&storage),
                content_store: Arc::clone(&content_store),
                replay_config: ReplayConfig::default(),
                clock: Arc::new(SystemClock),
                ca_cert_path: None,
            })
            .unwrap();

        let session = gateway
            .open_session(InstanceSessionContext {
                account_key: key.clone(),
                storage: Arc::clone(&storage),
                content_store: Arc::clone(&content_store),
                offline_engine: Arc::clone(&offline_engine),
                ca_cert_path: None,
            })
            .unwrap();

        // Meta & capabilities.
        let meta = session.get_instance_meta().await.unwrap();
        assert_eq!(meta.server_version, "1.2.0");
        let caps = session.get_capabilities("tok").await.unwrap();
        assert!(caps.allows_external_lookups());

        // Sync + SSE stream.
        let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(NoopOsSyncAdapter);
        let (step, mut stream) = session
            .sync_and_open_sse("tok", Arc::clone(&os_adapter))
            .await
            .unwrap();
        assert!(matches!(step, SyncStepResult::InitialSnapshot(_)));
        assert_eq!(stream.latest_seq(), Some(7));
        let ev = stream.next_event().await.unwrap().unwrap();
        let outcome = session
            .apply_sse_event("tok", ev, Arc::clone(&os_adapter))
            .await
            .unwrap();
        assert_eq!(
            outcome,
            SseEventOutcome::AuthRevoked {
                reason: "device_revoked".to_string()
            }
        );

        // Direct paused-mode SSE stream open.
        let mut paused_stream = session.open_events_stream("tok", None).await.unwrap();
        assert!(paused_stream.next_event().await.unwrap().is_some());

        // Runtime-owned OfflineWriteEngine replay.
        offline_engine
            .queue_create_folder(None, "NewFolder")
            .unwrap();
        let replay = session.replay_all("tok").await.unwrap();
        assert_eq!(replay.completed.len(), 1);

        // Share Links CRUD + archived pagination + copyable URL.
        let created = session
            .create_share(
                "tok",
                &CreateShareLinkRequest::new("drv_1").with_label("Team"),
            )
            .await
            .unwrap();
        assert_eq!(created.id, "shr_1");
        assert_eq!(
            session.copyable_share_url(&created),
            Some(format!("{base_url}/s/tok123"))
        );
        let listed = session
            .list_shares("tok", ShareLinkLifecycle::Current)
            .await
            .unwrap();
        assert_eq!(listed.len(), 1);
        let archived = session
            .list_shares("tok", ShareLinkLifecycle::Archived)
            .await
            .unwrap();
        assert_eq!(archived.len(), 2);
        assert_eq!(archived[0].id, "shr_arch_1");
        assert_eq!(archived[1].id, "shr_arch_2");
        session.revoke_share("tok", "shr_1").await.unwrap();

        // TokenRefreshPort feeds RevocationCoordinator with server-classified invalid_grant.
        let refresh_port = session.token_refresh_port();
        let err = refresh_port
            .refresh_tokens("dead-refresh", "attempt-1")
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            DriveError::OAuthInvalidGrant {
                revocation_action: Some(RevocationAction::Wipe),
                ..
            }
        ));

        // Token revocation.
        session.revoke_token("dead-refresh").await.unwrap();

        server_handle.abort();
    }
}
