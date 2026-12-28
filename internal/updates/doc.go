// Package updates implements the standalone, stdlib-only Expo Updates Protocol v1
// HTTP service for Outpost mobile dogfooding.
//
// # Dependencies
//
// This package intentionally depends only on the Go standard library so the
// standalone outpost-updates binary compiles cleanly into a minimal scratch
// container with zero third-party Go modules.
//
// # HTTP Endpoints
//
//   - GET /healthz: unauthenticated readiness probe returning 200 OK JSON.
//   - GET /api/manifest: Expo Updates Protocol v1 manifest delivery.
//     Requires expo-protocol-version: 1, expo-platform ("ios" or "android"),
//     and expo-runtime-version. Optionally validates UUID headers
//     expo-current-update-id and expo-embedded-update-id, and SFV header
//     expo-expect-signature. Returns HTTP 204 No Content (with
//     expo-protocol-version: 1, empty body, and no Content-Type header) when no
//     compatible update exists or expo-current-update-id matches the active
//     update. Otherwise returns HTTP 200 OK with expo-protocol-version: 1,
//     expo-sfv-version: 0, cache-control: private, max-age=0, and a
//     multipart/mixed body containing a single "manifest" part carrying the
//     exact pre-signed manifest JSON bytes and part header
//     expo-signature: sig="<base64>", keyid="main", alg="rsa-v1_5-sha256".
//   - GET /api/assets/{sha256}: serves immutable content-addressed assets
//     (Cache-Control: public, max-age=31536000, immutable) keyed by strict
//     64-character lowercase hex SHA-256.
//   - POST /api/publish: Bearer-authenticated signed publish ingestion using
//     multipart/form-data with:
//   - "metadata" (JSON, unknown fields rejected): PublishMetadata carrying
//     platform, runtimeVersion, updateId, gitSha (40- or 64-char lowercase
//     hex), monotonic publishSequence (>0), and the canonical SFV signature
//     string ("signature" is the single authoritative signature field; if
//     the manifest part also carries an expo-signature header it must match).
//   - "manifest" (application/json): exact pre-signed UTF-8 manifest JSON
//     bytes. Outer metadata must match manifest.id, manifest.runtimeVersion,
//     and manifest.extra.expoClient.extra.outpostBuild.{gitSha,platform,publishSequence}.
//   - "asset:<64-lowercase-hex-sha256>": binary part for every unique asset
//     referenced by manifest.launchAsset and manifest.assets. Each asset's
//     SHA-256 hex digest and unpadded Base64URL hash are verified against
//     both the part name and the signed manifest.
//     Optional Idempotency-Key header (1-128 chars of [A-Za-z0-9._:-]) is
//     validated and forwarded to the Store seam. Atomically commits manifest,
//     staged assets, and delivery-state/{platform} (lastDeliveredKind: "ota").
//   - GET /api/fingerprints, GET /api/fingerprints/{platform},
//     PUT /api/fingerprints/{platform}: Bearer-authenticated native binary
//     fingerprint state per platform. Exact JSON contract (aligned across
//     tickets #1555, #1562, and #1567):
//     {"platform", "fingerprint", "buildNumber", "nativeGitSha", "uploadedAt",
//     "nativeSequence"}. PUT supports Idempotency-Key, rejects uploadedAt
//     timestamps more than 15 minutes in the future, enforces a strictly
//     monotonic per-platform nativeSequence and non-regressing buildNumber,
//     and atomically updates delivery-state/{platform}
//     (lastDeliveredKind: "native").
//   - GET /api/delivery-state, GET /api/delivery-state/{platform},
//     PUT /api/delivery-state/{platform}: Bearer-authenticated per-platform
//     delivery cursor with JSON fields:
//     {"platform", "lastDeliveredGitSha", "lastDeliveredKind",
//     "deliverySequence", "runtimeVersion", "updateId", "buildNumber",
//     "updatedAt"}. PUT supports Idempotency-Key and enforces a strictly
//     monotonic per-platform deliverySequence.
//
// # Monotonic Sequence Semantics
//
// Each platform maintains three independent strictly monotonic high-water marks:
//   - publishSequence (POST /api/publish)
//   - nativeSequence (PUT /api/fingerprints/{platform})
//   - deliverySequence (direct PUT /api/delivery-state/{platform})
//
// Separating these counters ensures delayed native builds with a valid higher
// nativeSequence are never blocked by intervening OTA publishes, and manual
// delivery-state repairs never lock out OTA publishes or native registrations.
// Both POST /api/publish and PUT /api/fingerprints/{platform} atomically
// advance delivery-state/{platform}.deliverySequence monotonically alongside
// their own commit.
//
// # Persistence, Retention & Deployment Notes
//
// FileStore implements Store with single-file atomic state commits (compact
// JSON temp file + fsync + rename + directory fsync), fsynced content-addressed
// assets, persisted Idempotency-Key deduplication (7-day TTL and 512-entry cap),
// and bounded 5x3 retention (latest 5 updates per active native runtime across
// the last 3 native runtimes per platform, always retaining the currently
// registered native fingerprint runtime) with a 30-day minimum unreferenced-asset
// grace window and lock-synchronized in-flight publish asset pinning so
// concurrent GC never deletes active blobs.
//
// ServerConfig.TempDir is required and should reside on the same filesystem as
// the durable Store (for example, FileStore.StagingDir() at <dataDir>/staging)
// so scratch containers do not rely on /tmp and FileStore can atomically rename
// PublishAsset.StagedPath into permanent storage during Store.PublishUpdate.
//
// Command entrypoints hosting Server should set http.Server ReadHeaderTimeout
// and IdleTimeout while leaving global ReadTimeout/WriteTimeout unset (0) so
// Server's per-endpoint http.ResponseController deadlines (30s for metadata/
// manifest/state endpoints, 10m for bulk asset downloads and publishes) govern
// transfer durations cleanly.
package updates
