# Research: Native OS Files Integration — iOS File Provider Extension & Android Storage Access Framework (`DocumentsProvider`)

**Tracking issue:** [#989](https://github.com/tumbleweedlabs/outpost/issues/989) (parent map [#975](https://github.com/tumbleweedlabs/outpost/issues/975); feeds grilling ticket [#986](https://github.com/tumbleweedlabs/outpost/issues/986))
**Status:** Complete (primary-source research)

---

## Executive Summary

1. **Both native OS file integrations are practical under Outpost's pure Expo CNG + local-build architecture (no EAS required), and neither requires restricted store permissions:**
   - **iOS:** Use the modern **`NSFileProviderReplicatedExtension`** protocol (iOS 16.0+) in a pure-Swift extension target (`com.tumbleweedlabs.outpost.fileprovider` / `.dev.fileprovider`), wired via `@bacons/apple-targets` (`type: "file-provider"`). Do **not** build a greenfield extension on legacy `NSFileProviderExtension` (iOS 11).
   - **Android:** Implement a Kotlin **`android.provider.DocumentsProvider`** inside a local Expo Module (`mobile/modules/outpost-documents-provider/`) whose `AndroidManifest.xml` is auto-merged by Gradle with `android:authorities="${applicationId}.documents"`. It requires **zero** storage permissions (no `MANAGE_EXTERNAL_STORAGE`, no `READ_MEDIA_*`) and zero Google Play Services, making it clean for both Google Play and future F-Droid builds.
2. **Five concrete Outpost backend contract subtleties directly affect both providers** (verified in `internal/drive/` and `internal/httpapi/`):
   - **`ContentETag` vs. `WriteETag` split on Local Storage:** On Local Disk Workspaces, `GET /api/v1/drive/items/{id}/download` (and `/content`, `/metadata`) returns `ContentETag`, while `POST /api/v1/drive/items/upload?collision=replace` and TUS `If-Match` validate **`WriteETag`** (`internal/drive/storage_backend_local.go:92-93`, `internal/drive/storage_backend.go:33-34`). Sending a downloaded `ContentETag` in `If-Match` fails with `412 version_conflict` on every local-disk Workspace.
   - **Missing `write_etag` / `etag` and `mime_type` on `drive.Item`:** `GET /api/v1/drive/items` and `GET /api/v1/drive/items/{id}` (`internal/drive/browse.go:16-32`) omit both `etag` and `mime_type`, and `GET /api/v1/sync/changes` emits `etag: null` for `pillar: "drive"` (`internal/drive/index.go:216-220`). Both providers need MIME/UTType inference (or a small additive `mime_type` + `write_etag` field on `drive.Item`) to avoid extra per-file HTTP round-trips.
   - **Use `/download`, not `/content`:** Raw byte retrieval must use `GET /api/v1/drive/items/{id}/download` (`internal/httpapi/drive_download.go:29-85`), which supports `HEAD`, `Range`, `If-Range`, and `If-Match` without `/content`'s preview inspection overhead or MIME/CSP rewriting.
   - **S3 mutations can return `202 Accepted`:** Rename, move/copy, trash, restore, and permanent delete return `202 Accepted` (`Location: /api/v1/jobs/{job_id}`) on S3 Workspaces (`internal/httpapi/drive_jobs.go:48-67`), so native provider code must poll `GET /api/v1/jobs/{id}` to completion.
   - **Thumbnails are async (`202 Accepted`):** `GET /api/v1/drive/items/{id}/thumbnail` returns `202` + `Retry-After: 1` while generating (`internal/httpapi/drive_thumbnail.go:71-76`).
3. **Critical iOS `NSFileProviderReplicatedExtension` architectural truth (from Nextcloud's production post-mortems):**
   - Legacy `NSFileProviderExtension` causes severe, chronic sync bugs (lost rapid Office/Word saves, stuck upload/download sheets, disappearing files — [nextcloud/ios#4521](https://github.com/nextcloud/ios/issues/4521)).
   - However, `NSFileProviderReplicatedExtension` on iOS has one major non-obvious trade-off: **automatic background discovery of remote changes made on other devices requires APNs PushKit `.fileProvider` notifications** (`apns-topic: <bundle-id>.pushkit.fileprovider`), because iOS suspends the main app ([nextcloud/ios#943](https://github.com/nextcloud/ios/issues/943#issuecomment-5436257376), [Apple: Send push notifications to your File Provider extension](https://developer.apple.com/documentation/fileprovider/replicated-file-provider-extension)). Without `.fileProvider` pushes in v1, Files app still works cleanly via **on-demand container enumeration on folder open, pull-to-refresh, and `signalEnumerator(for: .workingSet)` whenever the main Outpost app syncs** — and Outpost's planned zero-content push relay (#977/#984) provides a clean upgrade path if background Files push is desired later.
4. **Android credential sharing requires a small shared native store rather than parsing `expo-secure-store` internals:** `DocumentsProvider` runs in the main app's OS process by default, so an in-process mutex works, but `expo-secure-store` stores a private JSON envelope in `SharedPreferences("SecureStore")` with custom Android Keystore aliases (`SecureStoreModule.kt:360-383`). A small shared native `outpost-auth-store` Expo Module (Android Keystore AES-GCM on Android; shared Keychain Access Group + App Group `flock` on iOS) cleanly serves the JS app, iOS NSE/Share/File Provider extensions, and Android FCM/`DocumentsProvider`.
5. **Recommended wave placement:** Ship both iOS File Provider and Android `DocumentsProvider` in **Wave 4 (OS Integration)** — not Wave 3 — while laying four lightweight foundations in Waves 1–3 (`outpost-auth-store`, `outpost-tus`, a small backend additive `write_etag` field on `drive.Item` + Drive SQLite cache schema, and the `@bacons/apple-targets` Xcode/CI pipeline proved out by Wave 2's NSE).

---

## 1. Outpost Backend API Audit & Mapping Gaps

Every File Provider / `DocumentsProvider` operation was verified directly against Outpost's Go backend (`internal/httpapi/` and `internal/drive/`).

### 1.1 Endpoint Mapping Table

| OS Files Capability | Outpost HTTP Endpoint | Exact Backend Source | Notes / Subtle Behavior |
|---|---|---|---|
| List folder children | `GET /api/v1/drive/items?parent_id=<id>&cursor=<c>&limit=200` | `internal/httpapi/drive.go:86-105` | Returns `X-Outpost-Latest-Seq` header + cursor pagination (max 200). Omit `parent_id` for Workspace root. `drive.Item` omits `etag` and `mime_type`. |
| Stat / inspect single item | `GET /api/v1/drive/items/{id}` | `internal/httpapi/drive.go:107-123` | Returns `X-Outpost-Latest-Seq`. On S3 Workspaces, triggers live `Stat` reconciliation (`internal/drive/browse.go:117-136`). |
| Download file bytes (full or `Range`) | `GET` / `HEAD /api/v1/drive/items/{id}/download` | `internal/httpapi/drive_download.go:29-85,148-171` | Streams raw bytes (`application/octet-stream`), sets strong `ETag` (`ContentETag`), supports `Range`, `If-Range`, `If-Match`, `If-None-Match` via `http.ServeContent`. Folder IDs return a ZIP (`Accept-Ranges: none`) — never call `/download` on a folder in a provider. |
| Simple upload (≤25 MiB server limit; ≤5 MiB mobile client threshold per #978/#983) | `POST /api/v1/drive/items/upload?name=<n>&parent_id=<id>&collision=<keep_both\|replace>` | `internal/httpapi/drive_upload.go:28-130`, `internal/drive/upload.go:21` | `Content-Type: application/octet-stream`. Create-only by default (`409 already_exists`). `collision=keep_both` auto-numbers duplicates. `collision=replace` **requires** `If-Match: "<WriteETag>"` (`428 if_match_required` if missing; `412 version_conflict` if stale) and **preserves the stable `itm_...` ID** (`internal/drive/mutation.go:434-443`). Supports 24h `Idempotency-Key` UUID. |
| Resumable upload (>5 MiB mobile threshold) | `POST /api/v1/uploads`, `HEAD`/`PATCH`/`DELETE /api/v1/uploads/{id}` (tus v1.0.0) | `internal/httpapi/drive_tus.go:24-301`, `internal/drive/upload.go:22-23` | Extensions: `creation,termination,expiration` (24h TTL, default 16 MiB chunk hint). `Upload-Metadata` base64 keys: `filename` (req), `parent_id`, `collision`. `If-Match` + `Idempotency-Key` on `POST`. Final `PATCH` (`204`) and post-commit `HEAD` (`200`) return `ETag` (`WriteETag`) + `X-Outpost-Item-Id` (`drive_tus.go:204-206,261-263`). |
| Create folder | `POST /api/v1/drive/items/folders` | `internal/httpapi/drive.go:134-169` | JSON `{parent_id?, name, reuse_existing?}` + optional `Idempotency-Key`. Returns `201` (or `200` if `reuse_existing: true`). |
| Rename file or folder | `PATCH /api/v1/drive/items/{id}` | `internal/httpapi/drive.go:171-180` | JSON `{name}`. Returns `200 RenameResult` (local) or **`202 Accepted` + `Location: /api/v1/jobs/{id}`** (S3). |
| Move or copy | `POST /api/v1/drive/items/transfer` | `internal/httpapi/drive.go:182-192` | JSON `{destination_id?, item_ids, operation: "move"\|"copy"}`. Omit `destination_id` for root. Returns `200 TransferResult` (local) or **`202 Accepted`** (S3). |
| Trash / Restore / Permanent Delete | `POST /api/v1/drive/trash`, `POST /api/v1/drive/trash/{id}/restore`, `DELETE /api/v1/drive/trash/{id}` | `internal/httpapi/drive_trash.go:37-102` | Returns `204` / `200` (local) or **`202 Accepted`** (S3). Note: there is no single-call permanent delete of an active item; trashing moves it to Trash first. |
| Delta sync (sync anchor) | `GET /api/v1/sync/changes?since=<seq>&pillars=drive&limit=200` | `internal/httpapi/router.go:463-537`, `internal/sync/sync.go:229-290` | Monotonic per-Workspace `seq` (`int64`). Returns `items[]` (`op: "upsert"\|"delete"`, `resource_id`, `parent_id`), `latest_seq`, `has_more`. Expired cursor returns **`410 Gone` (`code: "sync_cursor_expired"`)** with `pruned_before_seq` and `latest_seq`. |
| Search | `GET /api/v1/drive/search?q=<query>&folder_id=<id>&limit=200` | `internal/httpapi/drive_search.go:15-65` | SQLite FTS5 across filenames, paths, tags, and extracted text; supports `folder_id` scoping and cursor pagination. |
| Thumbnails | `GET /api/v1/drive/items/{id}/thumbnail?version=<ContentETag>` | `internal/httpapi/drive_thumbnail.go:20-82` | Up to 400 px longest edge (`image/png`, `image/jpeg`, or `image/webp`). Returns **`202 Accepted` (`Retry-After: 1`)** if pending, `415 thumbnail_unsupported` if ineligible, `503 thumbnail_busy` (`Retry-After: 1`) if queue is full. |

### 1.2 Five Concrete Backend Subtleties & Recommended Small Fixes

1. **`ContentETag` vs. `WriteETag` split on Local Disk (`internal/drive/storage_backend.go:33-34`, `storage_backend_local.go:92-93,202-208`):**
   - On S3, `ContentETag == WriteETag == s3ContentETag(meta)` (`storage_backend_s3.go:76-85`).
   - On Local Disk, `ContentETag = sha256(selfWriteFingerprint)` (`content.go:165-169`), whereas `WriteETag = sha256(workspaceID + "\0" + relPath + "\0" + selfWriteFingerprint)` (`upload.go:145-148`).
   - **Impact:** If a File Provider or `DocumentsProvider` opens a file via `GET /download`, stores its `ETag` header as the item's `baseVersion`, and later uploads an in-place edit using `If-Match: <that ETag>`, Outpost rejects it with **`412 Precondition Failed (version_conflict)`** on every local-disk Workspace!
   - **Recommendation:** Either (a) add a lightweight optional `write_etag` (or unify `ETag` / return `X-Outpost-Write-ETag` on `GET /download` and `drive.Item`) in a tiny additive backend change before Wave 4, **or** (b) have the provider treat a `412` where the returned conflict `updated_at` matches the previously observed `modified_at` as a `WriteETag` bootstrap rather than a real conflict (fragile if two edits occur within the same timestamp). Option (a) is far cleaner and also benefits the main mobile Drive client.
2. **`drive.Item` omits `etag` and `mime_type` (`internal/drive/browse.go:16-32`):**
   - Both iOS (`NSFileProviderItem.contentType` / `itemVersion.contentVersion`) and Android (`Document.COLUMN_MIME_TYPE`) require a content type during folder enumeration.
   - Without `mime_type` on `drive.Item`, mobile providers must derive `UTType(filenameExtension:)` (iOS) and `MimeTypeMap.getSingleton().getMimeTypeFromExtension(...)` (Android) locally from `item.name`, falling back to `UTType.data` / `application/octet-stream`. That is fast and zero-RTT, and matches what `drive.Item` is designed for (cheap SQLite index reads without opening every file on disk).
   - For `NSFileProviderItemVersion.contentVersion` on iOS, `"v1:\(sizeBytes):\(modifiedAt)"` (using Go's RFC3339Nano `modified_at` + `size_bytes`) works cleanly when `etag` isn't on `drive.Item`, while `metadataVersion` can hash `(name, parent_id, starred, trashed)`.
3. **`GET /api/v1/sync/changes` omits `etag` for Drive items (`internal/drive/index.go:216-220`):**
   - `appendChange` records `{seq, pillar: "drive", resource_type: "item", resource_id, parent_id, op}` with `ETag: ""`.
   - Therefore, on receiving `op: "upsert"` in `enumerateChanges`, the File Provider must fetch `GET /api/v1/drive/items/{id}` (or re-list affected `parent_id`s in batch via `GET /api/v1/drive/items?parent_id=...` when many items in the same folder change!) to obtain fresh metadata. Batching by `parent_id` avoids N+1 HTTP storms.
4. **S3 `202 Accepted` async mutations (`internal/httpapi/drive_jobs.go:48-67`):**
   - On S3 Workspaces, `rename`, `move`/`copy`, and `trash` return `202` with `{job_id}` and `Location: /api/v1/jobs/{id}`.
   - Both `NSFileProviderReplicatedExtension` (`modifyItem`, `deleteItem`) and Android `DocumentsProvider` (`renameDocument`, `moveDocument`, `deleteDocument`) expect the call to reflect completion before returning. Native clients must implement a bounded poll loop on `GET /api/v1/jobs/{id}` (e.g., 250 ms → 500 ms → 1 s backoff up to ~20 s; if still running, return retryable error / refresh on next sync).
5. **Cross-platform filename rules (`internal/httpapi/drive.go:256-257`):**
   - Outpost rejects invalid cross-platform names (`422 invalid_name`) and case/Unicode equivalent duplicates (`409 already_exists`). Both providers must map `409` → `NSFileProviderError.filenameCollision` (iOS) or `collision=keep_both` (Android `createDocument`), and `422 invalid_name` → clear user-facing error.

---

## 2. iOS File Provider (`NSFileProviderReplicatedExtension` vs. Legacy `NSFileProviderExtension`)

### 2.1 Modern Replicated vs. Legacy Non-Replicated on iOS 16 / 17 / 18+

Apple introduced the File Provider framework in iOS 11 with the non-replicated `NSFileProviderExtension` class, redesigned it as **`NSFileProviderReplicatedExtension`** in macOS 11 (WWDC20/21), and brought **`NSFileProviderReplicatedExtension`** to **iOS 16.0+ / iPadOS 16.0+** ([Apple: Replicated File Provider extension](https://developer.apple.com/documentation/fileprovider/replicated-file-provider-extension), [Apple: `NSFileProviderReplicatedExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension)).

| Dimension | `NSFileProviderReplicatedExtension` (iOS 16+) | Legacy `NSFileProviderExtension` (iOS 11+) |
|---|---|---|
| **Apple availability & status** | **iOS 16.0+**, iPadOS 16.0+, macOS 11.0+, visionOS 1.0+. Apple's recommended architecture; receives all new features. | iOS 11.0+. Not formally removed on iOS, but **explicitly disallowed on macOS** ([Apple: `NSFileProviderExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderextension)), with key sub-APIs (`documentStorageURL`, `writePlaceholder`) deprecated since iOS 11. |
| **Who owns local disk copies & eviction?** | **The OS (`fileproviderd`)** owns materialized files, APFS disk cache, automatic space-pressure eviction, and the pending-upload queue. | **Your extension** manually owns files inside `<App Group>/File Provider Storage/`, placeholders (`providePlaceholder`), upload queues, and eviction. |
| **Edit-in-place & rapid saves (Word/Pages/PDF)** | `fileproviderd` coalesces rapid edits locally and calls `modifyItem(_:baseVersion:changedFields:contents:...)` reliably with retry & conflict version tracking. | Notorious source of lost edits, stuck upload sheets, and disappearing files (see [nextcloud/ios#4521](https://github.com/nextcloud/ios/issues/4521)). |
| **Required principal class** | `NSObject` conforming to `NSFileProviderReplicatedExtension` (which refines `NSFileProviderEnumerating`). Must **not** subclass `NSFileProviderExtension` (doing so triggers `beginRequestWithExtensionContext:` crashes). | Subclass of `NSFileProviderExtension`. |
| **Info.plist keys** | `NSExtensionPointIdentifier = com.apple.fileprovider-nonui`, `NSExtensionPrincipalClass`, `NSExtensionFileProviderSupportsEnumeration = true`. **Omit** `NSExtensionFileProviderDocumentGroup` (system owns storage). | Same `NSExtensionPointIdentifier`, plus **requires** `NSExtensionFileProviderDocumentGroup = <App Group ID>`. |
| **Background remote-change discovery on iOS** | Designed around **PushKit `.fileProvider` pushes** (`<bundle-id>.pushkit.fileprovider`) or main-app `signalEnumerator(for: .workingSet)`. Without `.fileProvider` push, remote changes appear when opening/pull-to-refreshing in Files or after main-app sync. | Same limitation (iOS suspends main app), except container enumeration is called on folder open in Files app. |
| **Debugging & state ownership** | Harder to inspect (`fileproviderd` owns the replicated DB; requires domain remove/re-add debug action and `os_log`). | Easier to inspect files in App Group container, at the cost of owning every race condition. |
| **Verdict for Outpost** | **Recommended.** Greenfield iOS 16+/17+ app with no legacy bookmarks to migrate. | **Do not adopt.** High ongoing bug burden and dead-end API. |

### 2.2 Required & Optional Protocols on iOS 16+

Verified against Apple Developer Documentation ([`NSFileProviderReplicatedExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension), [`NSFileProviderThumbnailing`](https://developer.apple.com/documentation/fileprovider/nsfileproviderthumbnailing), [`NSFileProviderPartialContentFetching`](https://developer.apple.com/documentation/fileprovider/nsfileproviderpartialcontentfetching), [`NSFileProviderSearching`](https://developer.apple.com/documentation/fileprovider/nsfileprovidersearching)):

**Required for v1 (`NSFileProviderReplicatedExtension` + `NSFileProviderEnumerating`):**
- `required init(domain: NSFileProviderDomain)` & `func invalidate()`
- `func item(for identifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress`
- `func fetchContents(for itemIdentifier: NSFileProviderItemIdentifier, version requestedVersion: NSFileProviderItemVersion?, request: NSFileProviderRequest, completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress`
  - **Critical same-volume constraint:** The downloaded temporary file URL handed to `completionHandler` **must** live in `NSFileProviderManager(for: domain)!.temporaryDirectoryURL()` (same APFS volume as `fileproviderd`'s replicated storage), otherwise the system fails with `NSFileProviderError.cannotSynchronize` ([Apple: `temporaryDirectoryURL()`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/temporarydirectoryurl())).
  - If the main app's 2 GiB LRU cache / offline pin already holds the matching file version inside the App Group container on the same APFS data volume, an APFS copy-on-write clone (`FileManager.copyItem`) into `temporaryDirectoryURL()` avoids both network transfer and duplicate disk blocks.
- `func createItem(basedOn itemTemplate: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?, options: NSFileProviderCreateItemOptions, request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress`
  - Handles both **folder creation** (`itemTemplate.contentType == .folder` → `POST /api/v1/drive/items/folders`) and **saving/copying files into Outpost** ("Save to Files" → Outpost, AirDrop/Safari/Share → Outpost) via simple upload (≤5 MiB) or native `TUSKit` (>5 MiB).
  - Returns the server-assigned `itm_...` identifier on the returned `NSFileProviderItem`; `fileproviderd` transparently remaps its local placeholder ID to Outpost's canonical `itm_...` ID!
- `func modifyItem(_ item: NSFileProviderItem, baseVersion version: NSFileProviderItemVersion, changedFields: NSFileProviderItemFields, contents newContents: URL?, options: NSFileProviderModifyItemOptions, request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress`
  - Inspects `changedFields` bitmask:
    - `.contents` → upload replacement with `collision=replace` + `If-Match: <WriteETag>` (preserves `itm_...` ID).
    - `.filename` → `PATCH /api/v1/drive/items/{id}`.
    - `.parentItemIdentifier` → `POST /api/v1/drive/items/transfer` (`operation: "move"`). Note: when a single `modifyItem` changes **both** `.parentItemIdentifier` and `.filename` (common during rename+move or Office atomic save swaps!), execute move + rename sequentially and return the final item.
    - `.trashed` (if Trash support is enabled via `NSFileProviderItemCapabilities.allowsTrashing`) → `POST /api/v1/drive/trash` or `POST /api/v1/drive/trash/{id}/restore`.
- `func deleteItem(identifier: NSFileProviderItemIdentifier, baseVersion version: NSFileProviderItemVersion, options: NSFileProviderDeleteItemOptions, request: NSFileProviderRequest, completionHandler: @escaping (Error?) -> Void) -> Progress`
  - Maps to `POST /api/v1/drive/trash` (soft-trash, matching Outpost Drive UX) or `DELETE /api/v1/drive/trash/{id}` when emptying the iOS Files "Recently Deleted" container if `.trashContainer` is exposed.
- `func enumerator(for containerItemIdentifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator`
  - Handles `.rootContainer` (`parent_id=""`), any folder `itm_...` (`parent_id=<id>`), and **`.workingSet`** (`NSFileProviderWorkingSetContainerItemIdentifier`).
  - `enumerateItems(for:startingAt:)` maps `NSFileProviderPage` directly to Outpost's opaque `cursor` (`limit=200`).
  - `currentSyncAnchor(completionHandler:)` returns the UTF-8 encoded `latest_seq` (`int64`) from `GET /api/v1/sync/changes` or `X-Outpost-Latest-Seq`.
  - `enumerateChanges(for:from:)` calls `GET /api/v1/sync/changes?since=<seq>&pillars=drive&limit=200`. On HTTP **`410 Gone` (`sync_cursor_expired`)**, immediately report **`NSFileProviderError(.syncAnchorExpired)`** (`NSFileProviderChangeObserver.finishEnumeratingWithError`), which tells `fileproviderd` to discard its anchor and perform a clean full re-enumeration ([Apple: `NSFileProviderError.Code.syncAnchorExpired`](https://developer.apple.com/documentation/fileprovider/nsfileprovidererror/code/syncanchorexPIRED)).

**Optional Protocols (iOS 16+ availability verified):**
- **`NSFileProviderThumbnailing`** (iOS 16.0+): `fetchThumbnails(for:requestedSize:perThumbnailCompletionHandler:completionHandler:)`. Maps to `GET /api/v1/drive/items/{id}/thumbnail`. Must handle `202 Accepted` with brief bounded retry (1–2 retries) or return `nil` (Files falls back to generic UTType icon without blocking enumeration). **Recommend Wave 4 polish or post-v1** (small surface, high visual polish).
- **`NSFileProviderPartialContentFetching`** (iOS 16.0+): `fetchPartialContents(for:version:request:minimalRange:aligningTo:options:completionHandler:)`. Maps cleanly to Outpost's `Range` + `If-Range` support on `/download`, enabling scrubbing large videos/PDFs without full download. **Recommend post-v1.**
- **`NSFileProviderIncrementalContentFetching`** (iOS 16.0+): Outpost has no binary-delta download API, so **not applicable**.
- **`NSFileProviderSearching`** (iOS 11.0+): Exposes server-side search inside the Files app search bar via `GET /api/v1/drive/search`. **Recommend post-v1** (Files app already searches enumerated/working-set items locally).

### 2.3 Error & Conflict Mapping (`NSFileProviderError`)

| Outpost API Failure | iOS File Provider Error / Behavior |
|---|---|
| `401 Unauthorized` + refresh `invalid_grant` / missing Keychain creds | `NSFileProviderError(.notAuthenticated)` — Files app displays a "Sign in" / authentication banner. |
| Network offline / DNS / timeout / `503 drive_indexing` | `NSFileProviderError(.serverUnreachable)` — `fileproviderd` automatically retries with exponential backoff. |
| `404 not_found` | `NSFileProviderError(.noSuchItem)` |
| `409 already_exists` on `createItem` / rename / move | `NSFileProviderError(.filenameCollision)` (attach colliding `NSFileProviderItem` in `userInfo[NSFileProviderErrorItemKey]` when available so iOS can prompt "Replace / Keep Both"). |
| `412 version_conflict` on `modifyItem` (`If-Match` stale) | If `options.contains(.failOnConflict)` (enabled via `NSExtensionFileProviderSupportsFailingUploadOnConflict = true` in `Info.plist`) or if keeping both: either fail conflict / upload as `collision=keep_both` conflict copy (e.g. `"Report (conflict).docx"`) and signal `.workingSet` so the user never loses edits. |
| `410 sync_cursor_expired` on `enumerateChanges` | `NSFileProviderError(.syncAnchorExpired)` — triggers clean OS re-enumeration. |
| Invalid / stale pagination `cursor` | `NSFileProviderError(.pageExpired)` — restarts folder enumeration from page 1. |
| `403 storage_read_only` | Expose items without `.allowsWriting` / `.allowsAddingSubItems` / `.allowsDeleting` capabilities where known; return `NSFileProviderError(.notAuthenticated)` or `CocoaError(.fileWriteNoPermission)` on write attempts. |

### 2.4 Domain Registration & Sign-Out Teardown (`NSFileProviderDomain`)

- **On sign-in:** Construct `NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier(rawValue: stableKey), displayName: displayName)` and call `try await NSFileProviderManager.add(domain)` from the main app (exposed via a tiny Swift Expo Module).
  - **Domain identifier:** Use a deterministic, opaque, URL-safe key derived from `sha256(normalizedInstanceURL + "\0" + userID)` (never raw email/URL with slashes or colons).
  - **`displayName`:** Use Outpost's `instance_name` (from `GET /api/v1/meta`, e.g. `"Acme Outpost"`) or `"Outpost"` (for single-account v1, the Files app sidebar already displays the app name `"Outpost"` above/beside the domain; when only one domain exists, iOS displays the app's `CFBundleDisplayName` and shows `domain.displayName` when multiple domains exist).
- **On explicit sign-out or remote revocation (`401` + refresh `invalid_grant`):**
  1. Call `try await NSFileProviderManager.remove(domain, mode: .removeAll)` (or `NSFileProviderManager.removeAllDomains()`), which instructs `fileproviderd` to delete all replicated files and metadata for that domain ([Apple: `NSFileProviderManager.DomainRemovalMode`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/domainremovalmode)).
  2. Wipe the shared Keychain item and App Group Drive caches (consistent with #981).
  3. **If revoked remotely while offline (before main app runs):** The extension itself detects `401` + refresh `invalid_grant` under the App Group `flock` mutex, wipes the Keychain token, and returns `NSFileProviderError(.notAuthenticated)` on all extension calls until the user opens the main app (which completes domain removal or re-auth).

### 2.5 Extension Constraints, Jetsam Memory Ceiling & Expo CNG Wiring (Without EAS)

- **Hard Jetsam memory ceiling (~15–20 MB on physical iOS devices):**
  - Unlike the Xcode Simulator (which does not enforce Jetsam), physical iOS devices terminate File Provider extensions with `per-process-limit` OOM crashes around **~20 MB** RSS ([Apple Developer Forums](https://developer.apple.com/forums/tags/fileprovider), confirmed in Proton Drive iOS's `FileProviderMemoryMonitoringResource` in `ProtonDrive-iOS/ProtonDriveFileProvider/FileProviderExtension.swift:70`).
  - **Strict engineering rules:**
    1. **Pure Swift only** — never boot Hermes or React Native inside the File Provider extension.
    2. **Zero in-memory file buffering** — always stream downloads via `URLSession.downloadTask` directly into `temporaryDirectoryURL()` and uploads via `URLSession.uploadTask(with:fromFile:)` (≤5 MiB) or streaming disk-chunked `TUSKit` (>5 MiB).
    3. **Bounded enumeration pages** — cap `GET /api/v1/drive/items` and `/sync/changes` at `limit=100..200`, decode compact Swift `Codable` structs, and release immediately.
    4. **SQLite WAL (or stateless HTTP + thin cache), never Realm** — note Nextcloud engineer `i2h3`'s warning (`nextcloud/ios#943`): iOS can spawn multiple extension processes (e.g., main Files app + third-party `UIDocumentPickerViewController` sheet), so any shared App Group SQLite DB must use WAL mode + `busy_timeout` + careful coordination (and Realm is EOL).
    5. **Shared auth token refresh under App Group `flock` mutex** — reuses the exact Swift Keychain + `flock` + double-checked re-read helper established in #981/#984 so concurrent extension/main-app refreshes never trip Outpost's 20-second `refreshGrace` token-family revocation.
- **Exact Expo CNG configuration with `@bacons/apple-targets` (no EAS):**
  - Verified directly in [`EvanBacon/expo-apple-targets/packages/apple-targets/src/target.ts:182-187,606-614`](https://github.com/EvanBacon/expo-apple-targets/blob/main/packages/apple-targets/src/target.ts) and [`config.ts:57-144`](https://github.com/EvanBacon/expo-apple-targets/blob/main/packages/apple-targets/src/config.ts):
  - `@bacons/apple-targets` natively supports **`type: "file-provider"`**!
    - Automatically sets `NSExtensionPointIdentifier = com.apple.fileprovider-nonui`, `NSExtensionPrincipalClass = $(PRODUCT_MODULE_NAME).FileProviderExtension`, and `NSExtensionFileProviderSupportsEnumeration = true`.
    - Sets `appGroupsByDefault: true` (inherits `group.com.tumbleweedlabs.outpost` / `.dev`).
    - Supports relative `bundleIdentifier: ".fileprovider"` → auto-expands to `com.tumbleweedlabs.outpost.fileprovider` (release) and `com.tumbleweedlabs.outpost.dev.fileprovider` (dev).
  - **Three small config gotchas to handle explicitly in `mobile/targets/file-provider/expo-target.config.js`:**
    1. **`deploymentTarget` defaults to `"18.0"`** (`config.ts:116`) — explicitly set `deploymentTarget: "16.0"` (or match app minimum, e.g. `"16.0"` / `"17.0"`).
    2. **`frameworks` defaults to `["UniformTypeIdentifiers"]`** (`target.ts:184`) — explicitly set `frameworks: ["FileProvider", "UniformTypeIdentifiers"]`.
    3. **`keychain-access-groups`** is written through by `writeGeneratedEntitlements` (`entitlements.ts:59-69`) — declare `"keychain-access-groups": ["$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.shared"]` (or `.dev.shared` for dev) in `entitlements`. Note: **no special restricted Apple entitlement** is required for production File Provider extensions (`com.apple.developer.fileprovider.testing-mode` is strictly for local testing mode).
  - **Signing compatibility with #988 (no EAS):**
    - One extra child App ID (`com.tumbleweedlabs.outpost.fileprovider` + `.dev.fileprovider`) registered in Apple Developer Portal with **App Groups** and **Keychain Sharing** capabilities enabled.
    - Signed with the **same single Apple Distribution `.p12` + ASC `.p8`** via `xcodebuild -allowProvisioningUpdates` in the ephemeral CI Keychain established in #988 — zero changes to the signing model.

---

## 3. Android Storage Access Framework (`DocumentsProvider`)

### 3.1 Architecture, Manifest & Capabilities

On Android, OS-level file integration is provided by subclassing **`android.provider.DocumentsProvider`** (available since Android 4.4 / API 19; [Android Developers: Create a custom documents provider](https://developer.android.com/guide/topics/providers/create-document-provider)).

#### Manifest Declaration (Auto-Merged via Local Expo Module)

Placing the Kotlin implementation inside a local Expo Module (`mobile/modules/outpost-documents-provider/android/src/main/AndroidManifest.xml`) lets Android Gradle's Manifest Merger automatically merge the `<provider>` into the generated app manifest on every `npx expo prebuild` without editing `mobile/android/` ([Expo Modules Android documentation](https://docs.expo.dev/modules/module-api/)):

```xml
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application>
        <provider
            android:name="com.tumbleweedlabs.outpost.documentsprovider.OutpostDocumentsProvider"
            android:authorities="${applicationId}.documents"
            android:exported="true"
            android:grantUriPermissions="true"
            android:permission="android.permission.MANAGE_DOCUMENTS">
            <intent-filter>
                <action android:name="android.content.action.DOCUMENTS_PROVIDER" />
            </intent-filter>
        </provider>
    </application>
</manifest>
```

- **`android:authorities="${applicationId}.documents"`:** Automatically resolves to `com.tumbleweedlabs.outpost.documents` (release) and `com.tumbleweedlabs.outpost.dev.documents` (dev) so both variants install side-by-side without authority collisions (identical pattern to [Proton Drive Android `AndroidManifest.xml:25`](https://github.com/ProtonDriveApps/android-drive/blob/main/drive/documentsprovider/data/src/main/AndroidManifest.xml)).
- **`android:permission="android.permission.MANAGE_DOCUMENTS"`:** Restricts direct binding to the Android system (`DocumentsUI` / Files app); third-party apps only access Outpost files through scoped URI grants from `ACTION_OPEN_DOCUMENT`, `ACTION_CREATE_DOCUMENT`, and `ACTION_OPEN_DOCUMENT_TREE`.

#### Required & Optional Methods and Flags

- **Root Flags (`DocumentsContract.Root`):**
  - Set `FLAG_SUPPORTS_CREATE` (allows "Save to Outpost" via `ACTION_CREATE_DOCUMENT` and new folder creation), `FLAG_SUPPORTS_IS_CHILD` (required for `ACTION_OPEN_DOCUMENT_TREE`), and optionally `FLAG_SUPPORTS_SEARCH` (maps to `GET /api/v1/drive/search`).
  - **Do NOT set `FLAG_LOCAL_ONLY`** — Outpost Drive is cloud-backed; setting `FLAG_LOCAL_ONLY` falsely tells apps like `EXTRA_LOCAL_ONLY` pickers that files require no network.
- **Document Flags (`DocumentsContract.Document`):**
  - Folders (`MIME_TYPE_DIR`): `FLAG_DIR_SUPPORTS_CREATE | FLAG_SUPPORTS_RENAME | FLAG_SUPPORTS_DELETE | FLAG_SUPPORTS_MOVE` (omit write flags if Workspace is read-only).
  - Files: `FLAG_SUPPORTS_WRITE | FLAG_SUPPORTS_RENAME | FLAG_SUPPORTS_DELETE | FLAG_SUPPORTS_MOVE | FLAG_SUPPORTS_COPY` (+ `FLAG_SUPPORTS_THUMBNAIL` for image/PDF/video MIME types when thumbnails are enabled).
- **Core Methods:**
  - `queryRoots(projection)`: Returns 1 row when signed in (`COLUMN_ROOT_ID = workspaceId`, `COLUMN_DOCUMENT_ID = "root"`, `COLUMN_TITLE = "Outpost"`, `COLUMN_SUMMARY = instanceName / account`, `COLUMN_ICON`, `COLUMN_FLAGS`), or an **empty `MatrixCursor`** when signed out. **Never perform blocking network I/O inside `queryRoots`** — `DocumentsUI` queries all providers synchronously when opening the navigation drawer, so blocking network I/O causes ANRs/drawer freezes.
  - `queryDocument(documentId, projection)`: Returns metadata row from local SQLite Drive cache (refreshing from `GET /api/v1/drive/items/{id}` on cache miss).
  - `queryChildDocuments(parentDocumentId, projection, sortOrder)`: Returns cached children immediately in a `MatrixCursor` with `cursor.setNotificationUri(resolver, childUri)` and `Bundle(EXTRA_LOADING to true)` while launching a coroutine on `Dispatchers.IO` to catch up via `GET /api/v1/sync/changes?since=<seq>&pillars=drive` (or `GET /api/v1/drive/items?parent_id=...` on cache miss / `410`), then calls `contentResolver.notifyChange(childUri, null)` (verified pattern in [Nextcloud Android `DocumentLister.kt:36-98`](https://github.com/nextcloud/android/blob/master/app/src/main/java/com/owncloud/android/providers/documentstorage/query/DocumentLister.kt)).
  - `openDocument(documentId, mode, signal)`: Handles `"r"` (read) and `"w"`/`"wt"`/`"rw"` (write/edit). Respects `CancellationSignal`.
  - `createDocument(parentDocumentId, mimeType, displayName)`:
    - If `mimeType == DocumentsContract.Document.MIME_TYPE_DIR` → `POST /api/v1/drive/items/folders` and return new `itm_...` ID.
    - If file → **two-step Android SAF contract**: `ACTION_CREATE_DOCUMENT` calls `createDocument()` *before* the caller writes bytes, then calls `openDocument(newDocId, "w")`. Android's [`DocumentsProvider.createDocument` contract](https://developer.android.com/reference/android/provider/DocumentsProvider#createDocument(java.lang.String,%20java.lang.String,%20java.lang.String)) explicitly specifies that the returned `COLUMN_DOCUMENT_ID` **must remain permanently valid** and that the provider should auto-deduplicate conflicting display names.
    - **Best strategy for Outpost:** Issue `POST /api/v1/drive/items/upload?parent_id=...&name=...&collision=keep_both` with an empty (`Content-Length: 0`) body during `createDocument`, cache the returned permanent `itm_...` ID **and `WriteETag`**, and then when `openDocument(docId, "w")` closes (`OnCloseListener`), upload the real bytes using `collision=replace` + `If-Match: <WriteETag>` (which preserves the exact `itm_...` ID per `internal/drive/mutation.go:434-443`!). Trade-off: an abandoned `ACTION_CREATE_DOCUMENT` that never writes leaves a 0-byte file (identical to Nextcloud Android `DocumentCreator.kt:99-164`), whereas a deferred local-ID strategy breaks apps that persist the URI immediately after `createDocument`.
  - `renameDocument(documentId, displayName)` → `PATCH /api/v1/drive/items/{id}` (returns `null` because `itm_...` ID does not change, matching [Proton Drive Android `DriveDocumentsProvider.kt:189-195`](https://github.com/ProtonDriveApps/android-drive/blob/main/drive/documentsprovider/data/src/main/kotlin/me/proton/core/drive/documentsprovider/data/DriveDocumentsProvider.kt)).
  - `moveDocument(sourceDocumentId, sourceParentDocumentId, targetParentDocumentId)` & `copyDocument(...)` → `POST /api/v1/drive/items/transfer`.
  - `deleteDocument(documentId)` & `removeDocument(documentId, parentDocumentId)` → `POST /api/v1/drive/trash`.
  - `isChildDocument(parentDocumentId, documentId)` → walk `parent_id` chain in local SQLite cache (required for `ACTION_OPEN_DOCUMENT_TREE`).
  - `openDocumentThumbnail(documentId, sizeHint, signal)` → `GET /api/v1/drive/items/{id}/thumbnail`, save to cache, return `AssetFileDescriptor`.
  - `querySearchDocuments(rootId, query, projection)` → `GET /api/v1/drive/search?q=<query>`.

### 3.2 Streaming Downloads & Uploads: `ParcelFileDescriptor.open` vs. `openProxyFileDescriptor`

| Approach | How It Works | Pros | Cons | Production Usage |
|---|---|---|---|---|
| **Temp/Cache File + `ParcelFileDescriptor.open(file, mode, handler, onCloseListener)`** | On `"r"`: stream `GET /download` to disk cache (reusing Outpost's 2 GiB LRU cache / offline pin if ETag matches), return read-only `ParcelFileDescriptor`. On `"w"`/`"wt"`/`"rw"`: open staged temp file with `OnCloseListener` on a dedicated `HandlerThread`; on close, upload via simple upload (≤5 MiB) or enqueue `WorkManager` + `tus-android-client` (>5 MiB) with `If-Match`. | Simple, battle-tested, supports full random seeking for every app (PDF viewers, Office, media players), shares Outpost's 2 GiB LRU cache cleanly, survives background upload handoff via `WorkManager`. | Whole file must download before `"r"` returns (large videos have initial wait; respect `CancellationSignal`). | **Nextcloud Android** (`DocumentOpener.kt:206-250`), **ownCloud Android** (`DocumentsStorageProvider.kt:100-150`), **Proton Drive Android** (`OpenDocument.kt:55-90`). |
| **`StorageManager.openProxyFileDescriptor` (API 26+ `ProxyFileDescriptorCallback`)** | Kernel FUSE-like proxy forwards `onGetSize()`, `onRead(offset, size, data)`, `onWrite(...)`, `onFsync()`, `onRelease()` to Kotlin callback; `onRead` fetches HTTP `Range` chunks on demand. | Instant open & seek on multi-GB videos/archives without downloading full file. | Complex caching/readahead/error handling (`ErrnoException`), poor write/random-mutation semantics over HTTP/TUS, requires careful `HandlerThread` & network timeout handling so caller apps don't ANR on `read()`. | Rare in self-hosted drives; best suited as a **post-v1** read-only optimization for large media files (>50 MiB). |

**Recommendation:** Use **disk-cached `ParcelFileDescriptor.open` + `OnCloseListener` → `outpost-tus` / `WorkManager`** for v1 (matching all three reference apps), and defer read-only `openProxyFileDescriptor` HTTP `Range` streaming for huge media files to post-v1.

> **Important Android SELinux quirk discovered in Nextcloud Android (`DocumentOpener.kt:186-203`):** When `system_server` (UID `Process.SYSTEM_UID`) opens a document descriptor (e.g., wallpaper picker or system backup/print previewers), passing a file from certain custom storage locations can fail SELinux checks; copying into `context.cacheDir` when `Binder.getCallingUid() == Process.SYSTEM_UID` avoids mysterious `EACCES` failures. Storing Outpost's Drive cache inside app-internal `context.cacheDir` avoids this by default.

### 3.3 Process Model, Credential Sharing & Sign-Out in Expo CNG

- **Process model:** Unless `android:process` is explicitly set in `AndroidManifest.xml`, a `DocumentsProvider` runs in the **exact same OS process** as the main Android app (`com.tumbleweedlabs.outpost`) ([Android Developers: Processes and threads](https://developer.android.com/guide/components/processes-and-threads)). This means:
  - It shares the same in-process Kotlin mutex for OAuth refresh-token serialization (protecting Outpost's 20s `refreshGrace` window).
  - It shares the same SQLite database / WAL file and cache directories without cross-process IPC.
  - **Cold-start caveat:** Android can launch the app process **solely** to serve a `DocumentsProvider` IPC call (without launching `MainActivity` or booting Hermes/React Native!). Therefore, `DocumentsProvider` **must be 100% native Kotlin** and must never depend on the React Native bridge or JS runtime being initialized.
- **Why NOT read `expo-secure-store` directly from Kotlin:**
  - Verified directly in [`expo/expo/packages/expo-secure-store/android/src/main/java/expo/modules/securestore/SecureStoreModule.kt:93-120,360-383`](https://github.com/expo/expo/blob/main/packages/expo-secure-store/android/src/main/java/expo/modules/securestore/SecureStoreModule.kt) and [`AESEncryptor.kt:34-63`](https://github.com/expo/expo/blob/main/packages/expo-secure-store/android/src/main/java/expo/modules/securestore/encryptors/AESEncryptor.kt): `expo-secure-store` stores a private JSON envelope (`{ct, iv, tlen, scheme, keystoreAlias, usesKeystoreSuffix, requireAuthentication}`) inside `SharedPreferences("SecureStore")` under key `"$keychainService-$key"` encrypted with an Android Keystore AES-GCM key aliased `"AES/GCM/NoPadding:$keychainService:keystoreUnauthenticated"`.
  - Coupling native Kotlin code (`DocumentsProvider` **and** Wave 2's custom `FirebaseMessagingService` from #984!) to `expo-secure-store`'s undocumented internal serialization format is fragile across Expo SDK upgrades.
  - **Recommended architecture:** Build a tiny shared local Expo Module **`mobile/modules/outpost-auth-store/`** in Wave 1:
    - **Android:** Stores the atomic auth JSON `{access_token, access_expires_at, refresh_token, instance_url, family_id, workspace_id, instance_name}` encrypted via Android Keystore AES-256-GCM (`KeyGenParameterSpec` without biometric lock, so background FCM/`DocumentsProvider` calls can decrypt after first unlock) in a dedicated `SharedPreferences`, guarded by an in-process Kotlin `Mutex` that also exposes a single native `ensureValidAccessToken()` refresh helper!
    - **iOS:** Stores the same atomic JSON in the shared Keychain Access Group (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) guarded by the App Group `flock` mutex + double-checked re-read (#981), shared as a small Swift package/module across the main app, NSE, Share Extension, and File Provider!
- **Sign-out / remote revocation:**
  1. Wipe `outpost-auth-store` credentials + Drive cache/SQLite.
  2. Call `context.contentResolver.notifyChange(DocumentsContract.buildRootsUri("${context.packageName}.documents"), null)` (exact pattern from [Proton Drive Android `DriveDocumentsProvider.kt:234-237`](https://github.com/ProtonDriveApps/android-drive/blob/main/drive/documentsprovider/data/src/main/kotlin/me/proton/core/drive/documentsprovider/data/DriveDocumentsProvider.kt)).
  3. `queryRoots()` immediately returns an empty `MatrixCursor`, removing Outpost from the Files app sidebar.
  4. If a third-party app still holds a persisted `content://` URI and calls `openDocument` / `queryDocument` after sign-out or remote revocation, throw **`android.app.AuthenticationRequiredException`** (API 26+, carrying a `PendingIntent` to launch Outpost sign-in; [Android Developers: `AuthenticationRequiredException`](https://developer.android.com/reference/android/app/AuthenticationRequiredException)) so the OS prompts the user to sign back in rather than showing a cryptic I/O error.

### 3.4 Google Play & F-Droid Policy Verification

- **Google Play:**
  - Implementing a `DocumentsProvider` requires **zero** dangerous or restricted storage permissions — no `READ_EXTERNAL_STORAGE`, no `WRITE_EXTERNAL_STORAGE`, no `READ_MEDIA_*`, and crucially **no `MANAGE_EXTERNAL_STORAGE` (All Files Access)**!
  - In fact, Google Play's [All Files Access policy](https://support.google.com/googleplay/android-developer/answer/10467955) explicitly cites the **Storage Access Framework (`DocumentsProvider`)** as the recommended privacy-friendly alternative that avoids the restricted permission review and Play Console declaration form.
  - Note: `android:permission="android.permission.MANAGE_DOCUMENTS"` on the `<provider>` tag is a permission **required of callers** (held only by the Android OS), **not** a `<uses-permission>` requested by Outpost.
- **F-Droid / FOSS:**
  - `android.provider.DocumentsProvider`, `DocumentsContract`, `ParcelFileDescriptor`, Android Keystore, and `WorkManager` are 100% AOSP / AndroidX with **zero Google Play Services dependencies** — fully compatible with future F-Droid builds.

---

## 4. Reference Implementations & Production Pitfalls

Direct source inspection of four open-source self-hosted / encrypted Drive apps revealed consistent patterns and hard-won pitfalls:

| Reference App | iOS Implementation | Android Implementation | Key Takeaway / Lesson for Outpost |
|---|---|---|---|
| **Nextcloud** (`nextcloud/ios`, `nextcloud/android`, `nextcloud/desktop`) | Legacy `NSFileProviderExtension` (`File Provider Extension/FileProviderExtension.swift:12`) on iOS; `NSFileProviderReplicatedExtension` on macOS (`NextcloudFileProviderKit`). Active migration issue [#4521](https://github.com/nextcloud/ios/issues/4521). | `DocumentsStorageProvider.kt` (`app/src/main/java/com/owncloud/android/providers/documentstorage/`): temp-file `ParcelFileDescriptor.open` + `OnCloseListener` upload + `EXTRA_LOADING` async folder refresh. | [#4521](https://github.com/nextcloud/ios/issues/4521) proves legacy `NSFileProviderExtension` is a bug magnet (lost Office saves, stuck sheets). [#943](https://github.com/nextcloud/ios/issues/943#issuecomment-5436257376) exposes the iOS PushKit `.fileProvider` requirement for background remote updates. Android `DocumentOpener.kt:186-203` shows the `SYSTEM_UID` cache-copy workaround. |
| **ownCloud** (`owncloud/ios-app`, `owncloud/android`) | Legacy `NSFileProviderExtension` in Obj-C (`ownCloud File Provider/FileProviderExtension.h:22`, `Info.plist:30-37` with `NSExtensionFileProviderDocumentGroup`). | `DocumentsStorageProvider.kt` (`owncloudApp/.../documentsprovider/DocumentsStorageProvider.kt:86`): `ParcelFileDescriptor.open` + `NONEXISTENT_DOCUMENT_ID` sentinel for new uploads. | Uses a `requestedFolderIdForSync` guard (`DocumentsStorageProvider.kt:92`) to prevent infinite `notifyChange` → `queryChildDocuments` reload loops! Essential pattern for Outpost's Android provider. |
| **Proton Drive** (`ProtonDriveApps/ios-drive`, `ProtonDriveApps/android-drive`) | Legacy `NSFileProviderExtension` on iOS (`ProtonDrive-iOS/ProtonDriveFileProvider/FileProviderExtension.swift:32`) with explicit `FileProviderMemoryMonitoringResource` (line 70) and Darwin notifications for logout (line 67). | `DriveDocumentsProvider.kt` (`drive/documentsprovider/data/.../DriveDocumentsProvider.kt:68`): read-only `"r"` `OpenDocument.kt:66-68`, bounded `LruCache(3)` of folder flows, `notifyRootsHaveChanged` on login/logout (`line 234`), `${applicationId}.documents` authority. | Proton shipped Android `DocumentsProvider` incrementally (read + rename + trash + thumbnails first, write later) and monitors iOS extension RAM explicitly because of Jetsam limits. |
| **Cryptomator** (`cryptomator/ios`) | Legacy `NSFileProviderExtension` (`FileProviderExtension/FileProviderExtension.swift:16`, `Info.plist:30-37`). | N/A (separate Android repo). | Confirms pre-iOS 16 apps stayed on legacy `NSFileProviderExtension` mainly due to migration cost — not because it is better for greenfield iOS 16+ apps. |

### Production Pitfalls Checklist (Must Design Around)

1. **iOS Jetsam ~20 MB OOM on large transfers / large folders:** Never buffer file contents in RAM; always stream directly to/from `NSFileProviderManager.temporaryDirectoryURL()`, paginate enumeration (`limit <= 200`), and test on a **physical iPhone** (Xcode Simulator hides Jetsam crashes).
2. **iOS Office / Pages atomic save-and-rename swaps:** Apps like Microsoft Word, Pages, and PDF editors often write edits to a temporary sibling file and atomically swap/rename it over the original (`createItem` + `modifyItem` + `deleteItem` in rapid succession). `NSFileProviderReplicatedExtension` handles local file coordination far better than legacy `NSFileProviderExtension`, but Outpost's extension must handle rapid sequential `modifyItem` calls cleanly (updating its cached `WriteETag` after each upload).
3. **iOS `fileproviderd` multi-process & opaque debugging:** Multiple extension processes can exist concurrently (Files app + third-party document picker). Use SQLite WAL + `busy_timeout` + `flock` for auth/DB coordination, log extensively to `os.Logger`, and include a hidden debug option in Outpost Settings to force `remove` + re-`add` of the File Provider domain.
4. **Android `queryRoots()` / `queryChildDocuments()` cold-start ANR & infinite refresh loop:** Never block `queryRoots()` on network I/O. In `queryChildDocuments()`, return cached rows immediately with `EXTRA_LOADING = true`, fetch asynchronously on `Dispatchers.IO`, and track a per-folder freshness TTL (e.g., 5–15 seconds, like Nextcloud `DocumentLister.kt:86` and ownCloud `requestedFolderIdForSync`) so `notifyChange()` does not trigger an infinite re-query loop.
5. **Android `ACTION_CREATE_DOCUMENT` 0-byte creation & `OnCloseListener` background survival:** `createDocument()` runs before bytes exist; use `collision=keep_both` to satisfy SAF's unique-name contract and persist the returned `itm_...` ID + `WriteETag`. Inside `OnCloseListener`, hand off uploads >5 MiB immediately to `WorkManager` (`outpost-tus`) rather than relying on an unguarded coroutine scope that Android may kill once the calling app closes.
6. **App lock / Passcode interaction (if Outpost adds biometric app lock later):** Nextcloud iOS (`FileProviderExtension.swift:40-42`) and Nextcloud Android (`DocumentsStorageProvider.kt:80-81,106-107`) both gate Files/SAF exposure when an app-level passcode lock is enabled. Worth keeping a single boolean check in mind if biometric lock is added in the future.

---

## 5. Scope & Wave Placement Tradeoffs (Wave 3 vs. Wave 4)

### 5.1 v1 Minimum Viable Scope vs. Post-v1 Scope

| Capability | v1 Minimum Viable Scope | Post-v1 Enhancements |
|---|---|---|
| **Browse & Read** | Browse folders, open files in place (Pages/Word/PDF/Media), view file metadata (size, modified date, UTType/MIME). | `NSFileProviderPartialContentFetching` (iOS) & `openProxyFileDescriptor` (Android) HTTP `Range` streaming for multi-GB media scrubbing. |
| **Write & Save** | Edit-in-place saves (`modifyItem` / `openDocument("w")` → `collision=replace` + `If-Match`), "Save to Outpost" from other apps (`createItem` / `ACTION_CREATE_DOCUMENT`), create folders. | Interactive native conflict resolution UI (`NSFileProviderUIExtension` on iOS); offline queued edits when device has zero connectivity (iOS `fileproviderd` queues automatically; Android needs explicit `WorkManager` retry queue). |
| **Organize** | Rename, move, copy (Android), trash/delete (including S3 `202` job polling). | Native Files/SAF "Recently Deleted" / Trash container browsing & restore; custom File Provider contextual actions (e.g. "Share Link", "Pin Offline"). |
| **Freshness & Sync** | Folder open + pull-to-refresh + `GET /api/v1/sync/changes` delta sync (`410` → `syncAnchorExpired`) + main-app `signalEnumerator(for: .workingSet)` (iOS) & `notifyChange` (Android). | **APNs PushKit `.fileProvider` push** (`<bundle-id>.pushkit.fileprovider`) via Outpost's push relay for instant background iOS Files updates when edited on another device. |
| **Search & Thumbnails** | Local Files/SAF filename search over enumerated items; optional basic thumbnails (`NSFileProviderThumbnailing` / `openDocumentThumbnail`) if time permits. | Full server-side `NSFileProviderSearching` (iOS) / `querySearchDocuments` (Android) via `GET /api/v1/drive/search`; thumbnail caching & `202` SSE wakeup. |
| **Lifecycle & Auth** | Register domain / notify roots on sign-in; remove domain / clear roots on sign-out or remote revocation; `notAuthenticated` / `AuthenticationRequiredException` on revoked tokens. | Multi-account / multi-Workspace domain support (each Workspace as its own `NSFileProviderDomain` / SAF `Root`). |

### 5.2 Engineering Complexity & Wave Placement Analysis

| Option | Estimated Effort | Pros | Cons / Risks |
|---|---|---|---|
| **Option A: Ship in Wave 4 (OS Integration)** *(Recommended)* | **~2.5–4 weeks** (1–1.5 wk Android `DocumentsProvider` + 1.5–2.5 wk iOS `NSFileProviderReplicatedExtension` + physical-device E2E testing across Word/Pages/Files/Chrome). | Keeps **Wave 3 (Notes + Drive)** focused on shipping a rock-solid in-app Drive & Notes experience; reuses Wave 2's already-proven `@bacons/apple-targets` + local `xcodebuild` multi-target signing pipeline (from NSE) and Wave 3's already-proven `outpost-tus` + Drive SQLite schema + `WriteETag` backend fix. | OS Files integration lands one wave after in-app Drive (still ships in v1 before store launch). |
| **Option B: Ship in Wave 3 (Drive)** | Same 2.5–4 weeks added directly onto Wave 3's critical path. | Drive + OS Files land together. | Bloats Wave 3 alongside Notes, Drive UI, TUS uploads, and offline caching; doubles Xcode/device debugging surface before Drive's own metadata/cache model stabilizes. |
| **Option C: Defer OS Files Integration to Post-v1** | 0 weeks in v1 (only design foundations in Waves 1–3). | Fastest path to v1 App Store / Play Store launch; avoids iOS `fileproviderd` debugging risk during initial store submission. | Outpost Drive files are only reachable via the Outpost app + Share Sheet until v1.1 (no "Open in Word/Pages from Files" or "Save to Outpost" in system pickers in v1.0). |

### 5.3 Shared Foundations to Lock In Early (Waves 1–3) So Wave 4 Needs Zero Rewrites

Regardless of whether #986 places Files/SAF in Wave 4 (v1.0) or v1.1, four low-cost decisions made in Waves 1–3 prevent painful rewrites later:

1. **Wave 1 (`outpost-auth-store` Expo Module):** Store the atomic OAuth credential JSON in a shared native module (Android Keystore AES-GCM + in-process `Mutex`; iOS Keychain Access Group + App Group `flock` mutex) with a native `ensureValidAccessToken()` refresh helper — immediately reused by Wave 2 NSE/FCM, Wave 3 `outpost-tus`, and Wave 4 File Provider / `DocumentsProvider`.
2. **Wave 2 (`@bacons/apple-targets` + #988 CI signing):** Prove out child extension targets, App Groups, Keychain Sharing, and `xcodebuild -allowProvisioningUpdates` with the NSE first; adding `mobile/targets/file-provider/` in Wave 4 becomes a drop-in copy of that pattern.
3. **Wave 3 (Backend + Drive SQLite cache + `outpost-tus`):**
   - Add a small additive **`write_etag`** field (or header) to Outpost's Drive API (`drive.Item` and/or `GET /api/v1/drive/items/{id}/download` response header `X-Outpost-Write-ETag`) so local-disk Workspaces don't fail `If-Match` on edit-in-place saves.
   - Store the Drive metadata SQLite database inside the iOS App Group container (WAL mode) and standard Android app database dir so both native providers can read/write it directly without duplicating caches.
   - Keep `outpost-tus` (Swift `TUSKit` wrapper + Kotlin `tus-android-client`/`WorkManager` wrapper) framework-agnostic (zero React Native imports in the core upload engine) so the iOS File Provider extension and Android `DocumentsProvider` can invoke it directly.

---

## 6. Concrete Recommendations & Open Decisions for #986

### Settled Technical Facts #986 Can Rely On
1. **iOS architecture:** Target **`NSFileProviderReplicatedExtension`** (iOS 16.0+) in pure Swift via `@bacons/apple-targets` (`type: "file-provider"`, explicit `deploymentTarget: "16.0"`, `frameworks: ["FileProvider", "UniformTypeIdentifiers"]`, App Group + Keychain Access Group entitlements, child Bundle ID `.fileprovider` / `.dev.fileprovider`). Do **not** use legacy `NSFileProviderExtension`.
2. **Android architecture:** Implement **`DocumentsProvider`** in pure Kotlin inside local Expo Module `mobile/modules/outpost-documents-provider/` with `android:authorities="${applicationId}.documents"`, disk-cached `ParcelFileDescriptor.open` + `OnCloseListener` → `outpost-tus`/`WorkManager`, `EXTRA_LOADING` async folder refresh, and zero storage permissions (Play Store & F-Droid clean).
3. **Shared native auth store:** Use a tiny native `outpost-auth-store` Expo Module on both platforms rather than reading `expo-secure-store`'s internal Android format from Kotlin.
4. **Outpost backend requirements:** Download via `/api/v1/drive/items/{id}/download` (not `/content`), poll `GET /api/v1/jobs/{id}` on S3 `202` responses, map `410 sync_cursor_expired` → `NSFileProviderError.syncAnchorExpired`, and resolve the Local Disk `ContentETag` vs. `WriteETag` split before shipping edit-in-place writes.
5. **Signing & CNG:** Zero EAS dependency; compatible with #988's single Apple Distribution `.p12` + ASC `.p8` (`-allowProvisioningUpdates`) and side-by-side `.dev` bundle/application IDs.

### Product & Scope Decisions for #986 to Grill & Decide
1. **v1.0 vs. v1.1 timing:** Should OS Files integration (iOS File Provider + Android `DocumentsProvider`) ship in **Wave 4 (v1.0)** or be deferred to **v1.1** (while still laying the 4 lightweight shared foundations in Waves 1–3)?
2. **Read-write vs. read-only v1:** Should v1 launch with full read-write (browse, open, edit-in-place, "Save to Outpost", create folder, rename, move, trash) on both platforms, or follow Proton Drive Android's staged path (read + organize first, edit-in-place / `createDocument` second)?
3. **Background iOS Files freshness (`PKPushType.fileProvider`):** Is foreground/pull-to-refresh + main-app `signalEnumerator` freshness acceptable for v1 (recommended), or should the Outpost push relay (#984) also add `apns-push-type: fileprovider` (`<bundle-id>.pushkit.fileprovider`) support so remote Drive changes propagate into iOS Files while the Outpost app is closed?
4. **Conflict policy for edit-in-place (`412 version_conflict`):** When a file edited in Word/Pages/Android Office conflicts with a newer server version, should Outpost automatically save a numbered conflict copy (`collision=keep_both`, never losing edits) or fail the upload and surface a conflict error?
5. **Minor backend API enhancement approval:** Confirm adding `write_etag` (or `X-Outpost-Write-ETag`) on `GET /api/v1/drive/items/{id}/download` and/or `drive.Item` so local-disk and S3 Workspaces have identical optimistic-concurrency behavior for mobile & native file providers.

---

## Primary Sources & References

### Outpost Repository (Verified Directly)
- `internal/httpapi/drive.go:20-291` — Drive list/get/folder/rename/transfer endpoints & error mapping
- `internal/httpapi/drive_upload.go:26-247` — Simple upload (`application/octet-stream`, `If-Match`, `Idempotency-Key`, `collision`)
- `internal/httpapi/drive_tus.go:24-419` — `tus` v1.0.0 resumable uploads (`creation,termination,expiration`, `X-Outpost-Item-Id`)
- `internal/httpapi/drive_download.go:21-233` — `GET`/`HEAD /download` with `Range`, `If-Range`, `http.ServeContent`
- `internal/httpapi/drive_preview.go:13-98` — `/content` & `/metadata` preview endpoints
- `internal/httpapi/drive_thumbnail.go:15-147` — `/thumbnail` async `202` generation & `image/png|jpeg|webp`
- `internal/httpapi/drive_trash.go:13-103` — Trash, restore, permanent delete endpoints
- `internal/httpapi/drive_search.go:13-66` — FTS5 Drive search endpoint
- `internal/httpapi/drive_jobs.go:13-105` — S3 `202 Accepted` durable job responses
- `internal/httpapi/router.go:463-537` & `internal/sync/sync.go:229-290` — `GET /api/v1/sync/changes` & `410 sync_cursor_expired`
- `internal/drive/browse.go:16-137` — `drive.Item` schema (no `etag`/`mime_type`)
- `internal/drive/storage_backend.go:33-34`, `internal/drive/storage_backend_local.go:92-93,202-208`, `internal/drive/storage_backend_s3.go:76-85`, `internal/drive/upload.go:21-23,145-148`, `internal/drive/content.go:165-169` — `ContentETag` vs. `WriteETag` split
- `internal/drive/mutation.go:434-443` & `internal/drive/index.go:154-220` — `itm_...` ID preservation on `If-Match` replace & Drive change-log entries

### Apple Developer Documentation
- [Replicated File Provider extension](https://developer.apple.com/documentation/fileprovider/replicated-file-provider-extension)
- [`NSFileProviderReplicatedExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension)
- [`NSFileProviderExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderextension)
- [`NSFileProviderDomain`](https://developer.apple.com/documentation/fileprovider/nsfileproviderdomain) & [`NSFileProviderManager.DomainRemovalMode`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/domainremovalmode)
- [`NSFileProviderManager.temporaryDirectoryURL()`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/temporarydirectoryurl())
- [`NSFileProviderThumbnailing`](https://developer.apple.com/documentation/fileprovider/nsfileproviderthumbnailing), [`NSFileProviderPartialContentFetching`](https://developer.apple.com/documentation/fileprovider/nsfileproviderpartialcontentfetching), [`NSFileProviderSearching`](https://developer.apple.com/documentation/fileprovider/nsfileprovidersearching)
- [`NSFileProviderError.Code`](https://developer.apple.com/documentation/fileprovider/nsfileprovidererror/code)
- [`PKPushType.fileProvider`](https://developer.apple.com/documentation/pushkit/pkpushtype/fileprovider)

### Android Developers & Google Play Policy
- [Create a custom documents provider (`DocumentsProvider`)](https://developer.android.com/guide/topics/providers/create-document-provider)
- [`DocumentsProvider` API reference](https://developer.android.com/reference/android/provider/DocumentsProvider) & [`DocumentsContract`](https://developer.android.com/reference/android/provider/DocumentsContract)
- [`StorageManager.openProxyFileDescriptor`](https://developer.android.com/reference/android/os/storage/StorageManager#openProxyFileDescriptor(int,%20android.os.ProxyFileDescriptorCallback,%20android.os.Handler))
- [`AuthenticationRequiredException`](https://developer.android.com/reference/android/app/AuthenticationRequiredException)
- [Processes and threads overview](https://developer.android.com/guide/components/processes-and-threads)
- [Google Play: Use of All files access (`MANAGE_EXTERNAL_STORAGE`) permission](https://support.google.com/googleplay/android-developer/answer/10467955)

### Expo & Reference Implementations (Primary Source Repositories)
- [`EvanBacon/expo-apple-targets` `packages/apple-targets/src/target.ts:182-187,606-614`](https://github.com/EvanBacon/expo-apple-targets/blob/main/packages/apple-targets/src/target.ts), [`config.ts:10-148`](https://github.com/EvanBacon/expo-apple-targets/blob/main/packages/apple-targets/src/config.ts), [`entitlements.ts:59-69`](https://github.com/EvanBacon/expo-apple-targets/blob/main/packages/apple-targets/src/entitlements.ts)
- [`expo/expo` `packages/expo-secure-store/android/.../SecureStoreModule.kt:93-120,360-383`](https://github.com/expo/expo/blob/main/packages/expo-secure-store/android/src/main/java/expo/modules/securestore/SecureStoreModule.kt) & [`AESEncryptor.kt:34-63`](https://github.com/expo/expo/blob/main/packages/expo-secure-store/android/src/main/java/expo/modules/securestore/encryptors/AESEncryptor.kt)
- [`nextcloud/ios` `FileProviderExtension.swift`](https://github.com/nextcloud/ios/blob/master/File%20Provider%20Extension/FileProviderExtension.swift), [Issue #4521](https://github.com/nextcloud/ios/issues/4521), [Issue #943 comment](https://github.com/nextcloud/ios/issues/943#issuecomment-5436257376), [`nextcloud/desktop` `FileProviderExt/Info.plist`](https://github.com/nextcloud/desktop/blob/master/shell_integration/MacOSX/NextcloudIntegration/FileProviderExt/Info.plist)
- [`nextcloud/android` `DocumentsStorageProvider.kt`](https://github.com/nextcloud/android/blob/master/app/src/main/java/com/owncloud/android/providers/documentstorage/DocumentsStorageProvider.kt), [`DocumentOpener.kt`](https://github.com/nextcloud/android/blob/master/app/src/main/java/com/owncloud/android/providers/documentstorage/open/DocumentOpener.kt), [`DocumentCreator.kt`](https://github.com/nextcloud/android/blob/master/app/src/main/java/com/owncloud/android/providers/documentstorage/modify/DocumentCreator.kt), [`DocumentLister.kt`](https://github.com/nextcloud/android/blob/master/app/src/main/java/com/owncloud/android/providers/documentstorage/query/DocumentLister.kt)
- [`owncloud/ios-app` `FileProviderExtension.h`](https://github.com/owncloud/ios-app/blob/master/ownCloud%20File%20Provider/FileProviderExtension.h) & [`Info.plist`](https://github.com/owncloud/ios-app/blob/master/ownCloud%20File%20Provider/Info.plist); [`owncloud/android` `DocumentsStorageProvider.kt`](https://github.com/owncloud/android/blob/master/owncloudApp/src/main/java/com/owncloud/android/presentation/documentsprovider/DocumentsStorageProvider.kt)
- [`ProtonDriveApps/ios-drive` `ProtonDrive-iOS/ProtonDriveFileProvider/FileProviderExtension.swift`](https://github.com/ProtonDriveApps/ios-drive/blob/main/ProtonDrive-iOS/ProtonDriveFileProvider/FileProviderExtension.swift) & [`Info.plist`](https://github.com/ProtonDriveApps/ios-drive/blob/main/ProtonDrive-iOS/ProtonDriveFileProvider/Info.plist); [`ProtonDriveApps/android-drive` `DriveDocumentsProvider.kt`](https://github.com/ProtonDriveApps/android-drive/blob/main/drive/documentsprovider/data/src/main/kotlin/me/proton/core/drive/documentsprovider/data/DriveDocumentsProvider.kt), [`OpenDocument.kt`](https://github.com/ProtonDriveApps/android-drive/blob/main/drive/documentsprovider/domain/src/main/kotlin/me/proton/core/drive/documentsprovider/domain/usecase/OpenDocument.kt), [`AndroidManifest.xml`](https://github.com/ProtonDriveApps/android-drive/blob/main/drive/documentsprovider/data/src/main/AndroidManifest.xml)
- [`cryptomator/ios` `FileProviderExtension.swift`](https://github.com/cryptomator/ios/blob/develop/FileProviderExtension/FileProviderExtension.swift) & [`Info.plist`](https://github.com/cryptomator/ios/blob/develop/FileProviderExtension/Info.plist)
