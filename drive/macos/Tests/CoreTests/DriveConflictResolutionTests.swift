import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest

final class DriveConflictResolutionTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-conflict-res-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  private func makeAuthStore(layout: OutpostDriveAppGroupLayout, instanceUrl: String, userId: String = "usr_1") -> OutpostAuthStoreCore {
    let authDir = layout.authStoreDirectoryURL
    let credStorage = InMemoryCredentialStorage()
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
    try! store.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: instanceUrl,
        clientId: OutpostClientProfile.drive.clientId,
        familyId: "fam_1",
        refreshToken: "tok_refresh_1",
        accessToken: "tok_access_1",
        accessExpiresAt: "2099-01-01T00:00:00Z"
      ),
      userId: userId
    )
    return store
  }

  func testConflictCopyNamingMatchesWave1Parity() {
    XCTAssertEqual(
      DriveConflictCopyNaming.format(originalName: "budget.xlsx", deviceName: "ThinkPad X1", dateYYYYMMDD: "2026-12-23", attempt: 0),
      "budget (Conflict from ThinkPad X1 2026-12-23).xlsx"
    )
    XCTAssertEqual(
      DriveConflictCopyNaming.format(originalName: "budget.xlsx", deviceName: "ThinkPad/X1:Home", dateYYYYMMDD: "2026-12-23", attempt: 1),
      "budget (Conflict from ThinkPad X1 Home 2026-12-23) (2).xlsx"
    )
    XCTAssertEqual(
      DriveConflictCopyNaming.format(originalName: "Makefile", deviceName: "MacBook Pro", dateYYYYMMDD: "2026-12-24", attempt: 0),
      "Makefile (Conflict from MacBook Pro 2026-12-24)"
    )
    XCTAssertEqual(
      DriveConflictCopyNaming.format(originalName: ".env", deviceName: "Laptop", dateYYYYMMDD: "2026-12-24", attempt: 0),
      ".env (Conflict from Laptop 2026-12-24)"
    )
    XCTAssertEqual(
      DriveConflictCopyNaming.format(originalName: ".eslintrc.json", deviceName: "Laptop", dateYYYYMMDD: "2026-12-24", attempt: 0),
      ".eslintrc (Conflict from Laptop 2026-12-24).json"
    )
    let longStem = String(repeating: "é", count: 150) + ".md"
    let formatted = DriveConflictCopyNaming.format(originalName: longStem, deviceName: "MacBook", dateYYYYMMDD: "2026-12-24")
    XCTAssertLessThanOrEqual(formatted.utf8.count, 255)
    XCTAssertTrue(formatted.hasSuffix(".md"))
  }

  func testUnifiedListAndKeepMineKeepServerKeepBothEndToEnd() async throws {
    final class RequestLog: @unchecked Sendable {
      let lock = NSLock()
      var requests: [CoreTestHTTPServer.Request] = []
      var keepBothCollisionReturned = false
    }
    let log = RequestLog()

    let server = try CoreTestHTTPServer { req in
      log.lock.withLock { log.requests.append(req) }

      if req.method == "GET" && req.target == "/api/v1/drive/items/itm_mine" {
        return .json(status: 200, object: [
          "id": "itm_mine",
          "parent_id": "dir_docs",
          "name": "plan.md",
          "kind": "file",
          "size_bytes": 12,
          "write_etag": "\"etag-latest-server\"",
          "last_modified_device_name": "Workstation",
          "last_modified_source": "drive",
          "starred": false,
          "hidden": false,
        ])
      }

      if req.method == "POST" && req.target.hasPrefix("/api/v1/drive/items/upload") {
        let comps = URLComponents(string: "http://localhost\(req.target)")
        let name = comps?.queryItems?.first(where: { $0.name == "name" })?.value ?? ""
        let collision = comps?.queryItems?.first(where: { $0.name == "collision" })?.value
        if name == "plan.md" && collision == "replace" {
          XCTAssertEqual(req.header("If-Match"), "\"etag-latest-server\"")
          XCTAssertNotNil(req.header("Idempotency-Key"))
          XCTAssertEqual(req.header("X-Outpost-Drive-Protocol"), "1")
          XCTAssertEqual(String(data: req.body, encoding: .utf8), "my local draft")
          return .json(status: 200, object: [
            "id": "itm_mine",
            "name": "plan.md",
            "kind": "file",
            "size_bytes": req.body.count,
            "path": "Docs/plan.md",
            "etag": "\"etag-after-keep-mine\"",
            "write_etag": "\"etag-after-keep-mine\"",
            "starred": false,
            "hidden": false,
          ])
        }
        // Keep-both test: return 409 on attempt 0 to verify collision retry to ` (2)`.
        if name == "notes (Conflict from MacBook Pro 2026-12-24).md" {
          let shouldCollide = log.lock.withLock { () -> Bool in
            if !log.keepBothCollisionReturned {
              log.keepBothCollisionReturned = true
              return true
            }
            return false
          }
          if shouldCollide {
            return .json(status: 409, object: ["code": "already_exists", "existing_name": name])
          }
        }
        if name == "notes (Conflict from MacBook Pro 2026-12-24) (2).md" {
          XCTAssertNil(req.header("If-Match"))
          XCTAssertEqual(String(data: req.body, encoding: .utf8), "local keep both bytes")
          return .json(status: 201, object: [
            "id": "itm_copy_2",
            "name": name,
            "kind": "file",
            "size_bytes": req.body.count,
            "path": "Docs/\(name)",
            "etag": "\"etag-copy-2\"",
            "write_etag": "\"etag-copy-2\"",
            "starred": false,
            "hidden": false,
          ])
        }
      }

      return .json(status: 404, object: ["code": "not_found"])
    }
    defer { server.stop() }

    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let account = OutpostDriveAccountKey(instanceUrl: server.baseURLString, userId: "usr_1")
    let authStore = makeAuthStore(layout: layout, instanceUrl: server.baseURLString)
    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    let controlStateStore = ControlStateStore(layout: layout)
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    let intentStore = ConflictResolutionIntentStore(layout: layout)
    let trashHoldStore = TrashHoldStore(layout: layout)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let xpcClient = MockDriveExtensionXPCClient()

    let local1 = tempDir.appendingPathComponent("local1.md")
    let server1 = tempDir.appendingPathComponent("server1.md")
    try Data("my local draft".utf8).write(to: local1)
    try Data("server draft".utf8).write(to: server1)

    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_mine",
        instanceUrl: server.baseURLString,
        userId: "usr_1",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_mine",
        itemKind: .file,
        itemName: "plan.md",
        itemPath: "Docs/plan.md",
        parentId: "dir_docs",
        mimeType: "text/markdown",
        idempotencyKey: "idk_1",
        createdAt: "2026-12-24T12:00:00Z",
        localSourceURL: local1,
        localModifiedAt: "2026-12-24T12:00:00Z",
        localDeviceName: "MacBook Pro",
        serverSourceURL: server1,
        serverWriteEtag: "\"etag-old-server\"",
        serverModifiedAt: "2026-12-24T11:55:00Z",
        serverLastModifiedDeviceName: "Linux Desktop",
        serverLastModifiedSource: "drive"
      )
    )

    let local2 = tempDir.appendingPathComponent("local2.md")
    try Data("discard local bytes".utf8).write(to: local2)
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_server",
        instanceUrl: server.baseURLString,
        userId: "usr_1",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_server",
        itemKind: .file,
        itemName: "spec.md",
        itemPath: "Docs/spec.md",
        parentId: "dir_docs",
        mimeType: "text/markdown",
        idempotencyKey: "idk_2",
        createdAt: "2026-12-24T12:01:00Z",
        localSourceURL: local2,
        localModifiedAt: "2026-12-24T12:01:00Z",
        localDeviceName: "MacBook Pro",
        serverWriteEtag: "\"etag-srv-2\"",
        serverModifiedAt: "2026-12-24T12:00:30Z",
        serverLastModifiedDeviceName: "Web Browser",
        serverLastModifiedSource: "web"
      )
    )

    let local3 = tempDir.appendingPathComponent("local3.md")
    try Data("local keep both bytes".utf8).write(to: local3)
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_both",
        instanceUrl: server.baseURLString,
        userId: "usr_1",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_both",
        itemKind: .file,
        itemName: "notes.md",
        itemPath: "Docs/notes.md",
        parentId: "dir_docs",
        mimeType: "text/markdown",
        idempotencyKey: "idk_3",
        createdAt: "2026-12-24T12:02:00Z",
        localSourceURL: local3,
        localModifiedAt: "2026-12-24T12:02:00Z",
        localDeviceName: "MacBook Pro",
        serverWriteEtag: "\"etag-srv-3\"",
        serverModifiedAt: "2026-12-24T12:01:30Z",
        serverLastModifiedDeviceName: "iPhone",
        serverLastModifiedSource: "mobile"
      )
    )

    let http = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: customCAStore,
      controlStateStore: controlStateStore
    )
    let service = DriveConflictResolutionService(
      httpClient: http,
      conflictHandoffStore: conflictStore,
      conflictResolutionIntentStore: intentStore,
      trashHoldStore: trashHoldStore,
      domainController: domainController,
      xpcClient: xpcClient,
      jobPollWaiter: { _ in }
    )

    // Verify unified listing includes timestamps, sizes, text previews, and device attribution.
    let listed = service.listConflicts(forAccount: account)
    XCTAssertEqual(listed.count, 3)
    if case .syncConflict(let first) = listed[0] {
      XCTAssertEqual(first.conflictId, "cnf_mine")
      XCTAssertEqual(first.localTextPreview, "my local draft")
      XCTAssertEqual(first.serverTextPreview, "server draft")
      XCTAssertEqual(first.localByteSize, 14)
      XCTAssertEqual(first.serverByteSize, 12)
      XCTAssertEqual(first.serverLastModifiedDeviceName, "Linux Desktop")
      XCTAssertEqual(first.serverLastModifiedSource, "drive")
    } else {
      XCTFail("Expected syncConflict")
    }

    // 1. Keep Mine
    let mineRes = try await service.resolveKeepMine(conflictId: "cnf_mine", by: .app, account: account)
    XCTAssertEqual(mineRes.action, .keepMine)
    XCTAssertEqual(mineRes.newWriteEtag, "\"etag-after-keep-mine\"")
    XCTAssertFalse(conflictStore.listConflictEnvelopes().contains { $0.conflictId == "cnf_mine" })

    // 2. Keep Server -> writes frozen intent with shouldFetchContent = true, removes conflict, signals .workingSet + signalErrorResolved
    let srvRes = try await service.resolveKeepServer(conflictId: "cnf_server", by: .cli, account: account)
    XCTAssertEqual(srvRes.action, .keepServer)
    XCTAssertTrue(intentStore.shouldFetchContent(forItemId: "itm_server", forAccount: account))
    let srvIntent = try XCTUnwrap(intentStore.intent(forItemId: "itm_server", forAccount: account))
    XCTAssertEqual(srvIntent.strategy, .keepServer)
    XCTAssertEqual(srvIntent.targetServerWriteEtag, "\"etag-srv-2\"")
    XCTAssertFalse(conflictStore.listConflictEnvelopes().contains { $0.conflictId == "cnf_server" })

    // 3. Keep Both -> retries 409 to ` (2)`, writes shouldFetchContent=true intent for server restore, removes conflict
    let bothRes = try await service.resolveKeepBoth(conflictId: "cnf_both", by: .app, account: account)
    XCTAssertEqual(bothRes.action, .keepBoth)
    XCTAssertEqual(bothRes.conflictCopyFilename, "notes (Conflict from MacBook Pro 2026-12-24) (2).md")
    XCTAssertTrue(intentStore.shouldFetchContent(forItemId: "itm_both", forAccount: account))
    let bothIntent = try XCTUnwrap(intentStore.intent(forItemId: "itm_both", forAccount: account))
    XCTAssertEqual(bothIntent.strategy, .keepBoth)
    XCTAssertEqual(bothIntent.conflictCopyFilename, "notes (Conflict from MacBook Pro 2026-12-24) (2).md")
    XCTAssertTrue(conflictStore.listConflictEnvelopes().isEmpty)

    // Verify signalErrorResolved(.cannotSynchronize) and signalWorkingSet were called.
    let ops = domainClient.snapshotOperations()
    XCTAssertTrue(ops.contains(.signalErrorResolved(
      identifier: OutpostDriveMacConfig().domainIdentifier,
      errorDomain: NSFileProviderErrorDomain,
      errorCode: NSFileProviderError.cannotSynchronize.rawValue
    )))
    XCTAssertTrue(ops.contains(.signalEnumerator(
      identifier: OutpostDriveMacConfig().domainIdentifier,
      containerIdentifier: NSFileProviderItemIdentifier.workingSet.rawValue
    )))
  }

  func testTrashImpactHoldConfirmDeleteWithS3AsyncJobAndKeepFileAndBulkResolution() async throws {
    final class State: @unchecked Sendable {
      let lock = NSLock()
      var jobPollCount = 0
      var trashRequests: [[String: Any]] = []
    }
    let state = State()

    let server = try CoreTestHTTPServer { req in
      if req.method == "POST" && req.target == "/api/v1/drive/trash/impact" {
        return .json(status: 200, object: ["active_share_count": 1, "affected_item_count": 1])
      }
      if req.method == "GET" && req.target.hasPrefix("/api/v1/shares") {
        let comps = URLComponents(string: "http://localhost\(req.target)")
        let itemId = comps?.queryItems?.first(where: { $0.name == "item_id" })?.value ?? ""
        let shareId = itemId == "itm_s3" ? "shr_1" : "shr_2"
        return .json(status: 200, object: [
          "items": [
            [
              "id": shareId,
              "item_id": itemId,
              "label": "Public",
              "permission": "read",
              "status": "active",
              "can_copy": true,
              "password_protected": false,
              "view_count": 0,
              "download_count": 0,
              "created_at": "2026-12-24T12:00:00Z",
              "updated_at": "2026-12-24T12:00:00Z",
            ],
          ],
          "next_cursor": NSNull(),
          "has_more": false,
        ])
      }
      if req.method == "POST" && req.target == "/api/v1/drive/trash" {
        let obj = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any] ?? [:]
        state.lock.withLock { state.trashRequests.append(obj) }
        XCTAssertNotNil(req.header("Idempotency-Key"))
        XCTAssertEqual(req.header("X-Outpost-Drive-Protocol"), "1")
        let ids = obj["item_ids"] as? [String] ?? []
        if ids.contains("itm_s3") {
          return .json(status: 202, object: ["job_id": "job_trash_s3"])
        }
        if ids.contains("itm_changed") {
          return .json(status: 412, object: ["code": "version_conflict", "current_etag": "\"etag-newer\""])
        }
        return .simple(status: 204)
      }
      if req.method == "GET" && req.target == "/api/v1/jobs/job_trash_s3" {
        let count = state.lock.withLock { () -> Int in
          state.jobPollCount += 1
          return state.jobPollCount
        }
        if count == 1 {
          return .json(status: 200, object: ["id": "job_trash_s3", "status": "running"])
        }
        return .json(status: 200, object: ["id": "job_trash_s3", "status": "succeeded"])
      }
      return .json(status: 404, object: ["code": "not_found"])
    }
    defer { server.stop() }

    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let account = OutpostDriveAccountKey(instanceUrl: server.baseURLString, userId: "usr_1")
    let authStore = makeAuthStore(layout: layout, instanceUrl: server.baseURLString)
    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    let controlStateStore = ControlStateStore(layout: layout)
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    let intentStore = ConflictResolutionIntentStore(layout: layout)
    let trashHoldStore = TrashHoldStore(layout: layout)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    try trashHoldStore.upsertHold(
      TrashImpactHoldRecord(
        holdId: "hold_s3",
        itemId: "itm_s3",
        itemKind: .file,
        itemName: "shared-s3.pdf",
        itemPath: "shared-s3.pdf",
        expectedWriteEtag: "\"etag-s3\"",
        activeShareLinks: [TrashImpactShareLinkSummary(shareId: "shr_1", label: "Public", itemId: "itm_s3")],
        affectedShareCount: 1,
        createdAt: "2026-12-24T12:00:00Z",
        updatedAt: "2026-12-24T12:00:00Z"
      ),
      account: account
    )
    try trashHoldStore.upsertHold(
      TrashImpactHoldRecord(
        holdId: "hold_changed",
        itemId: "itm_changed",
        itemKind: .file,
        itemName: "changed.pdf",
        itemPath: "changed.pdf",
        expectedWriteEtag: "\"etag-old\"",
        activeShareLinks: [TrashImpactShareLinkSummary(shareId: "shr_2", label: "Team", itemId: "itm_changed")],
        affectedShareCount: 1,
        createdAt: "2026-12-24T12:01:00Z",
        updatedAt: "2026-12-24T12:01:00Z"
      ),
      account: account
    )
    try trashHoldStore.upsertHold(
      TrashImpactHoldRecord(
        holdId: "hold_keep",
        itemId: "itm_keep",
        itemKind: .folder,
        itemName: "Client Folder",
        itemPath: "Client Folder",
        expectedWriteEtag: nil,
        activeShareLinks: [TrashImpactShareLinkSummary(shareId: "shr_3", label: "Folder", itemId: "itm_keep")],
        affectedShareCount: 1,
        createdAt: "2026-12-24T12:02:00Z",
        updatedAt: "2026-12-24T12:02:00Z"
      ),
      account: account
    )

    let http = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: customCAStore,
      controlStateStore: controlStateStore
    )
    let service = DriveConflictResolutionService(
      httpClient: http,
      conflictHandoffStore: conflictStore,
      conflictResolutionIntentStore: intentStore,
      trashHoldStore: trashHoldStore,
      domainController: domainController,
      jobPollWaiter: { _ in }
    )

    // Keep file removes only hold_keep without hitting POST /api/v1/drive/trash.
    let keepRes = try await service.resolveTrashHoldKeepFile(holdId: "hold_keep", by: .app, account: account)
    XCTAssertEqual(keepRes.action, .keepFile)
    XCTAssertNil(trashHoldStore.hold(forItemId: "itm_keep", forAccount: account))
    XCTAssertTrue(state.lock.withLock { state.trashRequests.isEmpty })

    // Bulk confirmTrashAndRevokeShares: hold_s3 succeeds (after 202 + job polling), hold_changed fails with 412 and remains held
    // with its armed confirmation intent CLEARED (M7)!
    let bulk = await service.resolveAll(action: .confirmTrashAndRevokeShares, by: .cli, account: account)
    XCTAssertEqual(bulk.resolved.map(\.id), ["hold_s3"])
    XCTAssertEqual(bulk.failures.map(\.id), ["hold_changed"])
    XCTAssertEqual(state.lock.withLock { state.jobPollCount }, 2)
    XCTAssertNil(trashHoldStore.hold(forItemId: "itm_s3", forAccount: account))
    XCTAssertNotNil(trashHoldStore.hold(forItemId: "itm_changed", forAccount: account))
    XCTAssertNil(
      trashHoldStore.pendingConfirmation(
        forItemId: "itm_changed",
        holdId: "hold_changed",
        expectedWriteEtag: "\"etag-old\"",
        activeShareIds: ["shr_2"],
        forAccount: account
      )
    )
  }

  func testCrossAccountRefusalNameCollisionMutationKindsNewShareLinkHoldAndPlusEncoding() async throws {
    final class Capture: @unchecked Sendable {
      let lock = NSLock()
      var requests: [CoreTestHTTPServer.Request] = []
      var trashPostCount = 0
      var keepBothIdempotencyKeys: [String] = []
    }
    let capture = Capture()

    let server = try CoreTestHTTPServer { req in
      capture.lock.withLock { capture.requests.append(req) }

      // H3: Listing parent folder to resolve pending: name collision.
      if req.method == "GET" && req.target.hasPrefix("/api/v1/drive/items?") {
        return .json(status: 200, object: [
          "items": [
            [
              "id": "itm_real_server_id",
              "parent_id": "dir_col",
              "name": "a+b.txt",
              "kind": "file",
              "size_bytes": 10,
              "write_etag": "\"etag-colliding-server\"",
              "starred": false,
              "hidden": false,
            ],
          ],
          "next_cursor": NSNull(),
          "has_more": false,
        ])
      }

      // M2 & H3: Upload for `a+b.txt` must percent-encode `+` as `%2B` in query string!
      if req.method == "POST" && req.target.hasPrefix("/api/v1/drive/items/upload") {
        if req.target.contains("name=a%2Bb.txt") {
          XCTAssertEqual(req.header("If-Match"), "\"etag-colliding-server\"")
          return .json(status: 200, object: [
            "id": "itm_real_server_id",
            "parent_id": "dir_col",
            "name": "a+b.txt",
            "kind": "file",
            "size_bytes": req.body.count,
            "path": "a+b.txt",
            "etag": "\"etag-after-collision\"",
            "write_etag": "\"etag-after-collision\"",
            "starred": false,
            "hidden": false,
          ])
        }
        // M4: Return 409 protected_notes to prove non-already_exists 409 does NOT loop retries.
        if req.target.contains("protected") {
          return .json(status: 409, object: ["code": "protected_notes", "detail": "Protected Notes folder"])
        }
      }

      // H4: Rename, Move, Folder Create, and Server Rename (M5).
      if req.method == "GET" && req.target == "/api/v1/drive/items/itm_rename" {
        return .json(status: 200, object: [
          "id": "itm_rename",
          "name": "server-name.md",
          "kind": "file",
          "size_bytes": 5,
          "write_etag": "\"etag-ren-1\"",
          "starred": false,
          "hidden": false,
        ])
      }
      if req.method == "PATCH" && req.target == "/api/v1/drive/items/itm_rename" {
        XCTAssertEqual(req.header("If-Match"), "\"etag-ren-1\"")
        let body = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]
        return .json(status: 200, object: [
          "id": "itm_rename",
          "name": body?["name"] as? String ?? "local-name.md",
          "kind": "file",
          "size_bytes": 5,
          "write_etag": "\"etag-ren-2\"",
          "starred": false,
          "hidden": false,
        ])
      }
      if req.method == "GET" && req.target == "/api/v1/drive/items/itm_move" {
        return .json(status: 200, object: [
          "id": "itm_move",
          "name": "doc.md",
          "kind": "file",
          "size_bytes": 5,
          "write_etag": "\"etag-mov-1\"",
          "starred": false,
          "hidden": false,
        ])
      }
      if req.method == "POST" && req.target == "/api/v1/drive/items/transfer" {
        return .json(status: 200, object: [
          "items": [
            [
              "id": "itm_move",
              "parent_id": "dir_dest",
              "name": "doc.md",
              "kind": "file",
              "size_bytes": 5,
              "write_etag": "\"etag-mov-2\"",
              "starred": false,
              "hidden": false,
            ],
          ],
        ])
      }
      if req.method == "POST" && req.target == "/api/v1/drive/items/folders" {
        let body = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]
        return .json(status: 201, object: [
          "id": "dir_created_1",
          "name": body?["name"] as? String ?? "Projects",
          "kind": "folder",
          "size_bytes": 0,
          "starred": false,
          "hidden": false,
        ])
      }

      // H6: Re-checking trash impact + shares detects a newly created share link `shr_new_unseen`!
      if req.method == "POST" && req.target == "/api/v1/drive/trash/impact" {
        return .json(status: 200, object: ["active_share_count": 2, "affected_item_count": 1])
      }
      if req.method == "GET" && req.target.hasPrefix("/api/v1/shares") {
        return .json(status: 200, object: [
          "items": [
            [
              "id": "shr_orig",
              "item_id": "itm_hold_new",
              "label": "Original",
              "permission": "read",
              "status": "active",
              "can_copy": true,
              "password_protected": false,
              "view_count": 0,
              "download_count": 0,
              "created_at": "2026-12-24T12:00:00Z",
              "updated_at": "2026-12-24T12:00:00Z",
            ],
            [
              "id": "shr_new_unseen",
              "item_id": "itm_hold_new",
              "label": "Created while offline",
              "permission": "read",
              "status": "active",
              "can_copy": true,
              "password_protected": false,
              "view_count": 0,
              "download_count": 0,
              "created_at": "2026-12-24T12:05:00Z",
              "updated_at": "2026-12-24T12:05:00Z",
            ],
          ],
          "next_cursor": NSNull(),
          "has_more": false,
        ])
      }
      if req.method == "POST" && req.target == "/api/v1/drive/trash" {
        capture.lock.withLock { capture.trashPostCount += 1 }
        return .simple(status: 204)
      }
      return .json(status: 404, object: ["code": "not_found"])
    }
    defer { server.stop() }

    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let accountB = OutpostDriveAccountKey(instanceUrl: server.baseURLString, userId: "usr_B")
    let authStore = makeAuthStore(layout: layout, instanceUrl: server.baseURLString, userId: "usr_B")
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    let intentStore = ConflictResolutionIntentStore(layout: layout)
    let trashHoldStore = TrashHoldStore(layout: layout)
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: MockFileProviderDomainManagerClient())
    let http = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: OutpostDriveCustomCAStore(layout: layout),
      controlStateStore: ControlStateStore(layout: layout)
    )
    let service = DriveConflictResolutionService(
      httpClient: http,
      conflictHandoffStore: conflictStore,
      conflictResolutionIntentStore: intentStore,
      trashHoldStore: trashHoldStore,
      domainController: domainController,
      jobPollWaiter: { _ in }
    )

    // H2: Conflict from usr_A MUST be refused when signed in as usr_B (even with account: nil), with ZERO HTTP calls!
    let secretFile = tempDir.appendingPathComponent("secretA.txt")
    try Data("usr_A private data".utf8).write(to: secretFile)
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_usr_a",
        instanceUrl: "https://other.instance.test",
        userId: "usr_A",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_a",
        itemKind: .file,
        itemName: "secret.txt",
        idempotencyKey: "idk_a",
        createdAt: "2026-12-24T12:00:00Z",
        localSourceURL: secretFile,
        localModifiedAt: "2026-12-24T12:00:00Z"
      )
    )
    do {
      _ = try await service.resolveKeepMine(conflictId: "cnf_usr_a", by: .app, account: nil)
      XCTFail("Expected .accountMismatch")
    } catch let err as DriveConflictResolutionError {
      if case .accountMismatch(let expected, let signedIn) = err {
        XCTAssertEqual(expected.userId, "usr_A")
        XCTAssertEqual(signedIn?.userId, "usr_B")
      } else {
        XCTFail("Unexpected error: \(err)")
      }
    }
    XCTAssertTrue(capture.lock.withLock { capture.requests.isEmpty })

    // H3 + M2: Offline name_collision with `pending:...` ID and `+` in filename resolves colliding server item & encodes `%2B`!
    let plusFile = tempDir.appendingPathComponent("a+b.txt")
    try Data("plus content".utf8).write(to: plusFile)
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_col_plus",
        instanceUrl: server.baseURLString,
        userId: "usr_B",
        conflictKind: .nameCollision,
        mutationKind: .fileCreate,
        itemId: "pending:local_save_1",
        itemKind: .file,
        itemName: "a+b.txt",
        parentId: "dir_col",
        idempotencyKey: "idk_col_1",
        createdAt: "2026-12-24T12:01:00Z",
        localSourceURL: plusFile,
        localModifiedAt: "2026-12-24T12:01:00Z"
      )
    )
    let colRes = try await service.resolveKeepMine(conflictId: "cnf_col_plus", by: .app)
    XCTAssertEqual(colRes.itemId, "itm_real_server_id")
    XCTAssertEqual(colRes.newWriteEtag, "\"etag-after-collision\"")

    // H3: Keep server on `pending:...` name_collision writes intent against the REAL server ID!
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_col_srv",
        instanceUrl: server.baseURLString,
        userId: "usr_B",
        conflictKind: .nameCollision,
        mutationKind: .fileCreate,
        itemId: "pending:local_save_2",
        itemKind: .file,
        itemName: "a+b.txt",
        parentId: "dir_col",
        idempotencyKey: "idk_col_2",
        createdAt: "2026-12-24T12:01:30Z",
        localSourceURL: plusFile,
        localModifiedAt: "2026-12-24T12:01:30Z"
      )
    )
    let colSrvRes = try await service.resolveKeepServer(conflictId: "cnf_col_srv", by: .app)
    XCTAssertEqual(colSrvRes.itemId, "itm_real_server_id")
    XCTAssertTrue(intentStore.shouldFetchContent(forItemId: "itm_real_server_id", forAccount: accountB))

    // H4: Rename, Move, and Folder Create conflicts (no staged local file) resolve cleanly + enforce allowedActions!
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_ren",
        instanceUrl: server.baseURLString,
        userId: "usr_B",
        conflictKind: .versionConflict,
        mutationKind: .itemRename,
        itemId: "itm_rename",
        itemKind: .file,
        itemName: "local-name.md",
        previousName: "old.md",
        idempotencyKey: "idk_ren",
        createdAt: "2026-12-24T12:02:00Z",
        localModifiedAt: "2026-12-24T12:02:00Z"
      )
    )
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_mov",
        instanceUrl: server.baseURLString,
        userId: "usr_B",
        conflictKind: .moveConflict,
        mutationKind: .itemMove,
        itemId: "itm_move",
        itemKind: .file,
        itemName: "doc.md",
        destinationId: "dir_dest",
        idempotencyKey: "idk_mov",
        createdAt: "2026-12-24T12:03:00Z",
        localModifiedAt: "2026-12-24T12:03:00Z"
      )
    )
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_dir",
        instanceUrl: server.baseURLString,
        userId: "usr_B",
        conflictKind: .nameCollision,
        mutationKind: .folderCreate,
        itemId: "pending:dir_1",
        itemKind: .folder,
        itemName: "Projects",
        idempotencyKey: "idk_dir",
        createdAt: "2026-12-24T12:04:00Z",
        localModifiedAt: "2026-12-24T12:04:00Z"
      )
    )

    let movListed = try XCTUnwrap(service.conflict(id: "cnf_mov"))
    XCTAssertEqual(movListed.allowedActions, [.keepMine, .keepServer])
    do {
      _ = try await service.resolveKeepBoth(conflictId: "cnf_mov", by: .app)
      XCTFail("Expected .incompatibleAction for itemMove Keep Both")
    } catch let err as DriveConflictResolutionError {
      XCTAssertEqual(err, .incompatibleAction(id: "cnf_mov", action: .keepBoth))
    }

    let renRes = try await service.resolveKeepMine(conflictId: "cnf_ren", by: .app)
    XCTAssertEqual(renRes.newWriteEtag, "\"etag-ren-2\"")
    let movRes = try await service.resolveKeepMine(conflictId: "cnf_mov", by: .app)
    XCTAssertEqual(movRes.newWriteEtag, "\"etag-mov-2\"")
    let dirRes = try await service.resolveKeepMine(conflictId: "cnf_dir", by: .app)
    XCTAssertEqual(dirRes.itemId, "dir_created_1")

    // H6: Confirming Trash when a new Share Link was created since the hold MUST refuse and refresh the hold!
    try trashHoldStore.upsertHold(
      TrashImpactHoldRecord(
        holdId: "hold_stale_shares",
        itemId: "itm_hold_new",
        itemKind: .file,
        itemName: "deck.pdf",
        itemPath: "deck.pdf",
        expectedWriteEtag: "\"etag-h1\"",
        activeShareLinks: [TrashImpactShareLinkSummary(shareId: "shr_orig", label: "Original", itemId: "itm_hold_new")],
        affectedShareCount: 1,
        createdAt: "2026-12-24T12:00:00Z",
        updatedAt: "2026-12-24T12:00:00Z"
      ),
      account: accountB
    )
    do {
      _ = try await service.resolveTrashHoldConfirmDelete(holdId: "hold_stale_shares", by: .app)
      XCTFail("Expected .newShareLinksDetected")
    } catch let err as DriveConflictResolutionError {
      XCTAssertEqual(err, .newShareLinksDetected(holdId: "hold_stale_shares", itemId: "itm_hold_new", activeShareCount: 2))
    }
    XCTAssertEqual(capture.lock.withLock { capture.trashPostCount }, 0)
    let refreshedHold = try XCTUnwrap(trashHoldStore.hold(forItemId: "itm_hold_new", forAccount: accountB))
    XCTAssertEqual(refreshedHold.affectedShareCount, 2)
    XCTAssertEqual(Set(refreshedHold.activeShareLinks.map(\.shareId)), Set(["shr_orig", "shr_new_unseen"]))
  }

  func testKeepMineSupportsLargeTusStreamingUpload412ProtectionRemoteDeleteAndCustomCATLS() async throws {
    let certDir = tempDir.appendingPathComponent("tls-certs", isDirectory: true)
    let (_, leaf) = try CoreEphemeralTLSFixture.generateCAAndLeaf(in: certDir, prefix: "conflict")

    final class TusState: @unchecked Sendable {
      let lock = NSLock()
      var receivedTusBody = Data()
      var sawTusIfMatch: String?
      var sawTusProtocol: String?
      var sawRemoteDeleteUploadWithoutIfMatch = false
    }
    let tusState = TusState()

    let server = try CoreTestHTTPServer(tlsIdentity: leaf.serverIdentity) { req in
      if req.method == "GET" && req.target == "/api/v1/drive/items/itm_big" {
        return .json(status: 200, object: [
          "id": "itm_big",
          "parent_id": "dir_media",
          "name": "large.bin",
          "kind": "file",
          "size_bytes": 16,
          "write_etag": "\"etag-big-v2\"",
          "starred": false,
          "hidden": false,
        ])
      }
      if req.method == "POST" && req.target == "/api/v1/uploads" {
        tusState.lock.withLock {
          tusState.sawTusIfMatch = req.header("If-Match")
          tusState.sawTusProtocol = req.header("X-Outpost-Drive-Protocol")
        }
        return .simple(
          status: 201,
          headers: [
            "Tus-Resumable": "1.0.0",
            "Location": "/api/v1/uploads/upl_big_1",
            "Upload-Offset": "0",
          ]
        )
      }
      if req.method == "PATCH" && req.target == "/api/v1/uploads/upl_big_1" {
        let newOffset = tusState.lock.withLock { () -> Int in
          tusState.receivedTusBody.append(req.body)
          return tusState.receivedTusBody.count
        }
        return .simple(
          status: 204,
          headers: [
            "Tus-Resumable": "1.0.0",
            "Upload-Offset": String(newOffset),
            "X-Outpost-Item-Id": "itm_big",
            "ETag": "\"etag-big-v3\"",
          ]
        )
      }

      if req.method == "GET" && req.target == "/api/v1/drive/items/itm_raced" {
        return .json(status: 200, object: [
          "id": "itm_raced",
          "name": "raced.txt",
          "kind": "file",
          "size_bytes": 4,
          "write_etag": "\"etag-r1\"",
          "starred": false,
          "hidden": false,
        ])
      }
      if req.method == "POST" && req.target.hasPrefix("/api/v1/drive/items/upload") {
        let comps = URLComponents(string: "http://localhost\(req.target)")
        let name = comps?.queryItems?.first(where: { $0.name == "name" })?.value ?? ""
        if name == "raced.txt" {
          return .json(status: 412, object: ["code": "version_conflict", "current_etag": "\"etag-r2\""])
        }
        if name == "deleted-remote.md" {
          let noIfMatch = (req.header("If-Match") == nil)
          tusState.lock.withLock { tusState.sawRemoteDeleteUploadWithoutIfMatch = noIfMatch }
          return .json(status: 201, object: [
            "id": "itm_recreated",
            "name": name,
            "kind": "file",
            "size_bytes": req.body.count,
            "path": name,
            "etag": "\"etag-recreated\"",
            "write_etag": "\"etag-recreated\"",
            "starred": false,
            "hidden": false,
          ])
        }
      }
      if req.method == "GET" && req.target == "/api/v1/drive/items/itm_deleted" {
        return .json(status: 404, object: ["code": "not_found"])
      }
      return .json(status: 404, object: ["code": "not_found"])
    }
    defer { server.stop() }

    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let account = OutpostDriveAccountKey(instanceUrl: server.baseURLString, userId: "usr_1")
    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    _ = try customCAStore.importPEMString(leaf.caPEM, sourceFilename: "test-ca.pem")
    let authStore = makeAuthStore(layout: layout, instanceUrl: server.baseURLString)
    let controlStateStore = ControlStateStore(layout: layout)
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    let intentStore = ConflictResolutionIntentStore(layout: layout)
    let trashHoldStore = TrashHoldStore(layout: layout)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    // 1. Large file over HTTPS with Custom CA -> uses StreamingTusUploader!
    let bigFile = tempDir.appendingPathComponent("big.bin")
    let bigData = Data("0123456789ABCDEF-large-payload".utf8)
    try bigData.write(to: bigFile)
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_big",
        instanceUrl: server.baseURLString,
        userId: "usr_1",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_big",
        itemKind: .file,
        itemName: "large.bin",
        parentId: "dir_media",
        idempotencyKey: "idk_big",
        createdAt: "2026-12-24T12:00:00Z",
        localSourceURL: bigFile,
        localModifiedAt: "2026-12-24T12:00:00Z",
        serverWriteEtag: "\"etag-big-v1\""
      )
    )

    // 2. Raced file (returns 412 during upload) -> stays intact!
    let racedFile = tempDir.appendingPathComponent("raced.txt")
    try Data("raced".utf8).write(to: racedFile)
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_raced",
        instanceUrl: server.baseURLString,
        userId: "usr_1",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_raced",
        itemKind: .file,
        itemName: "raced.txt",
        idempotencyKey: "idk_raced",
        createdAt: "2026-12-24T12:01:00Z",
        localSourceURL: racedFile,
        localModifiedAt: "2026-12-24T12:01:00Z"
      )
    )

    // 3. Edit-vs-remote-delete (404 on GET item) -> re-creates without If-Match!
    let delFile = tempDir.appendingPathComponent("del.md")
    try Data("keep".utf8).write(to: delFile)
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_del",
        instanceUrl: server.baseURLString,
        userId: "usr_1",
        conflictKind: .editVsRemoteDelete,
        mutationKind: .fileEdit,
        itemId: "itm_deleted",
        itemKind: .file,
        itemName: "deleted-remote.md",
        idempotencyKey: "idk_del",
        createdAt: "2026-12-24T12:02:00Z",
        localSourceURL: delFile,
        localModifiedAt: "2026-12-24T12:02:00Z"
      )
    )

    let http = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: customCAStore,
      controlStateStore: controlStateStore
    )
    let service = DriveConflictResolutionService(
      httpClient: http,
      conflictHandoffStore: conflictStore,
      conflictResolutionIntentStore: intentStore,
      trashHoldStore: trashHoldStore,
      domainController: domainController,
      simpleUploadThresholdBytes: 10,
      tusChunkSizeBytes: 12,
      jobPollWaiter: { _ in }
    )

    let bigRes = try await service.resolveKeepMine(conflictId: "cnf_big", by: .app, account: account)
    XCTAssertEqual(bigRes.newWriteEtag, "\"etag-big-v3\"")
    XCTAssertEqual(tusState.lock.withLock { tusState.receivedTusBody }, bigData)
    XCTAssertEqual(tusState.lock.withLock { tusState.sawTusIfMatch }, "\"etag-big-v2\"")
    XCTAssertEqual(tusState.lock.withLock { tusState.sawTusProtocol }, "1")
    XCTAssertFalse(conflictStore.listConflictEnvelopes().contains { $0.conflictId == "cnf_big" })

    do {
      _ = try await service.resolveKeepMine(conflictId: "cnf_raced", by: .app, account: account)
      XCTFail("Expected .serverVersionChangedAgain")
    } catch let err as DriveConflictResolutionError {
      XCTAssertEqual(err, .serverVersionChangedAgain(itemId: "raced.txt", currentETag: "\"etag-r2\""))
    }
    XCTAssertTrue(conflictStore.listConflictEnvelopes().contains { $0.conflictId == "cnf_raced" })

    let delRes = try await service.resolveKeepMine(conflictId: "cnf_del", by: .app, account: account)
    // M5: After remote delete + recreate, result returns the NEW server item ID (`itm_recreated`)!
    XCTAssertEqual(delRes.itemId, "itm_recreated")
    XCTAssertEqual(delRes.newWriteEtag, "\"etag-recreated\"")
    XCTAssertTrue(tusState.lock.withLock { tusState.sawRemoteDeleteUploadWithoutIfMatch })
    XCTAssertFalse(conflictStore.listConflictEnvelopes().contains { $0.conflictId == "cnf_del" })
  }
}
