import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest

final class RecordingPasteboardWriter: DrivePasteboardWriting, @unchecked Sendable {
  private let lock = NSLock()
  var shouldSucceed = true
  private(set) var copiedStrings: [String] = []

  func copyString(_ value: String) -> Bool {
    lock.withLock {
      guard shouldSucceed else { return false }
      copiedStrings.append(value)
      return true
    }
  }

  func snapshotCopiedStrings() -> [String] {
    lock.withLock { copiedStrings }
  }
}

final class RecordingNotificationPoster: DriveUserNotificationPosting, @unchecked Sendable {
  struct Posted: Equatable, Sendable {
    let itemName: String
    let shareURL: String
    let handoffId: String
  }

  private let lock = NSLock()
  private(set) var notifications: [Posted] = []

  func postShareLinkCopiedNotification(itemName: String, shareURL: String, handoffId: String) async throws {
    lock.withLock {
      notifications.append(Posted(itemName: itemName, shareURL: shareURL, handoffId: handoffId))
    }
  }

  func snapshotNotifications() -> [Posted] {
    lock.withLock { notifications }
  }
}

final class ShareHandoffMockXPCClient: DriveExtensionXPCClient, @unchecked Sendable {
  private let lock = NSLock()
  var pendingBatch: [ShareLinkClipboardHandoffRecord] = []
  private(set) var drainCallCount = 0

  func ping() async throws -> XPCExtensionPingResponse {
    XPCExtensionPingResponse(
      ok: true,
      extensionBundleId: "com.tumbleweedlabs.outpost.drive.file-provider",
      domainIdentifier: "com.tumbleweedlabs.outpost.drive.domain",
      supportsSyncingTrash: false,
      isPaused: false,
      appGroupReadable: true,
      pendingShareLinkHandoffs: 0
    )
  }

  func notifyControlStateChanged() async throws -> XPCSimpleAck { XPCSimpleAck(ok: true) }

  func drainPendingShareLinkHandoffs() async throws -> XPCShareLinkHandoffBatch {
    lock.withLock {
      drainCallCount += 1
      let records = pendingBatch
      pendingBatch = []
      return XPCShareLinkHandoffBatch(records: records)
    }
  }

  func fetchDiagnostics() async throws -> XPCExtensionDiagnosticsResponse {
    XPCExtensionDiagnosticsResponse(ok: true, appGroupOk: true, keychainOk: true, supportsSyncingTrash: false)
  }

  func triggerRevocationCheck(reason: String) async throws -> XPCSimpleAck { XPCSimpleAck(ok: true) }
}

final class DriveShareLinkAndHandoffTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-share-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  private func makeAuthStore(layout: OutpostDriveAppGroupLayout, instanceUrl: String) -> OutpostAuthStoreCore {
    let authDir = layout.authStoreDirectoryURL
    let store = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: InMemoryCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: layout.containerURL.appendingPathComponent(FileSharedMetadataStorage.directoryName, isDirectory: true)
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: authDir),
      appGroupDirectoryURL: authDir
    )
    try! store.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: instanceUrl,
        clientId: OutpostClientProfile.drive.clientId,
        familyId: "fam_share",
        refreshToken: "ref_share",
        accessToken: "acc_share",
        accessExpiresAt: "2099-01-01T00:00:00Z"
      ),
      userId: "usr_share"
    )
    return store
  }

  func testShareLinkCRUDListActiveArchivedCreateAndRevokeAgainstOpenAPISchema() async throws {
    final class Capture: @unchecked Sendable {
      let lock = NSLock()
      var createdBody: [String: Any]?
      var createdIdempotencyKey: String?
      var revokedShareIds: [String] = []
    }
    let capture = Capture()

    let server = try CoreTestHTTPServer { req in
      XCTAssertEqual(req.header("X-Outpost-Drive-Protocol"), "1")
      XCTAssertEqual(req.header("Authorization"), "Bearer acc_share")

      if req.method == "POST" && req.target == "/api/v1/shares" {
        let body = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]
        capture.lock.withLock {
          capture.createdBody = body
          capture.createdIdempotencyKey = req.header("Idempotency-Key")
        }
        return .json(status: 201, object: [
          "id": "shr_new_1",
          "item_id": "itm_doc",
          "item_name": "deck.pdf",
          "item_kind": "file",
          "item_path": "Docs/deck.pdf",
          "label": "Board review",
          "permission": "read",
          "status": "active",
          "url": "/s/opaqueToken1234",
          "can_copy": true,
          "password_protected": true,
          "can_reveal_password": false,
          "view_count": 0,
          "download_count": 0,
          "expires_at": "2027-01-15T00:00:00Z",
          "created_at": "2026-12-24T12:00:00Z",
          "updated_at": "2026-12-24T12:00:00Z",
        ])
      }

      if req.method == "GET" && req.target.hasPrefix("/api/v1/shares") {
        let comps = URLComponents(string: "http://localhost\(req.target)")
        let lifecycle = comps?.queryItems?.first(where: { $0.name == "lifecycle" })?.value
        let cursor = comps?.queryItems?.first(where: { $0.name == "cursor" })?.value
        if lifecycle == "current" && cursor == nil {
          return .json(status: 200, object: [
            "items": [
              [
                "id": "shr_1",
                "item_id": "itm_doc",
                "label": "Page 1",
                "permission": "read",
                "status": "active",
                "url": "/s/tok1",
                "can_copy": true,
                "password_protected": false,
                "view_count": 4,
                "download_count": 1,
                "created_at": "2026-12-24T10:00:00Z",
                "updated_at": "2026-12-24T10:00:00Z",
              ],
            ],
            "next_cursor": "cur_page_2",
            "has_more": true,
          ])
        }
        if lifecycle == "current" && cursor == "cur_page_2" {
          return .json(status: 200, object: [
            "items": [
              [
                "id": "shr_2",
                "item_id": "itm_other",
                "label": "Page 2",
                "permission": "read",
                "status": "paused",
                "url": "https://public.example.test/s/tok2",
                "can_copy": true,
                "password_protected": false,
                "view_count": 0,
                "download_count": 0,
                "created_at": "2026-12-24T11:00:00Z",
                "updated_at": "2026-12-24T11:00:00Z",
              ],
            ],
            "next_cursor": NSNull(),
            "has_more": false,
          ])
        }
        if lifecycle == "archived" {
          return .json(status: 200, object: [
            "items": [
              [
                "id": "shr_revoked",
                "item_id": "itm_doc",
                "label": "Old link",
                "permission": "read",
                "status": "revoked",
                "can_copy": false,
                "password_protected": false,
                "view_count": 12,
                "download_count": 3,
                "revoked_at": "2026-12-23T00:00:00Z",
                "created_at": "2026-12-01T00:00:00Z",
                "updated_at": "2026-12-23T00:00:00Z",
              ],
            ],
            "next_cursor": NSNull(),
            "has_more": false,
          ])
        }
      }

      if req.method == "DELETE" && req.target == "/api/v1/shares/shr_new_1" {
        capture.lock.withLock { capture.revokedShareIds.append("shr_new_1") }
        return .simple(status: 204)
      }

      return .json(status: 404, object: ["code": "not_found"])
    }
    defer { server.stop() }

    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let authStore = makeAuthStore(layout: layout, instanceUrl: server.baseURLString)
    let http = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: OutpostDriveCustomCAStore(layout: layout),
      controlStateStore: ControlStateStore(layout: layout)
    )
    let service = DriveShareLinkService(httpClient: http)

    // 1. Create with label, expiry, password, and idempotency key (debugDescription redacts secret!).
    let createReq = CreateDriveShareLinkRequest(
      itemId: "itm_doc",
      label: "Board review",
      password: "super-secret-password",
      expiresAt: "2027-01-15T00:00:00Z",
      idempotencyKey: "idk-share-1"
    )
    XCTAssertFalse(createReq.debugDescription.contains("super-secret-password"))

    let created = try await service.createShareLink(createReq)
    XCTAssertEqual(created.id, "shr_new_1")
    XCTAssertTrue(created.passwordProtected)
    XCTAssertEqual(service.copyableURL(for: created), "\(server.baseURLString)/s/opaqueToken1234")
    XCTAssertFalse(created.debugDescription.contains("opaqueToken1234"))

    let sentBody = try XCTUnwrap(capture.lock.withLock { capture.createdBody })
    XCTAssertEqual(sentBody["item_id"] as? String, "itm_doc")
    XCTAssertEqual(sentBody["label"] as? String, "Board review")
    XCTAssertEqual(sentBody["password"] as? String, "super-secret-password")
    XCTAssertEqual(sentBody["expires_at"] as? String, "2027-01-15T00:00:00Z")
    XCTAssertEqual(capture.lock.withLock { capture.createdIdempotencyKey }, "idk-share-1")

    // 2. Paginate current links across 2 pages & list archived links.
    let current = try await service.listShareLinks(lifecycle: .current)
    XCTAssertEqual(current.map(\.id), ["shr_1", "shr_2"])
    XCTAssertEqual(service.copyableURL(for: current[0]), "\(server.baseURLString)/s/tok1")
    XCTAssertEqual(service.copyableURL(for: current[1]), "https://public.example.test/s/tok2")

    let archived = try await service.listShareLinks(lifecycle: .archived)
    XCTAssertEqual(archived.map(\.id), ["shr_revoked"])
    XCTAssertNil(service.copyableURL(for: archived[0]))

    // 3. Revoke
    try await service.revokeShareLink(id: "shr_new_1")
    XCTAssertEqual(capture.lock.withLock { capture.revokedShareIds }, ["shr_new_1"])
  }

  func testCopyShareLinkHandoffReceiverDeliversAtStartupViaXPCAndLiveAppGroupWatcherOnceOnly() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let handoffStore = ShareLinkHandoffStore(layout: layout)
    let prefsStore = DrivePreferencesStore(layout: layout)
    let pasteboard = RecordingPasteboardWriter()
    let notifier = RecordingNotificationPoster()
    let xpc = ShareHandoffMockXPCClient()

    let now = Date(timeIntervalSince1970: 1_798_113_600) // 2026-12-24T12:00:00Z
    let nowStr = OutpostISO8601.format(now)
    let futureStr = OutpostISO8601.format(now.addingTimeInterval(300))
    let expiredStr = OutpostISO8601.format(now.addingTimeInterval(-60))

    // Seed one older pending handoff + one expired handoff in canonical App Group store.
    try handoffStore.enqueue(
      ShareLinkClipboardHandoffRecord(
        handoffId: "hof_startup",
        itemId: "itm_1",
        itemName: "proposal.pdf",
        shareId: "shr_1",
        shareUrl: "https://cloud.example.test/s/startup1",
        createdAt: OutpostISO8601.format(now.addingTimeInterval(-10)),
        expiresAt: futureStr
      ),
      now: nowStr
    )
    try handoffStore.enqueue(
      ShareLinkClipboardHandoffRecord(
        handoffId: "hof_expired",
        itemId: "itm_2",
        itemName: "stale.pdf",
        shareId: "shr_2",
        shareUrl: "https://cloud.example.test/s/stale",
        createdAt: expiredStr,
        expiresAt: expiredStr
      ),
      now: nowStr
    )
    // Also enqueue a newer XPC-accelerated live record.
    xpc.pendingBatch = [
      ShareLinkClipboardHandoffRecord(
        handoffId: "hof_xpc",
        itemId: "itm_3",
        itemName: "live.md",
        shareId: "shr_3",
        shareUrl: "https://cloud.example.test/s/live3",
        createdAt: nowStr,
        expiresAt: futureStr
      ),
    ]

    let receiver = DriveShareLinkHandoffReceiver(
      layout: layout,
      handoffStore: handoffStore,
      preferencesStore: prefsStore,
      xpcClient: xpc,
      pasteboard: pasteboard,
      notificationPoster: notifier,
      clock: { now }
    )

    // M1: Startup processing copies ONLY the newest pending link (`hof_xpc`) so older links
    // never overwrite the clipboard, marks older ones superseded, and prunes expired records.
    let firstDelivered = await receiver.processPendingHandoffs()
    XCTAssertEqual(firstDelivered.map(\.handoffId), ["hof_xpc"])
    XCTAssertEqual(pasteboard.snapshotCopiedStrings(), ["https://cloud.example.test/s/live3"])
    XCTAssertEqual(notifier.snapshotNotifications().count, 1)

    // Second invocation delivers ZERO duplicates.
    let secondDelivered = await receiver.processPendingHandoffs()
    XCTAssertTrue(secondDelivered.isEmpty)
    XCTAssertEqual(notifier.snapshotNotifications().count, 1)

    // H1: Verify pruneExpiredAndDelivered is a no-op (no disk rewrite) when nothing changes,
    // so an idle watcher settles after its initial pass instead of spinning forever!
    let xpcCountBeforeIdleWatch = xpc.drainCallCount
    let watchTask = Task { () -> [ShareLinkClipboardHandoffRecord]? in
      let stream = receiver.watchAndDeliverHandoffs()
      var iterator = stream.makeAsyncIterator()
      return await iterator.next()
    }
    try handoffStore.enqueue(
      ShareLinkClipboardHandoffRecord(
        handoffId: "hof_watched",
        itemId: "itm_4",
        itemName: "watched.txt",
        shareId: "shr_4",
        shareUrl: "https://cloud.example.test/s/watched4",
        createdAt: nowStr,
        expiresAt: futureStr
      ),
      now: nowStr
    )
    let watchedBatch = await watchTask.value
    // L10: Watcher stream terminated cleanly when watchTask finished before handleIncomingURL runs!
    XCTAssertEqual(watchedBatch?.map(\.handoffId), ["hof_watched"])
    XCTAssertEqual(pasteboard.snapshotCopiedStrings().last, "https://cloud.example.test/s/watched4")
    // Confirm the watcher didn't spin (only startup + watch event drains occurred).
    XCTAssertLessThanOrEqual(xpc.drainCallCount - xpcCountBeforeIdleWatch, 4)

    // M1: Specific clicked handoffId wins over an older pending link (clipboard ends up with clicked link ONLY!).
    _ = try prefsStore.setNotificationsEnabled(false, now: nowStr)
    try handoffStore.enqueue(
      ShareLinkClipboardHandoffRecord(
        handoffId: "hof_older",
        itemId: "itm_old",
        itemName: "older.txt",
        shareId: "shr_old",
        shareUrl: "https://cloud.example.test/s/older",
        createdAt: OutpostISO8601.format(now.addingTimeInterval(-5)),
        expiresAt: futureStr
      ),
      now: nowStr
    )
    try handoffStore.enqueue(
      ShareLinkClipboardHandoffRecord(
        handoffId: "hof_wake",
        itemId: "itm_5",
        itemName: "wake.txt",
        shareId: "shr_5",
        shareUrl: "https://cloud.example.test/s/wake5",
        createdAt: nowStr,
        expiresAt: futureStr
      ),
      now: nowStr
    )
    let wakeURL = try XCTUnwrap(OutpostDriveCustomURL.copyShareLinkURL(handoffId: "hof_wake"))
    let wakeResult = await receiver.handleIncomingURL(wakeURL)
    XCTAssertEqual(wakeResult?.map(\.handoffId), ["hof_wake"])
    XCTAssertEqual(pasteboard.snapshotCopiedStrings().last, "https://cloud.example.test/s/wake5")
    XCTAssertFalse(pasteboard.snapshotCopiedStrings().contains("https://cloud.example.test/s/older"))
    XCTAssertEqual(notifier.snapshotNotifications().count, 2) // did NOT post toast when disabled!
  }

  func testAuthenticatedHTTPClientRetries401OnceAndRecords426WithoutWipingCredentials() async throws {
    final class AuthFlowState: @unchecked Sendable {
      let lock = NSLock()
      var shareCalls = 0
      var refreshCalls = 0
      var return426 = false
    }
    let state = AuthFlowState()

    let server = try CoreTestHTTPServer { req in
      if req.method == "POST" && req.target == "/api/v1/oauth/token" {
        state.lock.withLock { state.refreshCalls += 1 }
        return .json(status: 200, object: [
          "access_token": "acc_rotated_2",
          "refresh_token": "ref_rotated_2",
          "expires_in": 3600,
          "token_type": "Bearer",
          "scope": "drive:read drive:write offline_access",
        ])
      }
      if req.method == "GET" && req.target.hasPrefix("/api/v1/shares") {
        let should426 = state.lock.withLock { () -> Bool in
          state.shareCalls += 1
          return state.return426
        }
        if should426 {
          return .json(status: 426, object: [
            "error": "app_too_old",
            "min_drive_protocol_revision": 2,
            "message": "Please upgrade Outpost Drive.",
          ])
        }
        if req.header("Authorization") == "Bearer acc_share" {
          return .json(status: 401, object: ["error": "invalid_token"])
        }
        XCTAssertEqual(req.header("Authorization"), "Bearer acc_rotated_2")
        return .json(status: 200, object: ["items": [], "next_cursor": NSNull(), "has_more": false])
      }
      return .json(status: 404, object: ["code": "not_found"])
    }
    defer { server.stop() }

    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let authStore = makeAuthStore(layout: layout, instanceUrl: server.baseURLString)
    let controlStateStore = ControlStateStore(layout: layout)
    let http = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: OutpostDriveCustomCAStore(layout: layout),
      controlStateStore: controlStateStore
    )
    let service = DriveShareLinkService(httpClient: http)

    // 1. First call hits 401 -> refreshes token once -> succeeds with rotated token.
    let links = try await service.listShareLinks(lifecycle: .current)
    XCTAssertTrue(links.isEmpty)
    XCTAssertEqual(state.lock.withLock { state.refreshCalls }, 1)
    XCTAssertEqual(state.lock.withLock { state.shareCalls }, 2)

    // 2. 426 app_too_old records compatibility state WITHOUT revoking/wiping credentials!
    state.lock.withLock { state.return426 = true }
    do {
      _ = try await service.listShareLinks(lifecycle: .current)
      XCTFail("Expected 426 appTooOld")
    } catch let err as DriveShareLinkError {
      XCTAssertEqual(
        err,
        .apiError(.appTooOld(minProtocolRevision: 2, message: "Please upgrade Outpost Drive."))
      )
    }
    XCTAssertEqual(controlStateStore.load()?.compatibilityState?.status, .appTooOld)
    if case .ok(let rec) = authStore.readCredentials() {
      XCTAssertEqual(rec.accessToken, "acc_rotated_2")
    } else {
      XCTFail("426 app_too_old must never wipe stored credentials")
    }
  }
}
