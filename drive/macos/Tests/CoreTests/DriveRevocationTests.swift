import CryptoKit
import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest

final class RecordingSecurityScopeAccessor: SecurityScopedResourceAccessing, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var startedPaths: [String] = []
  private(set) var stoppedPaths: [String] = []
  var bookmarkURLToResolve: URL?

  func startAccessing(_ url: URL) -> Bool {
    lock.withLock { startedPaths.append(url.path) }
    return true
  }

  func stopAccessing(_ url: URL) {
    lock.withLock { stoppedPaths.append(url.path) }
  }

  func createBookmarkData(for url: URL) -> Data? {
    Data("bookmark:\(url.path)".utf8)
  }

  func resolveBookmarkData(_ data: Data) -> URL? {
    lock.withLock { bookmarkURLToResolve }
  }
}

final class DriveRevocationTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-revocation-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testOnlineAuthRevokedDisconnectsFirstConfirmsWipeAndClearsAllState() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    // Sequence recorder verifying `disconnect` happens BEFORE `POST /api/v1/oauth/token`!
    let events = LockedBox<[String]>([])
    domainClient.onOperation = { op in
      switch op {
      case .disconnect(_, let trash, _, _):
        events.modify { $0.append("disconnect:trash=\(trash)") }
      case .remove(_, let trash, let mode):
        events.modify { $0.append("remove:\(mode.rawValue):trash=\(trash)") }
      default:
        break
      }
    }

    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "POST", req.target == "/api/v1/oauth/token" {
        events.modify { $0.append("http_token_confirm") }
        return .json(status: 400, object: [
          "error": "invalid_grant",
          "revocation_action": "wipe",
          "error_description": "Device was remotely signed out",
        ])
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: server.baseURLString, userId: "usr-alice")
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    let trashStore = TrashHoldStore(layout: layout)

    try marksStore.setMark(
      AvailableOfflineMark(itemId: "i1", itemKind: .file, itemName: "secret.md", relativePath: "secret.md", markedAt: "2026-12-24T10:00:00Z"),
      account: OutpostDriveAccountKey(instanceUrl: server.baseURLString, userId: "usr-alice")
    )
    try trashStore.upsertHold(
      TrashImpactHoldRecord(
        holdId: "h1",
        itemId: "i1",
        itemKind: .file,
        itemName: "secret.md",
        activeShareLinks: [],
        affectedShareCount: 1,
        createdAt: "2026-12-24T10:00:00Z",
        updatedAt: "2026-12-24T10:00:00Z"
      )
    )
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "c1",
        instanceUrl: server.baseURLString,
        userId: "usr-alice",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "i1",
        itemKind: .file,
        itemName: "secret.md",
        idempotencyKey: "idem-1",
        createdAt: "2026-12-24T10:00:00Z",
        localModifiedAt: "2026-12-24T10:00:00Z"
      )
    )
    // Pre-existing preserved dirty folder must also be wiped.
    let staleDirtyDir = layout.preservedDirtyDirectoryURL.appendingPathComponent("old-dirty", isDirectory: true)
    try FileManager.default.createDirectory(at: staleDirtyDir, withIntermediateDirectories: true)
    try Data("unsent".utf8).write(to: staleDirtyDir.appendingPathComponent("draft.md"))

    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    let outcome = await coordinator.handleOnlineAuthRevoked(reason: "device_revoked")
    XCTAssertEqual(outcome, .wiped(reason: "device_revoked"))

    // Verify strict ordering: disconnect -> HTTP confirm -> remove(.removeAll), all with supportsSyncingTrash=false.
    XCTAssertEqual(events.get(), [
      "disconnect:trash=false",
      "http_token_confirm",
      "remove:remove_all:trash=false",
    ])

    // Verify ALL credentials, marks, conflicts, Trash holds, preserved dirty folders, and markers are cleared.
    XCTAssertEqual(authStore.readCredentials(), .empty)
    XCTAssertNil(authStore.getPendingRevocationMarker())
    XCTAssertTrue(marksStore.allMarks().isEmpty)
    XCTAssertTrue(trashStore.allHolds().isEmpty)
    XCTAssertTrue(conflictStore.listConflictEnvelopes().isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: layout.preservedDirtyDirectoryURL.path))
    XCTAssertFalse(ControlStateStore(layout: layout).isLocked())
  }

  func testLockFiltersCleanSyncedFilesWithSecurityScopePreservesMarksConflictsAndReconcilesOnReSignIn() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    // Create a simulated `preserveDirtyUserData` folder containing:
    // - `clean-synced.txt` (matches cached server SHA-256 -> MUST be filtered out)
    // - `edited-local.txt` (differs from cached server SHA-256 -> MUST be kept)
    // - `Notes/brand-new-offline.md` (not on server -> MUST be kept)
    // - `.DS_Store` (OS junk -> MUST be filtered out)
    let preservedCloudDir = tempDir.appendingPathComponent("CloudStorage-Preserved", isDirectory: true)
    try FileManager.default.createDirectory(
      at: preservedCloudDir.appendingPathComponent("Notes", isDirectory: true),
      withIntermediateDirectories: true
    )
    let cleanBytes = Data("already synced content".utf8)
    let cleanSha = SHA256.hash(data: cleanBytes).map { String(format: "%02x", $0) }.joined()
    try cleanBytes.write(to: preservedCloudDir.appendingPathComponent("clean-synced.txt"))
    try Data("modified offline content".utf8).write(to: preservedCloudDir.appendingPathComponent("edited-local.txt"))
    try Data("# Offline note\n".utf8).write(to: preservedCloudDir.appendingPathComponent("Notes/brand-new-offline.md"))
    try Data("junk".utf8).write(to: preservedCloudDir.appendingPathComponent(".DS_Store"))

    domainClient.removeReturnURL = preservedCloudDir

    let instanceUrl = "https://outpost.example.com"
    let alice = OutpostDriveAccountKey(instanceUrl: instanceUrl, userId: "usr-alice")
    let bob = OutpostDriveAccountKey(instanceUrl: instanceUrl, userId: "usr-bob")

    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: instanceUrl, userId: "usr-alice")
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    stateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "item-clean",
        name: "clean-synced.txt",
        parentId: nil,
        isFolder: false,
        writeETag: "\"v1\"",
        contentSha256: cleanSha,
        path: "clean-synced.txt",
        updatedAt: "2026-12-24T10:00:00Z"
      )
    )
    stateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "item-edited",
        name: "edited-local.txt",
        parentId: nil,
        isFolder: false,
        writeETag: "\"v1\"",
        contentSha256: SHA256.hash(data: Data("old server version".utf8)).map { String(format: "%02x", $0) }.joined(),
        path: "edited-local.txt",
        updatedAt: "2026-12-24T10:00:00Z"
      )
    )

    let marksStore = AvailableOfflineMarksStore(layout: layout)
    try marksStore.setMark(
      AvailableOfflineMark(itemId: "item-clean", itemKind: .file, itemName: "clean-synced.txt", relativePath: "clean-synced.txt", markedAt: "2026-12-24T10:00:00Z"),
      account: alice
    )
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "conf-1",
        instanceUrl: instanceUrl,
        userId: "usr-alice",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "item-edited",
        itemKind: .file,
        itemName: "edited-local.txt",
        idempotencyKey: "idem-conf-1",
        createdAt: "2026-12-24T10:00:00Z",
        localModifiedAt: "2026-12-24T10:00:00Z"
      )
    )

    let secAccessor = RecordingSecurityScopeAccessor()
    let dirtyFilter = PreservedDirtyDataFilter(layout: layout, securityAccessor: secAccessor)
    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      dirtyFilter: dirtyFilter
    )

    // Execute standalone `.lock` teardown (as `.appex` would when companion app is closed!).
    let outcome = await coordinator.executeConfirmedTeardown(
      action: .lock,
      reason: "password_changed",
      account: alice
    )

    guard case .locked(let lockedAcct, let reason, let stagedPath, let dirtyCount) = outcome else {
      return XCTFail("Expected .locked outcome, got \(outcome)")
    }
    XCTAssertEqual(lockedAcct, alice)
    XCTAssertEqual(reason, "password_changed")
    XCTAssertEqual(dirtyCount, 2)
    let unwrappedStagedPath = try XCTUnwrap(stagedPath)

    // Verify security-scoped resource access was acquired AND released!
    XCTAssertEqual(secAccessor.startedPaths, [preservedCloudDir.path])
    XCTAssertEqual(secAccessor.stoppedPaths, [preservedCloudDir.path])

    // Verify clean synced file & .DS_Store were filtered out, while both dirty files were staged.
    let stagedURL = URL(fileURLWithPath: unwrappedStagedPath, isDirectory: true)
    XCTAssertFalse(FileManager.default.fileExists(atPath: stagedURL.appendingPathComponent("clean-synced.txt").path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: stagedURL.appendingPathComponent(".DS_Store").path))
    XCTAssertEqual(
      try String(contentsOf: stagedURL.appendingPathComponent("edited-local.txt"), encoding: .utf8),
      "modified offline content"
    )
    XCTAssertEqual(
      try String(contentsOf: stagedURL.appendingPathComponent("Notes/brand-new-offline.md"), encoding: .utf8),
      "# Offline note\n"
    )

    // Verify credentials dropped, but durable Available Offline marks and unresolved conflicts remain!
    XCTAssertEqual(authStore.readCredentials(), .empty)
    XCTAssertTrue(ControlStateStore(layout: layout).isLocked())
    XCTAssertEqual(marksStore.allMarks(forAccount: alice).count, 1)
    XCTAssertEqual(conflictStore.listConflictEnvelopes().count, 1)

    // Re-signing in as the SAME user unlocks cleanly while preserving marks, conflicts, and dirty folder.
    let sameUserRecon = try await coordinator.reconcileAccountOnSignIn(alice)
    XCTAssertTrue(sameUserRecon.unlockedSameUser)
    XCTAssertNil(sameUserRecon.wipedDifferentLockedAccount)
    XCTAssertEqual(sameUserRecon.preservedDirtyPath, unwrappedStagedPath)
    XCTAssertFalse(ControlStateStore(layout: layout).isLocked())
    XCTAssertEqual(marksStore.allMarks(forAccount: alice).count, 1)
    XCTAssertEqual(conflictStore.listConflictEnvelopes().count, 1)

    // Now lock again and sign in as a DIFFERENT user (Bob) -> MUST wipe Alice's locked data!
    try ControlStateStore(layout: layout).setLockState(
      DriveAccountLockState(
        isLocked: true,
        instanceUrl: alice.instanceUrl,
        userId: alice.userId,
        reason: "password_changed",
        preservedDirtyPath: unwrappedStagedPath,
        lockedAt: "2026-12-24T10:05:00Z"
      )
    )
    let diffUserRecon = try await coordinator.reconcileAccountOnSignIn(bob)
    XCTAssertFalse(diffUserRecon.unlockedSameUser)
    XCTAssertEqual(diffUserRecon.wipedDifferentLockedAccount, alice)
    XCTAssertNil(diffUserRecon.preservedDirtyPath)
    XCTAssertFalse(ControlStateStore(layout: layout).isLocked())
    XCTAssertTrue(marksStore.allMarks().isEmpty)
    XCTAssertTrue(conflictStore.listConflictEnvelopes().isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: unwrappedStagedPath))
  }

  func testLockHandlesNilPreservedURLSafelyAndPendingMarkerResumesFromClosedAppex() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    domainClient.removeReturnURL = nil // NSFileProviderManager.remove(..., .preserveDirtyUserData) can return nil!
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com", userId: "usr-1")
    // Simulate `.appex` writing a durable PendingRevocationMarker while companion app is closed.
    try authStore.setPendingRevocationMarker(
      PendingRevocationMarker(
        action: .lock,
        instanceUrl: "https://outpost.example.com",
        familyId: "fam-1",
        userId: "usr-1",
        errorCode: "invalid_grant",
        message: "Password changed",
        recordedAt: "2026-12-24T11:00:00Z"
      )
    )

    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    let outcome = await coordinator.executePendingRevocationIfNeeded()
    XCTAssertEqual(
      outcome,
      .locked(
        account: OutpostDriveAccountKey(instanceUrl: "https://outpost.example.com", userId: "usr-1"),
        reason: "Password changed",
        preservedDirtyPath: nil,
        dirtyFileCount: 0
      )
    )
    XCTAssertNil(authStore.getPendingRevocationMarker())
    XCTAssertTrue(ControlStateStore(layout: layout).isLocked())
  }

  func testOnlineAuthRevoked426AppTooOldNeverWipesOrLocks() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "POST", req.target == "/api/v1/oauth/token" {
        return .json(status: 426, object: [
          "error": "app_too_old",
          "min_drive_protocol_revision": 4,
        ])
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: server.baseURLString, userId: "usr-1")
    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    let outcome = await coordinator.handleOnlineAuthRevoked(reason: "suspected")
    XCTAssertEqual(outcome, .deferredAppTooOld(minProtocolRevision: 4))
    // Credentials MUST remain intact on 426 app_too_old!
    if case .ok = authStore.readCredentials() {
      // ok
    } else {
      XCTFail("Expected credentials preserved on 426 app_too_old")
    }
    XCTAssertFalse(ControlStateStore(layout: layout).isLocked())
    XCTAssertEqual(ControlStateStore(layout: layout).load()?.compatibilityState?.status, .appTooOld)
  }

  func testWipeAndLockFailuresKeepPendingMarkerAndRetryCleanly() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    _ = try await domainController.registerDomain()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com", userId: "usr-1")

    // C2: Wipe fails when domain removal throws -> MUST keep PendingRevocationMarker & return `.failed`!
    domainClient.removeError = NSError(domain: NSPOSIXErrorDomain, code: Int(EBUSY), userInfo: [NSLocalizedDescriptionKey: "Busy"])
    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )
    let failedWipe = await coordinator.executeConfirmedTeardown(action: .wipe, reason: "device_revoked")
    if case .failed = failedWipe {} else {
      XCTFail("Expected .failed when wipe cannot remove domain, got \(failedWipe)")
    }
    XCTAssertEqual(authStore.getPendingRevocationMarker()?.action, .wipe)

    // Also verify M5: wipe removes a folder held by an unfinished sign-out hold!
    let heldDir = tempDir.appendingPathComponent("SignOutHeldByWipe", isDirectory: true)
    try FileManager.default.createDirectory(at: heldDir, withIntermediateDirectories: true)
    try Data("secret".utf8).write(to: heldDir.appendingPathComponent("secret.txt"))
    let holdStore = AtomicAppGroupJSONStore<SignOutDirtyHoldDocument>(
      fileURL: layout.signOutDirtyHoldURL,
      lockFileURL: layout.lockURL(named: "sign-out-dirty-hold")
    )
    try holdStore.write(
      SignOutDirtyHoldDocument(
        holdId: "h-wipe",
        stagedDirectoryPath: heldDir.path,
        dirtyRelativePaths: ["secret.txt"],
        conflictsCount: 0,
        createdAt: "2026-12-24T12:00:00Z"
      )
    )

    // Once domain removal succeeds, retrying `executePendingRevocationIfNeeded()` finishes wipe completely!
    domainClient.removeError = nil
    let retriedWipe = await coordinator.executePendingRevocationIfNeeded()
    if case .wiped = retriedWipe {} else {
      XCTFail("Expected retried wipe to succeed, got \(String(describing: retriedWipe))")
    }
    XCTAssertNil(authStore.getPendingRevocationMarker())
    XCTAssertFalse(FileManager.default.fileExists(atPath: heldDir.path))
  }

  func testRepeatedLockPreservesPathUnlockKeepsRestorePointerAndUnlockedUserSwitchRejected() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    let instanceUrl = "https://outpost.example.com"
    let alice = OutpostDriveAccountKey(instanceUrl: instanceUrl, userId: "usr-alice")
    let bob = OutpostDriveAccountKey(instanceUrl: instanceUrl, userId: "usr-bob")
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: instanceUrl, userId: "usr-alice")

    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    // H8: Switching user while Alice is unlocked & signed in MUST fail (require safe sign-out first)!
    do {
      _ = try await coordinator.reconcileAccountOnSignIn(bob)
      XCTFail("Expected differentAccountAlreadySignedIn when switching user while unlocked")
    } catch let err as DriveAccountReconciliationError {
      XCTAssertEqual(err, .differentAccountAlreadySignedIn(existing: alice))
    }

    // Lock Alice with one dirty file.
    let preservedDir = tempDir.appendingPathComponent("AliceDirty", isDirectory: true)
    try FileManager.default.createDirectory(at: preservedDir, withIntermediateDirectories: true)
    try Data("unsaved".utf8).write(to: preservedDir.appendingPathComponent("note.md"))
    domainClient.removeReturnURL = preservedDir

    let firstLock = await coordinator.executeConfirmedTeardown(action: .lock, reason: "password_changed", account: alice)
    guard case .locked(_, _, let firstPath, 1) = firstLock, let savedPath = firstPath else {
      return XCTFail("Expected first lock to stage 1 dirty file, got \(firstLock)")
    }

    // H5: Second/repeated lock (with nil preservedURL and nil account) MUST NOT overwrite userId or preservedDirtyPath!
    domainClient.removeReturnURL = nil
    let secondLock = await coordinator.executeConfirmedTeardown(action: .lock, reason: "duplicate_lock", account: nil)
    guard case .locked(let secondAccount, _, let secondPath, _) = secondLock else {
      return XCTFail("Expected repeated lock to succeed, got \(secondLock)")
    }
    XCTAssertEqual(secondAccount, alice)
    XCTAssertEqual(secondPath, savedPath)

    // H7: Unlocking Alice keeps `preservedDirtyPath` persisted in ControlStateStore until explicitly cleared!
    let recon = try await coordinator.reconcileAccountOnSignIn(alice)
    XCTAssertTrue(recon.unlockedSameUser)
    XCTAssertEqual(recon.preservedDirtyPath, savedPath)
    XCTAssertFalse(ControlStateStore(layout: layout).isLocked())
    XCTAssertEqual(ControlStateStore(layout: layout).load()?.lockState.preservedDirtyPath, savedPath)

    try await coordinator.clearPreservedDirtyRestorePointer(removeFilesOnDisk: true)
    XCTAssertNil(ControlStateStore(layout: layout).load()?.lockState.preservedDirtyPath)
    XCTAssertFalse(FileManager.default.fileExists(atPath: savedPath))
  }

  func testTransientErrorAfterAuthRevokedSavesUnconfirmedMarkerAndRecoversOnRetry() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    _ = try await domainController.registerDomain()

    let attemptBox = LockedBox<Int>(0)
    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "POST", req.target == "/api/v1/oauth/token" {
        let n = attemptBox.modify { val -> Int in
          val += 1
          return val
        }
        if n == 1 {
          return .json(status: 503, object: ["error": "temporarily_unavailable"])
        }
        return .json(status: 200, object: [
          "access_token": "acc-recovered",
          "refresh_token": "ref-recovered",
          "expires_in": 3600,
          "family_id": "fam-1",
        ])
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: server.baseURLString, userId: "usr-1")
    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    // H10: Transient 503 after `auth.revoked` persists unconfirmed revocation marker and keeps credentials intact.
    let deferred = await coordinator.handleOnlineAuthRevoked(reason: "suspected")
    if case .deferredTransientError = deferred {} else {
      XCTFail("Expected deferredTransientError, got \(deferred)")
    }
    XCTAssertNotNil(coordinator.pendingUnconfirmedRevocation())

    // Retrying via `executePendingRevocationIfNeeded()` confirms token still valid, reconnects domain, and clears marker!
    let recovered = await coordinator.executePendingRevocationIfNeeded()
    XCTAssertEqual(recovered, .tokenStillValid)
    XCTAssertNil(coordinator.pendingUnconfirmedRevocation())
    let domainStatus = try await domainController.inspectDomainStatus()
    XCTAssertEqual(domainStatus?.isDisconnected, false)
  }

  func testSecondLockMergesIntoUniqueBatchAndRestoreCopiesFilesWithNonClobberingNames() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    let instanceUrl = "https://outpost.example.com"
    let alice = OutpostDriveAccountKey(instanceUrl: instanceUrl, userId: "usr-alice")
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: instanceUrl, userId: "usr-alice")

    let fixedDate = OutpostISO8601.parse("2026-12-24T12:00:00Z")!
    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      clock: { fixedDate }
    )

    // First lock stages `shared.txt` (v1) and `only-first.md`.
    let lock1Dir = tempDir.appendingPathComponent("Lock1Dirty", isDirectory: true)
    try FileManager.default.createDirectory(at: lock1Dir, withIntermediateDirectories: true)
    try Data("version 1".utf8).write(to: lock1Dir.appendingPathComponent("shared.txt"))
    try Data("first only".utf8).write(to: lock1Dir.appendingPathComponent("only-first.md"))
    domainClient.removeReturnURL = lock1Dir

    let lock1 = await coordinator.executeConfirmedTeardown(action: .lock, reason: "password_changed", account: alice)
    guard case .locked(_, _, let lock1Path, 2) = lock1, let firstStagedPath = lock1Path else {
      return XCTFail("Expected first lock to stage 2 files, got \(lock1)")
    }

    // Second lock BEFORE restore stages `shared.txt` (v2) and `nested/only-second.md`.
    let lock2Dir = tempDir.appendingPathComponent("Lock2Dirty", isDirectory: true)
    try FileManager.default.createDirectory(
      at: lock2Dir.appendingPathComponent("nested", isDirectory: true),
      withIntermediateDirectories: true
    )
    try Data("version 2".utf8).write(to: lock2Dir.appendingPathComponent("shared.txt"))
    try Data("second only".utf8).write(to: lock2Dir.appendingPathComponent("nested/only-second.md"))
    domainClient.removeReturnURL = lock2Dir

    let lock2 = await coordinator.executeConfirmedTeardown(action: .lock, reason: "session_revoked", account: alice)
    guard case .locked(_, _, let lock2Path, let mergedCount) = lock2, let secondStagedPath = lock2Path else {
      return XCTFail("Expected second lock to merge preserved files, got \(lock2)")
    }
    XCTAssertEqual(mergedCount, 4, "All 4 unsent files (v2 + unique batch v1 + both non-colliding files) must be preserved")
    XCTAssertNotEqual(firstStagedPath, secondStagedPath)
    XCTAssertFalse(
      FileManager.default.fileExists(atPath: firstStagedPath),
      "Earlier staged folder must be cleaned up after verified merge so no folder is orphaned"
    )

    // Unlock same user -> pointer remains persisted until restored.
    let recon = try await coordinator.reconcileAccountOnSignIn(alice)
    XCTAssertTrue(recon.unlockedSameUser)
    XCTAssertEqual(recon.preservedDirtyPath, secondStagedPath)

    // Calling restore before mountpoint exists throws and leaves preserved files & pointer untouched!
    let missingMount = tempDir.appendingPathComponent("NotMountedYet", isDirectory: true)
    do {
      _ = try await coordinator.restorePreservedDirtyFiles(intoMountpoint: missingMount)
      XCTFail("Expected mountpointUnavailable error")
    } catch let err as PreservedDirtyRestoreError {
      XCTAssertEqual(err, .mountpointUnavailable(path: missingMount.path))
    }
    XCTAssertEqual(ControlStateStore(layout: layout).load()?.lockState.preservedDirtyPath, secondStagedPath)
    XCTAssertTrue(FileManager.default.fileExists(atPath: secondStagedPath))

    // Now prepare live mountpoint with a colliding `shared.txt` already present.
    let liveMount = tempDir.appendingPathComponent("LiveMount", isDirectory: true)
    try FileManager.default.createDirectory(at: liveMount, withIntermediateDirectories: true)
    try Data("server version".utf8).write(to: liveMount.appendingPathComponent("shared.txt"))

    let restoreResult = try await coordinator.restorePreservedDirtyFiles(intoMountpoint: liveMount)
    XCTAssertEqual(restoreResult.restoredCount, 4)
    XCTAssertNil(restoreResult.remainingPreservedPath)

    // Existing mount file must NEVER be clobbered.
    XCTAssertEqual(try String(contentsOf: liveMount.appendingPathComponent("shared.txt"), encoding: .utf8), "server version")
    // Colliding restored file saved alongside with `<name> (Restored YYYY-MM-DD).<ext>`.
    XCTAssertEqual(
      try String(contentsOf: liveMount.appendingPathComponent("shared (Restored 2026-12-24).txt"), encoding: .utf8),
      "version 2"
    )
    XCTAssertEqual(try String(contentsOf: liveMount.appendingPathComponent("only-first.md"), encoding: .utf8), "first only")
    XCTAssertEqual(try String(contentsOf: liveMount.appendingPathComponent("nested/only-second.md"), encoding: .utf8), "second only")

    // Earlier lock's colliding `shared.txt` (v1) also restored inside its unique batch subfolder!
    let batchRel = try XCTUnwrap(restoreResult.restoredRelativePaths.first { $0.hasPrefix("Previous Unsaved (") && $0.hasSuffix("/shared.txt") })
    XCTAssertEqual(try String(contentsOf: liveMount.appendingPathComponent(batchRel), encoding: .utf8), "version 1")

    // Preserved directory & ControlStateStore pointer cleared ONLY after verified restore.
    XCTAssertFalse(FileManager.default.fileExists(atPath: secondStagedPath))
    XCTAssertNil(ControlStateStore(layout: layout).load()?.lockState.preservedDirtyPath)
  }

  func testWipeRemovesConflictPreviewsSyncAnchorSnapshotsAndDiagnosticsSnapshot() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com", userId: "usr-wipe")

    // Seed every durable store + conflict preview temp copy + sync-anchor-snapshots + diagnostics-snapshot.
    let fm = FileManager.default
    try fm.createDirectory(at: layout.conflictPreviewsDirectoryURL, withIntermediateDirectories: true)
    let roPreview = layout.conflictPreviewsDirectoryURL.appendingPathComponent("c1-local-secret.txt")
    try Data("sensitive conflict preview".utf8).write(to: roPreview)
    try fm.setAttributes([.posixPermissions: 0o444], ofItemAtPath: roPreview.path)

    try fm.createDirectory(at: layout.rootDirectoryURL, withIntermediateDirectories: true)
    try Data("{\"schema_version\":1,\"ordered_ids\":[],\"snapshots\":{}}".utf8).write(to: layout.syncAnchorSnapshotsURL)
    try DiagnosticsSnapshotStore(layout: layout).write(
      DriveDiagnosticsReport(
        capturedAt: "2026-12-24T12:00:00Z",
        appVersion: "0.1.0",
        appGroupId: "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
        keychainAccessGroup: "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
        domainIdentifier: "com.tumbleweedlabs.outpost.drive.domain",
        checks: [],
        overallOk: true
      )
    )
    try StatusSnapshotStore(layout: layout).write(
      DriveStatusSnapshot(capturedAt: "2026-12-24T12:00:00Z", connectionState: .synced)
    )
    _ = try DrivePreferencesStore(layout: layout).setUpdateCheckEnabled(false)

    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    let outcome = await coordinator.executeConfirmedTeardown(action: .wipe, reason: "device_revoked")
    XCTAssertEqual(outcome, .wiped(reason: "device_revoked"))

    // Verify ZERO residual sensitive files remain after wipe.
    XCTAssertFalse(fm.fileExists(atPath: layout.conflictPreviewsDirectoryURL.path))
    XCTAssertFalse(fm.fileExists(atPath: layout.syncAnchorSnapshotsURL.path))
    XCTAssertFalse(fm.fileExists(atPath: layout.diagnosticsSnapshotURL.path))
    XCTAssertFalse(fm.fileExists(atPath: layout.statusSnapshotURL.path))
    XCTAssertFalse(fm.fileExists(atPath: layout.controlStateURL.path))
    XCTAssertFalse(fm.fileExists(atPath: layout.preservedDirtyDirectoryURL.path))
    // Preferences intentionally preserved across account wipe.
    XCTAssertTrue(fm.fileExists(atPath: layout.preferencesURL.path))
  }

  func testPendingAndUnconfirmedRevocationMarkerWriteErrorsFailClosed() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    // 1. Failing `PendingRevocationMarkerStorage` fails closed before mutating credentials or domain!
    final class FailingPendingMarkerStorage: PendingRevocationMarkerStorage, @unchecked Sendable {
      func read() -> PendingRevocationMarker? { nil }
      func readStatus() -> PendingRevocationMarkerReadResult { .none }
      func write(_ marker: PendingRevocationMarker) throws {
        throw AuthStoreError.markerWriteFailed("disk full")
      }
      func clear() throws {}
    }

    let authDir = layout.authStoreDirectoryURL
    let authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: credStorage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: layout.containerURL.appendingPathComponent(FileSharedMetadataStorage.directoryName, isDirectory: true)
      ),
      pendingRevocationStorage: FailingPendingMarkerStorage(),
      appGroupDirectoryURL: authDir
    )
    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: "https://outpost.example.com",
        clientId: "outpost-drive",
        familyId: "fam-fail",
        refreshToken: "ref-fail",
        accessToken: "acc-fail",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
      ),
      userId: "usr-fail"
    )

    let coordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )
    let outcome = await coordinator.executeConfirmedTeardown(action: .wipe, reason: "device_revoked")
    if case .failed(let msg) = outcome {
      XCTAssertTrue(msg.contains("pending revocation marker"), "Unexpected message: \(msg)")
    } else {
      XCTFail("Expected .failed when pending revocation marker write fails, got \(outcome)")
    }
    if case .ok = authStore.readCredentials() {} else {
      XCTFail("Credentials must not be mutated before durable pending marker succeeds")
    }
    XCTAssertTrue(domainClient.snapshotOperations().isEmpty)

    // 2. Failing `unconfirmedRevocationStore.write` fails closed before disconnecting domain!
    try FileManager.default.createDirectory(at: layout.unconfirmedRevocationURL, withIntermediateDirectories: true)
    let onlineOutcome = await coordinator.handleOnlineAuthRevoked(reason: "session_revoked")
    if case .failed(let msg) = onlineOutcome {
      XCTAssertTrue(msg.contains("unconfirmed revocation marker"), "Unexpected message: \(msg)")
    } else {
      XCTFail("Expected .failed when unconfirmed revocation write fails, got \(onlineOutcome)")
    }
    XCTAssertTrue(domainClient.snapshotOperations().isEmpty)
  }

  private func makeSignedInAuthStore(
    layout: OutpostDriveAppGroupLayout,
    credStorage: InMemoryCredentialStorage,
    instanceUrl: String,
    userId: String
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
        familyId: "fam-1",
        refreshToken: "ref-1",
        accessToken: "acc-1",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
      ),
      userId: userId
    )
    return store
  }
}
