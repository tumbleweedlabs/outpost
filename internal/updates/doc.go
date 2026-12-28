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
//     validated and forwarded to the Store seam.
//
// # Persistence & Deployment Notes
//
// ServerConfig.TempDir is required and should reside on the same filesystem as
// the durable Store (for example, <dataDir>/staging) so scratch containers do
// not rely on /tmp and durable stores can atomically rename PublishAsset.StagedPath
// out of the per-request staging directory during Store.PublishUpdate.
//
// Command entrypoints hosting Server should configure explicit http.Server
// timeouts (ReadHeaderTimeout, ReadTimeout, IdleTimeout).
package updates
