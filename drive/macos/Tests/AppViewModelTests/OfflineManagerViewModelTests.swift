import Darwin
import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest
@testable import OutpostDriveAppUI

final class OfflineManagerViewModelTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-vm-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: tempDir)
  }

  // MARK: - Status Tab

  @MainActor
  func testStatusTabPauseResumeSyncNowAndOpenInFinder() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    let uploadProgress = Progress(totalUnitCount: 2048)
    uploadProgress.completedUnitCount = 1024
    uploadProgress.fileTotalCount = 2
    uploadProgress.fileCompletedCount = 1
    harness.materializedClient.uploadProgress = uploadProgress
    harness.materializedClient.pendingResult = PendingItemsEnumerationResult(
      items: [PendingItemSummary(itemIdentifier: "p1", filename: "Draft.md", documentSizeBytes: 512)],
      maximumSizeReached: false
    )

    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.refreshAll()

    XCTAssertEqual(vm.statusSnapshot?.connectionState, .syncing)
    XCTAssertEqual(vm.statusSnapshot?.pendingChangesCount, 1)
    XCTAssertEqual(vm.cacheSnapshot?.uploadProgress.isActive, true)
    XCTAssertEqual(vm.cacheSnapshot?.uploadProgress.completedBytes, 1024)

    await vm.togglePauseSync()
    XCTAssertEqual(vm.statusSnapshot?.isPaused, true)
    XCTAssertEqual(vm.statusSnapshot?.connectionState, .paused)

    await vm.togglePauseSync()
    XCTAssertEqual(vm.statusSnapshot?.isPaused, false)

    let beforeSignals = harness.domainClient.signaledContainers.count
    await vm.syncNow()
    XCTAssertGreaterThan(harness.domainClient.signaledContainers.count, beforeSignals)

    await vm.openInFinder()
    XCTAssertEqual(harness.workspace.openedFinderURLs.count, 1)
    XCTAssertEqual(harness.workspace.openedFinderURLs.first?.path, harness.domainClient.mountpointURL.path)
  }

  // MARK: - Offline Tab (Scoping, unsyncedEdits, EBUSY, Global Free Up Space)

  @MainActor
  func testOfflineTabAddFolderEnforcesMountpointScopeAndEvictionSurfacesUnsyncedEditsAndEBUSY() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    // Seed cached item records so path resolution works for "Projects" and files.
    let cachedItems: [String: CachedDriveItemRecord] = [
      "folder-proj": CachedDriveItemRecord(
        id: "folder-proj",
        name: "Projects",
        isFolder: true,
        path: "Projects",
        updatedAt: "2026-12-24T12:00:00Z"
      ),
      "file-busy": CachedDriveItemRecord(
        id: "file-busy",
        name: "OpenSheet.xlsx",
        isFolder: false,
        path: "OpenSheet.xlsx",
        updatedAt: "2026-12-24T12:00:00Z"
      ),
      "file-dirty": CachedDriveItemRecord(
        id: "file-dirty",
        name: "UnsavedNote.md",
        isFolder: false,
        path: "UnsavedNote.md",
        updatedAt: "2026-12-24T12:00:00Z"
      ),
      "file-auto": CachedDriveItemRecord(
        id: "file-auto",
        name: "CachedPhoto.jpg",
        isFolder: false,
        path: "CachedPhoto.jpg",
        updatedAt: "2026-12-24T12:00:00Z"
      ),
    ]
    try FileManager.default.createDirectory(
      at: harness.runtime.fileProviderStateStore.itemCacheFileURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    try JSONEncoder().encode(cachedItems).write(to: harness.runtime.fileProviderStateStore.itemCacheFileURL)

    harness.materializedClient.materialized = [
      MaterializedItemSummary(itemIdentifier: "file-busy", filename: "OpenSheet.xlsx", documentSizeBytes: 4096),
      MaterializedItemSummary(itemIdentifier: "file-dirty", filename: "UnsavedNote.md", documentSizeBytes: 2048),
      MaterializedItemSummary(itemIdentifier: "file-auto", filename: "CachedPhoto.jpg", documentSizeBytes: 8192),
    ]

    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.refreshAll()

    // 1. Picking a folder OUTSIDE Outpost Drive is rejected cleanly.
    let outsideFolder = tempDir.appendingPathComponent("Desktop", isDirectory: true)
    try FileManager.default.createDirectory(at: outsideFolder, withIntermediateDirectories: true)
    harness.filePanels.nextFolderToPick = outsideFolder
    await vm.addAvailableOfflineFolder()
    XCTAssertEqual(vm.notice?.tone, .warn)
    XCTAssertTrue(vm.availableOfflineMarks.isEmpty)

    // 2. Picking a folder INSIDE Outpost Drive marks it Available Offline.
    let projectsURL = harness.domainClient.mountpointURL.appendingPathComponent("Projects", isDirectory: true)
    try FileManager.default.createDirectory(at: projectsURL, withIntermediateDirectories: true)
    harness.filePanels.nextFolderToPick = projectsURL
    await vm.addAvailableOfflineFolder()
    XCTAssertEqual(vm.notice?.tone, .ok)
    XCTAssertEqual(vm.availableOfflineMarks.map(\.itemId), ["folder-proj"])

    // 3. Per-item Free Up Space surfaces `unsyncedEdits` cleanly.
    harness.materializedClient.evictionErrorsById["file-dirty"] = NSError(
      domain: NSFileProviderErrorDomain,
      code: NSFileProviderError.unsyncedEdits.rawValue
    )
    await vm.freeUpSpace(itemId: "file-dirty")
    XCTAssertEqual(vm.notice?.tone, .warn)
    XCTAssertTrue(vm.notice?.message.contains("Pending Changes") == true)

    // 4. Per-item Free Up Space surfaces POSIX `EBUSY` cleanly.
    harness.materializedClient.evictionErrorsById["file-busy"] = NSError(
      domain: NSPOSIXErrorDomain,
      code: Int(EBUSY)
    )
    await vm.freeUpSpace(itemId: "file-busy")
    XCTAssertEqual(vm.notice?.tone, .warn)
    XCTAssertTrue(vm.notice?.message.contains("open in another app") == true)

    // 5. Global Free Up Space evicts auto-cached file while keeping Available Offline marks intact.
    await vm.freeUpSpaceAll()
    XCTAssertTrue(harness.materializedClient.evictedIds.contains("file-auto"))
    XCTAssertEqual(vm.availableOfflineMarks.map(\.itemId), ["folder-proj"])
  }

  // MARK: - Conflicts & Trash-Impact Hold Tab

  @MainActor
  func testConflictsTabListsQuickLooksResolvesSyncConflictsAndTrashImpactHolds() async throws {
    let mockHTTP = MockDriveHTTPClient()
    let harness = try TestRuntimeHarness.make(
      tempDir: tempDir,
      signedIn: true,
      httpClientOverride: mockHTTP
    )
    defer { harness.runtime.stop() }

    let account = OutpostDriveAccountKey(instanceUrl: "https://outpost.example.com", userId: "user-1")

    // Stage a real conflict envelope with local & server files on disk.
    let conflictStore = harness.runtime.conflictHandoffStore
    let localCopy = tempDir.appendingPathComponent("local-note.md")
    let serverCopy = tempDir.appendingPathComponent("server-note.md")
    try Data("local edits".utf8).write(to: localCopy)
    try Data("server edits".utf8).write(to: serverCopy)

    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "conf-1",
        instanceUrl: account.instanceUrl,
        userId: account.userId,
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "item-note",
        itemKind: .file,
        itemName: "Notes.md",
        itemPath: "Notes/Notes.md",
        parentId: "folder-notes",
        mimeType: "text/markdown",
        idempotencyKey: "idk-conf-1",
        createdAt: "2026-12-24T11:50:00Z",
        localSourceURL: localCopy,
        localModifiedAt: "2026-12-24T11:49:00Z",
        localDeviceName: "MacBook Pro",
        serverSourceURL: serverCopy,
        serverWriteEtag: "\"etag-server-2\"",
        serverModifiedAt: "2026-12-24T11:48:00Z",
        serverLastModifiedDeviceName: "iPad Air",
        serverLastModifiedSource: "mobile"
      )
    )

    // Stage a Share-Link Trash-impact hold.
    let hold = TrashImpactHoldRecord(
      holdId: "hold-1",
      itemId: "item-shared",
      itemKind: .file,
      itemName: "Deck.pdf",
      itemPath: "Deck.pdf",
      expectedWriteEtag: "\"etag-deck-1\"",
      activeShareLinks: [
        TrashImpactShareLinkSummary(shareId: "sh-1", label: "Investors", itemId: "item-shared"),
      ],
      affectedShareCount: 1,
      createdAt: "2026-12-24T11:55:00Z",
      updatedAt: "2026-12-24T11:55:00Z"
    )
    try harness.runtime.trashHoldStore.upsertHold(hold, account: account, now: "2026-12-24T11:55:00Z")

    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.refreshAll()

    XCTAssertEqual(vm.conflicts.count, 2)
    XCTAssertEqual(vm.syncConflictCount, 1)
    XCTAssertEqual(vm.trashHoldCount, 1)

    // Quick Look & Native Open for local/server conflict copies (Open uses read-only temp copy — L12).
    if case .syncConflict(let summary) = vm.conflicts.first {
      vm.quickLookConflictVersion(summary, version: .local)
      vm.openConflictVersion(summary, version: .server)
      XCTAssertEqual(harness.workspace.quickLookURLs.first, summary.localFileURL.map { [$0] })
      let openedURL = try XCTUnwrap(harness.workspace.openedFileURLs.first)
      XCTAssertNotEqual(openedURL.path, summary.serverFileURL?.path, "Open should use a read-only temp copy, not the staged file.")
      XCTAssertEqual(try String(contentsOf: openedURL, encoding: .utf8), "server edits")
    } else {
      XCTFail("Expected syncConflict first")
    }

    // Resolve sync conflict with Keep the server's (writes frozen ConflictResolutionIntent).
    await vm.resolveConflict(id: "conf-1", action: .keepServer)
    XCTAssertEqual(vm.syncConflictCount, 0)
    XCTAssertNotNil(harness.runtime.conflictResolutionIntentStore.intent(forItemId: "item-note"))

    // Resolve Trash-impact hold with Keep file.
    await vm.resolveConflict(id: "hold-1", action: .keepFile)
    XCTAssertEqual(vm.trashHoldCount, 0)
    XCTAssertTrue(vm.conflicts.isEmpty)
  }

  // MARK: - Share Links Tab

  @MainActor
  func testShareLinksTabFiltersCreatesValidatesPasswordCopiesAndRevokes() async throws {
    let mockHTTP = MockDriveHTTPClient()
    let activeShareJSON = """
    {
      "items": [
        {
          "id": "sh-active-1",
          "item_id": "item-1",
          "item_name": "Proposal.pdf",
          "item_path": "Proposal.pdf",
          "label": "Client review",
          "permission": "read",
          "status": "active",
          "url": "/s/token123",
          "can_copy": true,
          "password_protected": false,
          "can_reveal_password": false,
          "view_count": 4,
          "download_count": 1,
          "created_at": "2026-12-24T10:00:00Z",
          "updated_at": "2026-12-24T10:00:00Z"
        }
      ],
      "has_more": false
    }
    """
    let archivedShareJSON = """
    {
      "items": [
        {
          "id": "sh-revoked-1",
          "item_id": "item-2",
          "item_name": "OldDraft.pdf",
          "label": "Archived",
          "permission": "read",
          "status": "revoked",
          "can_copy": false,
          "password_protected": false,
          "can_reveal_password": false,
          "view_count": 2,
          "download_count": 0,
          "created_at": "2026-12-20T10:00:00Z",
          "updated_at": "2026-12-21T10:00:00Z"
        }
      ],
      "has_more": false
    }
    """
    let createdShareJSON = """
    {
      "id": "sh-new-1",
      "item_id": "item-1",
      "item_name": "Proposal.pdf",
      "label": "Board",
      "permission": "read",
      "status": "active",
      "url": "/s/newtoken999",
      "can_copy": true,
      "password_protected": true,
      "can_reveal_password": false,
      "view_count": 0,
      "download_count": 0,
      "created_at": "2026-12-24T12:00:00Z",
      "updated_at": "2026-12-24T12:00:00Z"
    }
    """

    mockHTTP.handler = { req in
      if req.method == "GET", req.url.path == "/api/v1/shares" {
        let query = req.url.query ?? ""
        if query.contains("lifecycle=archived") {
          return FileProviderHttpResponse(statusCode: 200, headers: [:], body: Data(archivedShareJSON.utf8))
        }
        return FileProviderHttpResponse(statusCode: 200, headers: [:], body: Data(activeShareJSON.utf8))
      }
      if req.method == "POST", req.url.path == "/api/v1/shares" {
        return FileProviderHttpResponse(statusCode: 201, headers: [:], body: Data(createdShareJSON.utf8))
      }
      if req.method == "DELETE", req.url.path == "/api/v1/shares/sh-active-1" {
        return FileProviderHttpResponse(statusCode: 204, headers: [:], body: Data())
      }
      return FileProviderHttpResponse(statusCode: 404, headers: [:], body: Data("{}".utf8))
    }

    let harness = try TestRuntimeHarness.make(
      tempDir: tempDir,
      signedIn: true,
      httpClientOverride: mockHTTP
    )
    defer { harness.runtime.stop() }

    // Seed cached item for path resolution during createShareLink.
    let cachedItems: [String: CachedDriveItemRecord] = [
      "item-1": CachedDriveItemRecord(
        id: "item-1",
        name: "Proposal.pdf",
        isFolder: false,
        path: "Proposal.pdf",
        updatedAt: "2026-12-24T12:00:00Z"
      ),
    ]
    try FileManager.default.createDirectory(
      at: harness.runtime.fileProviderStateStore.itemCacheFileURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    try JSONEncoder().encode(cachedItems).write(to: harness.runtime.fileProviderStateStore.itemCacheFileURL)

    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.selectTab(.shares)
    XCTAssertEqual(vm.shares.map(\.id), ["sh-active-1"])

    // Copy active link URL resolves relative `/s/token123` against instance URL.
    vm.copyShareLink(vm.shares[0])
    XCTAssertEqual(harness.pasteboard.copiedStrings.last, "https://outpost.example.com/s/token123")

    // Switch filter to Archived.
    await vm.setShareLifecycle(.archived)
    XCTAssertEqual(vm.shares.map(\.id), ["sh-revoked-1"])

    await vm.setShareLifecycle(.current)

    // Short password (<8 chars) fails validation client-side without hitting API.
    let badCreated = await vm.createShareLink(
      relativePath: "Proposal.pdf",
      label: "Board",
      expiryPreset: .days7,
      password: "short"
    )
    XCTAssertFalse(badCreated)
    XCTAssertEqual(vm.createShareValidationError, "Share Link password must be at least 8 characters.")

    // Valid creation succeeds and copies new Share Link URL to pasteboard.
    let okCreated = await vm.createShareLink(
      relativePath: "Proposal.pdf",
      label: "Board",
      expiryPreset: .days7,
      password: "strong-password-123"
    )
    XCTAssertTrue(okCreated)
    XCTAssertEqual(harness.pasteboard.copiedStrings.last, "https://outpost.example.com/s/newtoken999")

    // Revoke link calls DELETE /api/v1/shares/sh-active-1.
    await vm.revokeShareLink(id: "sh-active-1")
    XCTAssertEqual(vm.notice?.tone, .ok)
    XCTAssertTrue(mockHTTP.recordedRequests.contains { $0.method == "DELETE" && $0.url.path == "/api/v1/shares/sh-active-1" })
  }

  // MARK: - Data-Loss-Safe Sign-Out State Machine

  @MainActor
  func testSignOutPreflightBlocksOffersWaitExportAndDiscardAndHandlesHiddenDirtyHold() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    // 1. Preflight detects pending items -> transitions to .preflightBlocked.
    harness.domainClient.pendingHint = 2
    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.refreshAll()
    await vm.beginSignOutFlow()

    guard case .preflightBlocked(let preflight) = vm.signOutFlowState else {
      return XCTFail("Expected .preflightBlocked, got \(vm.signOutFlowState)")
    }
    XCTAssertEqual(preflight.enumeratorPendingHintCount, 2)

    // Choosing "Wait to sync" returns to .idle and triggers syncNow.
    let beforeSignals = harness.domainClient.signaledContainers.count
    await vm.signOutWaitToSync()
    XCTAssertEqual(vm.signOutFlowState, .idle)
    XCTAssertGreaterThan(harness.domainClient.signaledContainers.count, beforeSignals)

    // 2. Hidden dirty file discovered during .preserveDirtyUserData even when preflight is 0!
    harness.domainClient.pendingHint = 0
    let preservedDir = tempDir.appendingPathComponent("PreservedDirtyFromFP", isDirectory: true)
    try FileManager.default.createDirectory(at: preservedDir, withIntermediateDirectories: true)
    try Data("unsent flight draft".utf8).write(to: preservedDir.appendingPathComponent("FlightNotes.md"))
    harness.domainClient.preserveDirtyReturnURL = preservedDir

    await vm.beginSignOutFlow()
    XCTAssertEqual(vm.signOutFlowState, .confirmCleanSignOut)

    await vm.confirmCleanSignOut()
    guard case .dirtyHoldPending(let hold) = vm.signOutFlowState else {
      return XCTFail("Expected .dirtyHoldPending when preserveDirtyUserData returns unsent files, got \(vm.signOutFlowState)")
    }
    XCTAssertEqual(hold.dirtyRelativePaths, ["FlightNotes.md"])

    // Export via NSOpenPanel into a NON-EMPTY Desktop-like folder lands INSIDE that folder (H1)!
    let exportDest = tempDir.appendingPathComponent("NonEmptyDesktop", isDirectory: true)
    try FileManager.default.createDirectory(at: exportDest, withIntermediateDirectories: true)
    let preexistingFile = exportDest.appendingPathComponent("ExistingDocument.txt")
    try Data("do not touch".utf8).write(to: preexistingFile)
    harness.filePanels.nextSignOutExportDirToPick = exportDest
    await vm.signOutExportAndContinue()

    XCTAssertEqual(vm.signOutFlowState, .idle)
    XCTAssertEqual(vm.notice?.tone, .ok)
    XCTAssertTrue(FileManager.default.fileExists(atPath: preexistingFile.path))
    let children = try FileManager.default.contentsOfDirectory(
      at: exportDest,
      includingPropertiesForKeys: nil
    )
    let backupFolder = try XCTUnwrap(
      children.first { $0.lastPathComponent.hasPrefix("Outpost Drive Unsaved Backup") },
      "Expected sandbox-safe backup folder INSIDE picked non-empty folder, found \(children.map(\.lastPathComponent))"
    )
    XCTAssertTrue(FileManager.default.fileExists(atPath: backupFolder.appendingPathComponent("FlightNotes.md").path))
    XCTAssertFalse(harness.authStore.getSignInMarker().signedIn)
  }

  @MainActor
  func testSignOutDirtyHoldCancelAndReconnectRestoresDomain() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    let preservedDir = tempDir.appendingPathComponent("PreservedDirtyCancel", isDirectory: true)
    try FileManager.default.createDirectory(at: preservedDir, withIntermediateDirectories: true)
    try Data("unsaved draft".utf8).write(to: preservedDir.appendingPathComponent("Draft.txt"))
    harness.domainClient.preserveDirtyReturnURL = preservedDir

    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.beginSignOutFlow()
    await vm.confirmCleanSignOut()
    guard case .dirtyHoldPending = vm.signOutFlowState else {
      return XCTFail("Expected .dirtyHoldPending")
    }

    await vm.cancelSignOutDirtyHoldAndReconnect()
    XCTAssertEqual(vm.signOutFlowState, .idle)
    let domains = try await harness.domainClient.domains()
    XCTAssertEqual(domains.count, 1)
    XCTAssertEqual(domains.first?.supportsSyncingTrash, false)

    // Spec #1: Cancelling sign-out restores preserved dirty files back into the live mountpoint,
    // clears the preserved folder & pointer, and surfaces a clean user-facing banner!
    let restoredDraftURL = harness.domainClient.mountpointURL.appendingPathComponent("Draft.txt")
    XCTAssertEqual(try String(contentsOf: restoredDraftURL, encoding: .utf8), "unsaved draft")
    XCTAssertNil(harness.controlStateStore.load()?.lockState.preservedDirtyPath)
    XCTAssertEqual(vm.preservedDirtyBanner?.isPending, false)
    XCTAssertEqual(vm.preservedDirtyBanner?.restoredCount, 1)
  }

  @MainActor
  func testConflictPreviewLivesInAppGroupAndMetaCheckPopulatesUpdateSoonBanner() async throws {
    let mockHTTP = MockDriveHTTPClient()
    mockHTTP.handler = { req in
      if req.url.path == "/api/v1/meta" {
        let body = try JSONSerialization.data(withJSONObject: [
          "server_version": "1.5.0",
          "drive_protocol_revision": 2,
          "min_drive_protocol_revision": 1,
          "warn_drive_protocol_revision": 2,
        ])
        return FileProviderHttpResponse(statusCode: 200, headers: [:], body: body)
      }
      if req.url.path == "/api/v1/me/capabilities" {
        let body = try JSONSerialization.data(withJSONObject: [
          "user_id": "user-1",
          "capabilities": ["drive"],
          "features": ["external_lookups": false],
        ])
        return FileProviderHttpResponse(statusCode: 200, headers: [:], body: body)
      }
      return FileProviderHttpResponse(statusCode: 404, headers: [:], body: Data())
    }

    let harness = try TestRuntimeHarness.make(
      tempDir: tempDir,
      signedIn: true,
      httpClientOverride: mockHTTP
    )
    defer { harness.runtime.stop() }

    // 1. Spec #2: Conflict preview copy is written inside App Group `conflict-previews/` (NOT tmp).
    let stagedLocal = tempDir.appendingPathComponent("staged-local.txt")
    try Data("local conflict copy".utf8).write(to: stagedLocal)
    _ = try harness.runtime.conflictHandoffStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "conf-appgroup",
        instanceUrl: "https://outpost.example.com",
        userId: "user-1",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "item-1",
        itemKind: .file,
        itemName: "notes.txt",
        itemPath: "notes.txt",
        parentId: nil,
        mimeType: "text/plain",
        idempotencyKey: "idk-appgroup",
        createdAt: "2026-12-24T12:00:00Z",
        localSourceURL: stagedLocal,
        localModifiedAt: "2026-12-24T12:00:00Z",
        localDeviceName: "Mac",
        serverSourceURL: nil,
        serverWriteEtag: "\"etag-1\"",
        serverModifiedAt: nil,
        serverLastModifiedDeviceName: nil,
        serverLastModifiedSource: nil
      )
    )

    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.refreshAll()
    guard case .syncConflict(let summary) = vm.conflicts.first else {
      return XCTFail("Expected staged syncConflict")
    }
    vm.openConflictVersion(summary, version: .local)
    let openedURL = try XCTUnwrap(harness.workspace.openedFileURLs.last)
    XCTAssertTrue(
      openedURL.path.hasPrefix(harness.layout.conflictPreviewsDirectoryURL.path),
      "Conflict preview copy must live inside App Group conflict-previews/ so closed-app .appex wipe deletes it (got \(openedURL.path))"
    )

    // 2. Spec #3: `refreshCapabilitiesAndPassiveUpdateCheck()` evaluates `GET /api/v1/meta`
    //    `warn_drive_protocol_revision` and surfaces `.updateSoon` in `OfflineManagerViewModel`.
    await harness.runtime.refreshCapabilitiesAndPassiveUpdateCheck()
    await vm.refreshStatusAndCache()
    XCTAssertEqual(vm.compatibilityState?.status, .updateSoon)
    XCTAssertEqual(vm.compatibilityState?.serverWarnProtocolRevision, 2)
  }

  @MainActor
  func testSignOutExportRejectsDestinationInsideOutpostDriveAndLockedAccountDiscardWorks() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    harness.domainClient.pendingHint = 1
    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.refreshAll()
    await vm.beginSignOutFlow()
    guard case .preflightBlocked = vm.signOutFlowState else {
      return XCTFail("Expected .preflightBlocked")
    }

    // Picking a folder INSIDE Outpost Drive as export destination is refused.
    let insideDrive = harness.domainClient.mountpointURL.appendingPathComponent("Backup", isDirectory: true)
    try FileManager.default.createDirectory(at: insideDrive, withIntermediateDirectories: true)
    harness.filePanels.nextSignOutExportDirToPick = insideDrive
    await vm.signOutExportAndContinue()
    XCTAssertEqual(vm.signOutError, "Choose an export folder outside Outpost Drive.")
    XCTAssertTrue(harness.authStore.getSignInMarker().signedIn)

    // Locked account enters .lockedAccountConfirm and discards cleanly.
    try harness.controlStateStore.setLockState(
      DriveAccountLockState(
        isLocked: true,
        instanceUrl: "https://outpost.example.com",
        userId: "user-1",
        reason: "Password changed on another device"
      )
    )
    await vm.refreshStatusAndCache()
    XCTAssertTrue(vm.isLocked)
    await vm.beginSignOutFlow()
    XCTAssertEqual(vm.signOutFlowState, .lockedAccountConfirm)
    await vm.signOutDiscardAndContinue()
    XCTAssertEqual(vm.signOutFlowState, .idle)
    XCTAssertFalse(harness.controlStateStore.isLocked())
  }

  @MainActor
  func testPreferencesTabLaunchAtLoginUpdateToggleCLIInstallAndDiagnostics() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    // Create a fake bundled CLI binary at Contents/MacOS/outpost-drive.
    let cliBinaryURL = CLIInstallHelper.bundledCLIBinaryURL(appBundleURL: harness.runtime.appBundleURL)
    try FileManager.default.createDirectory(
      at: cliBinaryURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    try Data("#!/bin/sh\necho outpost-drive\n".utf8).write(to: cliBinaryURL)

    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.selectTab(.preferences)

    vm.setLaunchAtLoginEnabled(false)
    XCTAssertFalse(vm.preferences.launchAtLoginEnabled)

    await vm.setUpdateCheckEnabled(false)
    XCTAssertFalse(vm.preferences.updateCheckEnabled)
    XCTAssertEqual(vm.updateStatus?.state, .disabledByUser)

    vm.copyCLIInstallCommand()
    XCTAssertTrue(harness.pasteboard.copiedStrings.last?.contains("Contents/MacOS/outpost-drive") == true)

    let binDir = tempDir.appendingPathComponent("local-bin", isDirectory: true)
    try FileManager.default.createDirectory(at: binDir, withIntermediateDirectories: true)
    harness.filePanels.nextCLIInstallDirToPick = binDir
    await vm.installCLIToPickedFolder()
    if case .installed(let linkURL) = vm.cliInstallStatus {
      XCTAssertEqual(linkURL.lastPathComponent, "outpost-drive")
    } else {
      XCTFail("Expected CLI status .installed, got \(vm.cliInstallStatus)")
    }

    await vm.runDiagnostics()
    XCTAssertNotNil(vm.diagnosticsReport)
    XCTAssertEqual(vm.diagnosticsReport?.overallOk, true)
  }
}

final class MockDriveHTTPClient: FileProviderHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  var recordedRequests: [FileProviderHttpRequest] = []
  var handler: (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)?

  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    let cb = lock.withLock { () -> (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)? in
      recordedRequests.append(request)
      return handler
    }
    if let cb {
      return try cb(request)
    }
    return FileProviderHttpResponse(statusCode: 200, headers: [:], body: Data("{}".utf8))
  }

  func uploadFile(_ request: FileProviderHttpRequest, fileURL: URL) throws -> FileProviderHttpResponse {
    try send(request)
  }

  func downloadToFile(_ request: FileProviderHttpRequest, destinationURL: URL) throws -> FileProviderDownloadResponse {
    let resp = try send(request)
    try resp.body.write(to: destinationURL)
    return FileProviderDownloadResponse(statusCode: resp.statusCode, headers: resp.headers)
  }
}
