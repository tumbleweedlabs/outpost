import CryptoKit
import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest

final class DriveSignOutTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-signout-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testPreflightBlocksWithWaitToSyncAndEnumeratorHintZeroStillPreservesDiscoveredDirtyFilesForExport() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    let revokedTokens = LockedBox<[String]>([])
    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "POST", req.target == "/api/v1/oauth/revoke" {
        let fields = req.formFields()
        if let tok = fields["token"] {
          revokedTokens.modify { $0.append(tok) }
        }
        return .simple(status: 200)
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: server.baseURLString)
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    try marksStore.setMark(
      AvailableOfflineMark(itemId: "f1", itemKind: .file, itemName: "a.txt", relativePath: "a.txt", markedAt: "2026-12-24T12:00:00Z")
    )

    // 1. Pre-check sees enumeratorPendingHintCount > 0 -> blocks and offers Wait to sync!
    domainClient.pendingItemsHint = 2
    let coordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )
    let blocked = try await coordinator.signOut(mode: .interactive(bypassPreflight: false))
    guard case .blockedPendingWork(let preflight) = blocked else {
      return XCTFail("Expected blockedPendingWork, got \(blocked)")
    }
    XCTAssertEqual(preflight.enumeratorPendingHintCount, 2)
    XCTAssertTrue(preflight.hasBlockingWork)
    // Domain must NOT have been removed yet, nor token revoked.
    XCTAssertTrue(domainClient.snapshotOperations().isEmpty)
    XCTAssertTrue(revokedTokens.get().isEmpty)

    // 2. Now suppose `enumeratorForPendingItems()` reports 0 (display hint ONLY!),
    //    yet `remove(..., mode: .preserveDirtyUserData)` returns a folder containing one
    //    clean synced file and one genuinely unsent local draft!
    domainClient.pendingItemsHint = 0
    let preservedCloudDir = tempDir.appendingPathComponent("CloudStorage-SignOut", isDirectory: true)
    try FileManager.default.createDirectory(at: preservedCloudDir, withIntermediateDirectories: true)
    let syncedData = Data("synced-ok".utf8)
    let syncedSha = SHA256.hash(data: syncedData).map { String(format: "%02x", $0) }.joined()
    try syncedData.write(to: preservedCloudDir.appendingPathComponent("synced.txt"))
    try Data("unsent flight edits".utf8).write(to: preservedCloudDir.appendingPathComponent("flight-draft.md"))
    domainClient.removeReturnURL = preservedCloudDir

    let holdResult = try await coordinator.signOut(
      mode: .interactive(bypassPreflight: false),
      knownSyncedSHA256ByRelativePath: ["synced.txt": syncedSha]
    )
    guard case .dirtyFilesRequireDecision(let hold) = holdResult else {
      return XCTFail("Expected dirtyFilesRequireDecision, got \(holdResult)")
    }
    XCTAssertEqual(hold.dirtyRelativePaths, ["flight-draft.md"])
    XCTAssertNotNil(hold.stagedDirectoryPath)

    // CRITICAL: Domain was detached with `.preserveDirtyUserData` (supportsSyncingTrash=false),
    // AND token has NOT been revoked or credentials wiped yet while awaiting Export or Discard!
    XCTAssertEqual(domainClient.snapshotOperations(), [
      .remove(
        identifier: OutpostDriveMacConfig().domainIdentifier,
        supportsSyncingTrash: false,
        mode: .preserveDirtyUserData
      ),
    ])
    XCTAssertTrue(revokedTokens.get().isEmpty)
    if case .ok = authStore.readCredentials() {
      // credentials still intact until decision!
    } else {
      XCTFail("Credentials must remain intact while dirty hold awaits Export or Discard")
    }

    // 3. User chooses Export -> copies ONLY the dirty file to backup folder, THEN revokes token & wipes!
    let exportTarget = tempDir.appendingPathComponent("UnsavedBackup", isDirectory: true)
    let completed = try await coordinator.completeDirtyHold(
      decision: .export(destinationDirectoryURL: exportTarget)
    )
    guard case .completed(let exportedURL, let revokedOnServer) = completed else {
      return XCTFail("Expected .completed, got \(completed)")
    }
    XCTAssertTrue(revokedOnServer)
    XCTAssertEqual(exportedURL, exportTarget)
    XCTAssertEqual(
      try String(contentsOf: exportTarget.appendingPathComponent("flight-draft.md"), encoding: .utf8),
      "unsent flight edits"
    )
    XCTAssertFalse(FileManager.default.fileExists(atPath: exportTarget.appendingPathComponent("synced.txt").path))
    XCTAssertEqual(revokedTokens.get(), ["ref-signout"])
    XCTAssertEqual(authStore.readCredentials(), .empty)
    XCTAssertTrue(marksStore.allMarks().isEmpty)
    XCTAssertNil(try coordinator.pendingDirtyHold())
    // Manual sign-out must NOT leave a locked state or pending revocation marker.
    XCTAssertFalse(ControlStateStore(layout: layout).isLocked())
    XCTAssertNil(authStore.getPendingRevocationMarker())
  }

  func testExplicitDiscardUsesRemoveAllAndConcurrentSignOutAndRefreshAreSerialized() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    let revokeCount = LockedBox<Int>(0)
    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "POST", req.target == "/api/v1/oauth/revoke" {
        revokeCount.modify { $0 += 1 }
        return .simple(status: 200)
      }
      if req.method == "POST", req.target == "/api/v1/oauth/token" {
        return .json(status: 200, object: [
          "access_token": "acc-rotated",
          "refresh_token": "ref-rotated",
          "expires_in": 3600,
          "family_id": "fam-signout",
        ])
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: server.baseURLString)
    // Two independent coordinator instances (simulating Menu-Bar UI + CLI) sharing the same App Group lock.
    let uiCoordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )
    let cliCoordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    // Race UI discard sign-out, CLI discard sign-out, and a concurrent refresh concurrently.
    let results = try await withThrowingTaskGroup(of: DriveSignOutResult?.self) { group in
      group.addTask {
        try await uiCoordinator.signOut(mode: .discard)
      }
      group.addTask {
        try await cliCoordinator.signOut(mode: .discard)
      }
      group.addTask {
        _ = authStore.refresh(options: RefreshOptions(force: true))
        return nil
      }
      var collected: [DriveSignOutResult] = []
      for try await item in group {
        if let item {
          collected.append(item)
        }
      }
      return collected
    }

    XCTAssertEqual(results.count, 2)
    // After serialized completion, credentials MUST be empty (never resurrected by concurrent refresh!).
    XCTAssertEqual(authStore.readCredentials(), .empty)
    // Explicit Discard MUST use `.removeAll` with `supportsSyncingTrash = false`.
    let ops = domainClient.snapshotOperations()
    XCTAssertTrue(ops.allSatisfy { op in
      if case .remove(_, let trash, let mode) = op {
        return trash == false && mode == .removeAll
      }
      return false
    })
    // Exactly one of the two serialized sign-outs observed stored credentials and called `/oauth/revoke`.
    XCTAssertEqual(revokeCount.get(), 1)
  }

  func testSameInstanceConcurrentSignOutDoesNotDeadlock() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "POST", req.target == "/api/v1/oauth/revoke" {
        return .simple(status: 200)
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: server.baseURLString)
    // ONE shared coordinator instance hit concurrently (regression test for C3 deadlock!).
    let singleCoordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    let results = try await withThrowingTaskGroup(of: DriveSignOutResult.self) { group in
      group.addTask { try await singleCoordinator.signOut(mode: .discard) }
      group.addTask { try await singleCoordinator.signOut(mode: .discard) }
      var out: [DriveSignOutResult] = []
      for try await item in group { out.append(item) }
      return out
    }
    XCTAssertEqual(results.count, 2)
    XCTAssertEqual(authStore.readCredentials(), .empty)
  }

  func testRemoveDomainErrorAndUnreadablePreservedFolderFailClosedWithoutWiping() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    _ = try await domainController.registerDomain()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com")

    // C1: `removeDomain` throwing must NOT be treated as "zero dirty files" or revoke/wipe!
    domainClient.removeError = NSError(domain: NSPOSIXErrorDomain, code: Int(EBUSY), userInfo: [NSLocalizedDescriptionKey: "Domain busy"])
    let coordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )
    do {
      _ = try await coordinator.signOut(mode: .interactive(bypassPreflight: true))
      XCTFail("Expected removeDomain error to propagate")
    } catch {
      // Expected
    }
    if case .ok = authStore.readCredentials() {
      // Credentials preserved!
    } else {
      XCTFail("Credentials must NOT be cleared when removeDomain fails")
    }

    // H1: An unreadable preserved folder (e.g. non-existent path returned by removeDomain) fails closed!
    domainClient.removeError = nil
    domainClient.removeReturnURL = tempDir.appendingPathComponent("does-not-exist-eperm", isDirectory: true)
    do {
      _ = try await coordinator.signOut(mode: .interactive(bypassPreflight: true))
      XCTFail("Expected PreservedDirtyFilterError.unreadablePreservedFolder")
    } catch let err as PreservedDirtyFilterError {
      if case .unreadablePreservedFolder = err {
        // Expected
      } else {
        XCTFail("Unexpected filter error: \(err)")
      }
    }
    if case .ok = authStore.readCredentials() {
      // Credentials still preserved!
    } else {
      XCTFail("Credentials must NOT be cleared when preserved folder is unreadable")
    }
  }

  func testExportResolvesBookmarkFailsOnMissingFileAndCancelPreservesStagedPointer() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com")

    let secAccessor = RecordingSecurityScopeAccessor()
    let bookmarkDir = tempDir.appendingPathComponent("BookmarkResolvedDir", isDirectory: true)
    try FileManager.default.createDirectory(at: bookmarkDir, withIntermediateDirectories: true)
    try Data("important draft".utf8).write(to: bookmarkDir.appendingPathComponent("draft.md"))
    secAccessor.bookmarkURLToResolve = bookmarkDir

    let dirtyFilter = PreservedDirtyDataFilter(layout: layout, securityAccessor: secAccessor)
    let coordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      dirtyFilter: dirtyFilter
    )

    // Write a hold that relies on `fallbackBookmarkBase64` (stale path, valid bookmark).
    let holdStore = AtomicAppGroupJSONStore<SignOutDirtyHoldDocument>(
      fileURL: layout.signOutDirtyHoldURL,
      lockFileURL: layout.lockURL(named: "sign-out-dirty-hold")
    )
    try holdStore.write(
      SignOutDirtyHoldDocument(
        holdId: "hold-bm-1",
        stagedDirectoryPath: "/nonexistent/stale/path",
        fallbackBookmarkBase64: Data("fake-bookmark".utf8).base64EncodedString(),
        dirtyRelativePaths: ["draft.md", "missing.md"],
        conflictsCount: 0,
        createdAt: "2026-12-24T12:00:00Z"
      )
    )

    // H2: Missing listed file (`missing.md`) MUST abort export without deleting `draft.md` or clearing credentials!
    let exportDest = tempDir.appendingPathComponent("ExportAttempt", isDirectory: true)
    do {
      _ = try await coordinator.completeDirtyHold(decision: .export(destinationDirectoryURL: exportDest))
      XCTFail("Expected exportFailed when a listed dirty file is missing")
    } catch let err as DriveSignOutError {
      if case .exportFailed = err {
        // Expected
      } else {
        XCTFail("Unexpected error: \(err)")
      }
    }
    XCTAssertTrue(FileManager.default.fileExists(atPath: bookmarkDir.appendingPathComponent("draft.md").path))
    if case .ok = authStore.readCredentials() {} else { XCTFail("Credentials must survive failed export") }

    // Now test H3: cancelling hold re-registers domain first and hands off staged folder pointer!
    try holdStore.write(
      SignOutDirtyHoldDocument(
        holdId: "hold-bm-2",
        stagedDirectoryPath: bookmarkDir.path,
        fallbackBookmarkBase64: Data("fake-bookmark".utf8).base64EncodedString(),
        dirtyRelativePaths: ["draft.md"],
        conflictsCount: 0,
        createdAt: "2026-12-24T12:01:00Z"
      )
    )
    domainClient.addError = NSError(domain: "Test", code: 1)
    do {
      try await coordinator.cancelDirtyHoldAndReconnect()
      XCTFail("Expected registerDomain failure to preserve hold")
    } catch {}
    XCTAssertNotNil(try coordinator.pendingDirtyHold())

    domainClient.addError = nil
    try await coordinator.cancelDirtyHoldAndReconnect()
    XCTAssertNil(try coordinator.pendingDirtyHold())
    XCTAssertEqual(ControlStateStore(layout: layout).load()?.lockState.preservedDirtyPath, bookmarkDir.path)

    // H4: Subsequent interactive sign-out sees the preserved edits from ControlStateStore!
    let preflight = await coordinator.preflightSignOut()
    XCTAssertEqual(preflight.preservedDirtyFilesCount, 1)
    XCTAssertTrue(preflight.hasBlockingWork)

    // Now complete export via bookmark resolution cleanly.
    let finalDest = tempDir.appendingPathComponent("FinalExport", isDirectory: true)
    let completed = try await coordinator.signOut(mode: .exportAndSignOut(destinationDirectoryURL: finalDest))
    guard case .completed(let exportedURL, _) = completed else {
      return XCTFail("Expected completed export, got \(completed)")
    }
    let unwrappedExport = try XCTUnwrap(exportedURL)
    XCTAssertEqual(
      try String(contentsOf: unwrappedExport.appendingPathComponent("draft.md"), encoding: .utf8),
      "important draft"
    )
    XCTAssertEqual(authStore.readCredentials(), .empty)
  }

  func testCorruptHoldFailsClosedAndBareCLIMissingKeychainFailsBeforeDetach() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com")
    let coordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    // M2: Corrupt sign-out dirty hold file fails closed!
    try FileManager.default.createDirectory(at: layout.rootDirectoryURL, withIntermediateDirectories: true)
    try Data("{corrupt".utf8).write(to: layout.signOutDirtyHoldURL)
    do {
      _ = try await coordinator.signOut(mode: .interactive(bypassPreflight: true))
      XCTFail("Expected corrupted hold file to fail closed")
    } catch let err as AppGroupStorageError {
      if case .invalidDocument = err {} else { XCTFail("Unexpected error: \(err)") }
    }
    try FileManager.default.removeItem(at: layout.signOutDirtyHoldURL)

    // M1: Bare CLI without Keychain entitlement (-34018) fails BEFORE detaching domain!
    credStorage.result = .configurationError(code: "keychain_missing_entitlement", message: "Missing -34018")
    do {
      _ = try await coordinator.signOut(mode: .discard)
      XCTFail("Expected keychainAccessUnavailable before detaching domain")
    } catch let err as DriveSignOutError {
      if case .keychainAccessUnavailable = err {} else { XCTFail("Unexpected error: \(err)") }
    }
    XCTAssertTrue(domainClient.snapshotOperations().isEmpty)
  }

  func testSignOutPropagatesDurableStoreWipeFailureInsteadOfReportingSuccess() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com")

    // Seed two durable stores: `statusSnapshotStore` (clearable) and `fileProviderStateStore`
    // (whose parent directory we make unwritable so clearing its files throws EACCES).
    let statusStore = StatusSnapshotStore(layout: layout)
    try statusStore.write(DriveStatusSnapshot(capturedAt: "2026-12-24T12:00:00Z", connectionState: .synced))
    let fpStateDir = layout.fileProviderStateDirectoryURL
    try FileManager.default.createDirectory(at: fpStateDir, withIntermediateDirectories: true)
    let stuckFile = fpStateDir.appendingPathComponent("item-cache.json")
    try Data("{}".utf8).write(to: stuckFile)

    let fm = FileManager.default
    // Remove write permission from `fpStateDir` so removing `item-cache.json` fails.
    try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: fpStateDir.path)
    defer {
      try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fpStateDir.path)
    }

    let coordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    do {
      let result = try await coordinator.signOut(mode: .discard)
      XCTFail("Expected signOut to propagate durable store deletion failure instead of returning \(result)")
    } catch {
      // Expected: store deletion failure surfaced rather than swallowed by `try?`.
    }

    // Sibling stores that CAN be cleared were still attempted and cleared.
    XCTAssertNil(statusStore.load())
  }

  private func makeSignedInAuthStore(
    layout: OutpostDriveAppGroupLayout,
    credStorage: InMemoryCredentialStorage,
    instanceUrl: String
  ) -> OutpostAuthStoreCore {
    let authDir = layout.authStoreDirectoryURL
    let store = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: credStorage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: layout.containerURL.appendingPathComponent(FileSharedMetadataStorage.directoryName, isDirectory: true)
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: authDir),
      appGroupDirectoryURL: authDir
    )
    try? store.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: instanceUrl,
        clientId: "outpost-drive",
        familyId: "fam-signout",
        refreshToken: "ref-signout",
        accessToken: "acc-signout",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
      ),
      userId: "usr-signout"
    )
    return store
  }
}
