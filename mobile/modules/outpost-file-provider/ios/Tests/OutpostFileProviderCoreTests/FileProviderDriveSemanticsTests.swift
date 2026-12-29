import Foundation
import XCTest

@testable import OutpostAuthStoreCore
@testable import OutpostFileProviderCore
@testable import OutpostTusCore

// MARK: - Test Doubles

private final class SemanticsCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var state: CredentialReadResult

  init(_ initial: CredentialReadResult = .empty) {
    self.state = initial
  }

  func read() -> CredentialReadResult {
    lock.lock()
    defer { lock.unlock() }
    return state
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.lock()
    defer { lock.unlock() }
    state = .ok(record)
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    state = .empty
  }
}

private final class SemanticsAuthHttp: AuthHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private var handler: @Sendable (URL, [String: String], [(String, String)]) throws -> AuthHttpResponse

  init(_ handler: @escaping @Sendable (URL, [String: String], [(String, String)]) throws -> AuthHttpResponse) {
    self.handler = handler
  }

  func setHandler(_ handler: @escaping @Sendable (URL, [String: String], [(String, String)]) throws -> AuthHttpResponse) {
    lock.lock()
    self.handler = handler
    lock.unlock()
  }

  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    lock.lock()
    let h = handler
    lock.unlock()
    return try h(url, headers, formFields)
  }
}

private final class SemanticsFPHttp: FileProviderHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private var recordedRequests: [FileProviderHttpRequest] = []
  var onSend: (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)?
  var onDownload: (@Sendable (FileProviderHttpRequest, URL) throws -> FileProviderDownloadResponse)?
  var onUpload: (@Sendable (FileProviderHttpRequest, URL) throws -> FileProviderHttpResponse)?

  func requests() -> [FileProviderHttpRequest] {
    lock.lock()
    defer { lock.unlock() }
    return recordedRequests
  }

  func resetRequests() {
    lock.lock()
    recordedRequests.removeAll()
    lock.unlock()
  }

  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    lock.lock()
    recordedRequests.append(request)
    let handler = onSend
    lock.unlock()
    if let handler {
      return try handler(request)
    }
    return FileProviderHttpResponse(statusCode: 500)
  }

  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL
  ) throws -> FileProviderDownloadResponse {
    lock.lock()
    recordedRequests.append(request)
    let handler = onDownload
    lock.unlock()
    if let handler {
      return try handler(request, destinationURL)
    }
    return FileProviderDownloadResponse(statusCode: 500)
  }

  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL
  ) throws -> FileProviderHttpResponse {
    lock.lock()
    recordedRequests.append(request)
    let handler = onUpload
    lock.unlock()
    if let handler {
      return try handler(request, fileURL)
    }
    return FileProviderHttpResponse(statusCode: 500)
  }
}

private final class SemanticsTusUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  private let lock = NSLock()
  private var recorded: [FileProviderTusUploadRequest] = []
  var handler: (@Sendable (FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome)?

  func requests() -> [FileProviderTusUploadRequest] {
    lock.lock()
    defer { lock.unlock() }
    return recorded
  }

  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    lock.lock()
    recorded.append(request)
    let h = handler
    lock.unlock()
    if let h {
      return try h(request)
    }
    return .offline("unconfigured")
  }
}

private final class SynchronizedBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: T

  init(_ value: T) {
    self.value = value
  }

  func withValue<R>(_ body: (inout T) -> R) -> R {
    lock.lock()
    defer { lock.unlock() }
    return body(&value)
  }

  var current: T {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
}

// MARK: - Tests

final class FileProviderDriveSemanticsTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-fp-drive-semantics-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private struct Harness {
    let authStore: OutpostAuthStoreCore
    let authHttp: SemanticsAuthHttp
    let http: SemanticsFPHttp
    let tus: SemanticsTusUploader
    let stateStore: FileProviderStateStore
    let conflictStore: FileProviderConflictHandoffStore
    let trashHoldStore: FileProviderTrashHoldStore
    let service: FileProviderService
    let refreshedTargets: SynchronizedBox<[String?]>
    let revokedActions: SynchronizedBox<[DriveRevocationAction]>
    let nowBox: SynchronizedBox<Date>
  }

  private func makeDriveHarness(
    signedIn: Bool = true,
    capabilities: [String] = ["drive_write_etag", "drive_mutation_preconditions"],
    simpleUploadThresholdBytes: Int64 = FileProviderConstants.simpleUploadThresholdBytes,
    accessExpired: Bool = false
  ) throws -> Harness {
    let baseNow = Date(timeIntervalSince1970: 1_800_000_000)
    let nowBox = SynchronizedBox(baseNow)
    let authDir = tempDir.appendingPathComponent("auth-\(UUID().uuidString)", isDirectory: true)
    let stateDir = tempDir.appendingPathComponent("state-\(UUID().uuidString)", isDirectory: true)
    let conflictDir = tempDir.appendingPathComponent("conflicts-\(UUID().uuidString)", isDirectory: true)
    let trashHoldDir = tempDir.appendingPathComponent("outpost-drive-\(UUID().uuidString)", isDirectory: true)
    let sharedMetaDir = tempDir.appendingPathComponent("shared-meta-\(UUID().uuidString)", isDirectory: true)
    let shareHandoffDir = tempDir.appendingPathComponent("share-handoff-\(UUID().uuidString)", isDirectory: true)

    let authHttp = SemanticsAuthHttp { _, _, _ in
      AuthHttpResponse(
        statusCode: 200,
        body: Data(#"{"access_token":"at_refreshed","refresh_token":"rt_refreshed","expires_in":900,"family_id":"fam_1"}"#.utf8)
      )
    }

    let authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: SemanticsCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: sharedMetaDir,
        shareHandoffDirectoryURL: shareHandoffDir
      ),
      httpClient: authHttp,
      clock: { nowBox.current }
    )

    if signedIn {
      let expires = accessExpired
        ? baseNow.addingTimeInterval(-60)
        : baseNow.addingTimeInterval(900)
      try authStore.saveCredentials(
        AuthCredentialRecord(
          instanceUrl: "https://outpost.example.com",
          clientId: "outpost-drive",
          familyId: "fam_1",
          refreshToken: "rt_1",
          accessToken: "at_1",
          accessExpiresAt: OutpostAuthStoreCore.formatISO8601(expires)
        ),
        userId: "usr_alice"
      )
      try authStore.setSharedCapabilities(
        SharedCapabilitiesMetadata(
          instanceUrl: "https://outpost.example.com",
          capabilities: capabilities,
          updatedAt: OutpostAuthStoreCore.formatISO8601(baseNow)
        )
      )
    }

    let http = SemanticsFPHttp()
    let tus = SemanticsTusUploader()
    let stateStore = FileProviderStateStore(rootDirectoryURL: stateDir)
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: conflictDir)
    let trashHoldStore = FileProviderTrashHoldStore(rootDirectoryURL: trashHoldDir)
    let refreshedTargets = SynchronizedBox<[String?]>([])
    let revokedActions = SynchronizedBox<[DriveRevocationAction]>([])

    let service = FileProviderService(
      authStore: authStore,
      httpClient: http,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      trashHoldCoordinator: trashHoldStore,
      backgroundUploader: tus,
      profile: .drive,
      simpleUploadThresholdBytes: simpleUploadThresholdBytes,
      jobPollMaxDurationSeconds: 1.0,
      jobPollScheduleSeconds: [0.0],
      localDeviceName: { "MacBook-Pro" },
      clock: { nowBox.current },
      sleep: { interval in
        nowBox.withValue { $0 = $0.addingTimeInterval(interval) }
      },
      onParentRefreshNeeded: { target in
        refreshedTargets.withValue { $0.append(target) }
      },
      onAuthRevoked: { action in
        revokedActions.withValue { $0.append(action) }
      }
    )

    return Harness(
      authStore: authStore,
      authHttp: authHttp,
      http: http,
      tus: tus,
      stateStore: stateStore,
      conflictStore: conflictStore,
      trashHoldStore: trashHoldStore,
      service: service,
      refreshedTargets: refreshedTargets,
      revokedActions: revokedActions,
      nowBox: nowBox
    )
  }

  private func writeTempFile(_ name: String, contents: Data) throws -> URL {
    let url = tempDir.appendingPathComponent(name, isDirectory: false)
    try contents.write(to: url)
    return url
  }

  // MARK: - Slice 1: .drive Native-Pending Behavior (Zero pending-saves/, .workingSet-only signals)

  func testDriveModeDisablesPendingSavesOnOfflineCreateModifyDeleteAndDisablesReplay() throws {
    let h = try makeDriveHarness()
    h.stateStore.saveWriteETag("\"etag-1\"", for: "itm_1", name: "doc.md", parentId: "fld_1")
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }

    let fileURL = try writeTempFile("new.md", contents: Data("hello".utf8))

    // 1. Offline folder create throws serverUnreachable and writes ZERO pending-saves/ entries.
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: "fld_1",
        filename: "OfflineDir",
        isFolder: true,
        contentsURL: nil
      )
    ) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable, got \(error)")
        return
      }
    }

    // 2. Offline file create throws serverUnreachable and writes ZERO pending-saves/ entries.
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: "fld_1",
        filename: "new.md",
        isFolder: false,
        contentsURL: fileURL
      )
    ) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable, got \(error)")
        return
      }
    }

    // 3. Offline modify (rename + move + content) throws serverUnreachable and writes ZERO pending-saves/.
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_1",
        parentIdentifier: "fld_2",
        filename: "renamed.md",
        parentChanged: true,
        filenameChanged: true,
        contentsChanged: true,
        baseWriteETag: "\"etag-1\"",
        contentsURL: fileURL,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable, got \(error)")
        return
      }
    }

    // 4. Offline delete throws serverUnreachable and writes ZERO pending-saves/.
    XCTAssertThrowsError(
      try h.service.deleteItem(itemIdentifier: "itm_1", baseWriteETag: "\"etag-1\"")
    ) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable, got \(error)")
        return
      }
    }

    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: h.stateStore.pendingSavesDirectoryURL.path))

    // 5. Expired access token while offline throws serverUnreachable (never offlineOnly fallback).
    let expiredHarness = try makeDriveHarness(accessExpired: true)
    expiredHarness.authHttp.setHandler { _, _, _ in throw URLError(.notConnectedToInternet) }
    XCTAssertThrowsError(
      try expiredHarness.service.createItem(
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "offline.txt",
        isFolder: false,
        contentsURL: fileURL
      )
    ) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable, got \(error)")
        return
      }
    }
    XCTAssertTrue(expiredHarness.stateStore.listPendingMutations().isEmpty)

    // 6. Even if a stale entry exists in stateStore, replayPendingSaves / replayPendingMutations is a no-op in .drive mode.
    _ = try h.stateStore.enqueuePendingMutation(
      mutationId: "stale_1",
      kind: .folderCreate,
      itemId: "\(FileProviderConstants.pendingItemPrefix)stale_1",
      isFolder: true,
      parentId: nil,
      destinationId: nil,
      name: "StaleFolder",
      previousName: nil,
      mimeType: nil,
      baseWriteETag: nil,
      sourceFileURL: nil,
      idempotencyKey: "k-stale-1",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      now: h.nowBox.current
    )
    h.http.resetRequests()
    let summary = h.service.replayPendingSaves(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(summary, FileProviderReplaySummary())
    XCTAssertTrue(h.http.requests().isEmpty)

    // 7. enumerateItems in .drive mode never merges local pending-saves/ placeholders.
    h.http.onSend = { _ in
      FileProviderHttpResponse(
        statusCode: 200,
        body: Data(#"{"items":[],"next_cursor":null,"has_more":false}"#.utf8)
      )
    }
    let page = try h.service.enumerateItems(parentIdentifier: FileProviderConstants.rootIdentifier)
    XCTAssertTrue(page.items.isEmpty)
  }

  func testDriveModeNeverReturnsCleanMetadataWhileTusUploadOrS3JobIsStillRunningAndSignalsWorkingSetOnly() throws {
    let h = try makeDriveHarness(simpleUploadThresholdBytes: 4)
    h.stateStore.saveWriteETag("\"etag-1\"", for: "itm_1", name: "big.bin", parentId: "fld_parent")
    let bigFile = try writeTempFile("big.bin", contents: Data(repeating: 0xAA, count: 16))

    // 1. Large tus upload returning .scheduled must throw .serverUnreachable (never return clean/placeholder item).
    h.tus.handler = { _ in .scheduled(transferId: "tx_in_flight") }
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: "fld_parent",
        filename: "big.bin",
        isFolder: false,
        contentsURL: bigFile
      )
    ) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable while upload is running, got \(error)")
        return
      }
    }
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
    // No folder-specific refresh signals — only .workingSet if any.
    for target in h.refreshedTargets.current {
      XCTAssertEqual(target, FileProviderConstants.workingSetIdentifier)
    }

    // 2. S3 202 rename job still running after poll budget throws .serverUnreachable,
    //    never writes to pending-saves/, and signals .workingSet exclusively (never fld_parent).
    h.refreshedTargets.withValue { $0.removeAll() }
    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_1" {
        return FileProviderHttpResponse(statusCode: 202, body: Data(#"{"job_id":"job_rename_1"}"#.utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_rename_1" {
        h.nowBox.withValue { $0 = $0.addingTimeInterval(2.0) }
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"id":"job_rename_1","status":"running"}"#.utf8))
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_1",
        parentIdentifier: "fld_dest",
        filename: "big-renamed.bin",
        parentChanged: true,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: "\"etag-1\"",
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable while S3 job is running, got \(error)")
        return
      }
    }
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
    XCTAssertEqual(h.refreshedTargets.current, [FileProviderConstants.workingSetIdentifier])
  }

  // MARK: - Slice 2: .drive Lock-Safe Auth Failures & Durable Revocation Routing

  func testDriveAuthFailureRoutesThroughDurableLockRevocationAndPreservesConflictsAndState() throws {
    let h = try makeDriveHarness()
    h.stateStore.saveWriteETag("\"etag-keep\"", for: "itm_keep", name: "draft.md", parentId: "fld_1")
    let localDraft = try writeTempFile("draft-local.md", contents: Data("unsent edit".utf8))
    _ = try h.conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cf_survive_lock",
        instanceUrl: "https://outpost.example.com",
        userId: "usr_alice",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_keep",
        itemKind: .file,
        itemName: "draft.md",
        idempotencyKey: "idem-lock-1",
        createdAt: OutpostAuthStoreCore.formatISO8601(h.nowBox.current),
        localSourceURL: localDraft,
        localModifiedAt: OutpostAuthStoreCore.formatISO8601(h.nowBox.current)
      )
    )

    // API returns 401 -> refresh returns 400 invalid_grant + revocation_action="lock".
    h.http.onSend = { _ in FileProviderHttpResponse(statusCode: 401) }
    h.authHttp.setHandler { _, _, _ in
      AuthHttpResponse(
        statusCode: 400,
        body: Data(#"{"error":"invalid_grant","revocation_action":"lock"}"#.utf8)
      )
    }

    XCTAssertThrowsError(
      try h.service.fetchItem(identifier: "itm_keep")
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .notAuthenticated)
    }

    // Durable lock marker was written, callback received .lock, and conflicts + state survived untouched!
    XCTAssertEqual(h.authStore.getPendingRevocationMarker()?.action, .lock)
    XCTAssertEqual(h.revokedActions.current, [.lock])
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().map(\.conflictId), ["cf_survive_lock"])
    XCTAssertEqual(h.stateStore.writeETag(for: "itm_keep"), "\"etag-keep\"")

    // Subsequent call after credentials were cleared STILL routes through the durable .lock marker
    // without wiping conflicts or state.
    XCTAssertThrowsError(
      try h.service.enumerateItems(parentIdentifier: FileProviderConstants.rootIdentifier)
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .notAuthenticated)
    }
    XCTAssertEqual(h.revokedActions.current, [.lock, .lock])
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().map(\.conflictId), ["cf_survive_lock"])
    XCTAssertEqual(h.stateStore.writeETag(for: "itm_keep"), "\"etag-keep\"")
  }

  func testDriveAuthFailureRoutesThroughDurableWipeRevocationWithoutPrematureClearState() throws {
    let h = try makeDriveHarness()
    h.stateStore.saveWriteETag("\"etag-w\"", for: "itm_w", name: "secret.md", parentId: nil)
    let localSecret = try writeTempFile("secret-local.md", contents: Data("secret".utf8))
    _ = try h.conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cf_wipe_pending",
        instanceUrl: "https://outpost.example.com",
        userId: "usr_alice",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_w",
        itemKind: .file,
        itemName: "secret.md",
        idempotencyKey: "idem-wipe-1",
        createdAt: OutpostAuthStoreCore.formatISO8601(h.nowBox.current),
        localSourceURL: localSecret,
        localModifiedAt: OutpostAuthStoreCore.formatISO8601(h.nowBox.current)
      )
    )

    h.http.onSend = { _ in FileProviderHttpResponse(statusCode: 401) }
    h.authHttp.setHandler { _, _, _ in
      AuthHttpResponse(
        statusCode: 400,
        body: Data(#"{"error":"invalid_grant","revocation_action":"wipe"}"#.utf8)
      )
    }

    XCTAssertThrowsError(
      try h.service.fetchItem(identifier: "itm_w")
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .notAuthenticated)
    }

    XCTAssertEqual(h.authStore.getPendingRevocationMarker()?.action, .wipe)
    XCTAssertEqual(h.revokedActions.current, [.wipe])
    // Core itself must never call clearState() in .drive mode; teardown orchestrator owns wipe.
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().map(\.conflictId), ["cf_wipe_pending"])
    XCTAssertEqual(h.stateStore.writeETag(for: "itm_w"), "\"etag-w\"")
  }

  // MARK: - Slice 3: New .drive Error Cases, Colliding Item Lookup & /download Range Partial Fetch

  func testDriveErrorMappingsCoverAppTooOldInsufficientQuotaCannotSynchronizeAndTransientServerUnreachable() throws {
    let h = try makeDriveHarness()
    let fileURL = try writeTempFile("upload.bin", contents: Data("abc".utf8))

    // 1. 426 app_too_old on API call -> .appTooOld without clearing state or credentials.
    h.http.onSend = { _ in
      FileProviderHttpResponse(
        statusCode: 426,
        body: Data(#"{"code":"app_too_old","detail":"Update Outpost Drive","min_drive_protocol_revision":5,"server_version":"1.2.0"}"#.utf8)
      )
    }
    XCTAssertThrowsError(try h.service.enumerateItems(parentIdentifier: FileProviderConstants.rootIdentifier)) { error in
      XCTAssertEqual(
        error as? FileProviderError,
        .appTooOld(minProtocolRevision: 5, serverVersion: "1.2.0", message: "Update Outpost Drive")
      )
    }
    XCTAssertTrue(h.authStore.getSignInMarker().signedIn)

    // 2. 426 app_too_old during token refresh -> .appTooOld without wiping credentials.
    let expiredH = try makeDriveHarness(accessExpired: true)
    expiredH.authHttp.setHandler { _, _, _ in
      AuthHttpResponse(
        statusCode: 426,
        body: Data(#"{"error":"app_too_old","min_drive_protocol_revision":4,"server_version":"1.3.0"}"#.utf8)
      )
    }
    XCTAssertThrowsError(try expiredH.service.fetchItem(identifier: "itm_1")) { error in
      guard case FileProviderError.appTooOld(let minRev, let serverVer, _) = error else {
        XCTFail("Expected .appTooOld, got \(error)")
        return
      }
      XCTAssertEqual(minRev, 4)
      XCTAssertEqual(serverVer, "1.3.0")
    }
    XCTAssertTrue(expiredH.authStore.getSignInMarker().signedIn)

    // 3. 507 Insufficient Storage and 413 quota error -> .insufficientQuota.
    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(
        statusCode: 507,
        body: Data(#"{"code":"quota_exceeded","detail":"Storage quota exceeded"}"#.utf8)
      )
    }
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "upload.bin",
        isFolder: false,
        contentsURL: fileURL
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .insufficientQuota("Storage quota exceeded"))
    }

    // 3b. 413 with explicit body_too_large maps to .cannotSynchronize (not quota); unspecified 413 maps to .insufficientQuota.
    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(
        statusCode: 413,
        body: Data(#"{"code":"body_too_large","detail":"The file exceeds the simple upload limit."}"#.utf8)
      )
    }
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "upload.bin",
        isFolder: false,
        contentsURL: fileURL
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(let reason, nil) = error else {
        XCTFail("Expected .cannotSynchronize for 413 body_too_large, got \(error)")
        return
      }
      XCTAssertTrue(reason.contains("simple upload limit"))
    }

    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(
        statusCode: 413,
        body: Data(#"{"code":"storage_quota_exceeded","detail":"File exceeds quota"}"#.utf8)
      )
    }
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "upload.bin",
        isFolder: false,
        contentsURL: fileURL
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .insufficientQuota("File exceeds quota"))
    }

    // 4. Permanent 4xx (e.g. 409 protected_notes / 422 not_a_folder) -> .cannotSynchronize in .drive mode.
    h.http.onSend = { _ in
      FileProviderHttpResponse(
        statusCode: 409,
        body: Data(#"{"code":"protected_notes","detail":"Notes folder cannot be renamed"}"#.utf8)
      )
    }
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_notes",
        parentIdentifier: nil,
        filename: "Other",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: nil,
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(let reason, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize, got \(error)")
        return
      }
      XCTAssertTrue(reason.contains("Notes folder"))
      XCTAssertNil(conflictId)
    }

    // 5. Transient 500 / 429 in .drive mode -> .serverUnreachable.
    h.http.onSend = { _ in FileProviderHttpResponse(statusCode: 429, body: Data(#"{"detail":"Slow down"}"#.utf8)) }
    XCTAssertThrowsError(try h.service.fetchItem(identifier: "itm_1")) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable on 429 in .drive mode, got \(error)")
        return
      }
    }
  }

  func testFilenameCollisionLooksUpFullCollidingItemMetadataBeforeThrowing() throws {
    let h = try makeDriveHarness()
    let fileURL = try writeTempFile("report.pdf", contents: Data("pdf-bytes".utf8))

    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(
        statusCode: 409,
        body: Data(#"{"code":"already_exists","existing_name":"Report.pdf"}"#.utf8)
      )
    }
    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"items":[{"id":"itm_existing","parent_id":"fld_work","name":"Report.pdf","kind":"file","size_bytes":2048,"modified_at":"2026-12-24T10:00:00Z","mime_type":"application/pdf","write_etag":"\"etag-existing\""}],"next_cursor":null,"has_more":false}"#.utf8)
        )
      }
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_other" {
        return FileProviderHttpResponse(
          statusCode: 409,
          body: Data(#"{"code":"already_exists","existing_name":"Report.pdf"}"#.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    // 1. Create file collision (case-insensitive) fetches full colliding item metadata.
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: "fld_work",
        filename: "report.pdf",
        isFolder: false,
        contentsURL: fileURL
      )
    ) { error in
      guard case FileProviderError.filenameCollision(let existingName, let existingItem) = error else {
        XCTFail("Expected .filenameCollision with full item, got \(error)")
        return
      }
      XCTAssertEqual(existingName, "Report.pdf")
      XCTAssertEqual(existingItem?.itemIdentifier, "itm_existing")
      XCTAssertEqual(existingItem?.filename, "Report.pdf")
      XCTAssertEqual(existingItem?.parentItemIdentifier, "fld_work")
      XCTAssertEqual(existingItem?.documentSize, 2048)
      XCTAssertEqual(existingItem?.writeETag, "\"etag-existing\"")
    }

    // 2. Rename collision also looks up full colliding item metadata.
    h.stateStore.saveWriteETag("\"etag-other\"", for: "itm_other", name: "draft.pdf", parentId: "fld_work")
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_other",
        parentIdentifier: "fld_work",
        filename: "report.pdf",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: "\"etag-other\"",
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.filenameCollision(let existingName, let existingItem) = error else {
        XCTFail("Expected .filenameCollision on rename, got \(error)")
        return
      }
      XCTAssertEqual(existingName, "Report.pdf")
      XCTAssertEqual(existingItem?.itemIdentifier, "itm_existing")
      XCTAssertEqual(existingItem?.writeETag, "\"etag-existing\"")
    }
  }

  func testPartialDownloadTargetsDownloadEndpointHandles206And200AndStrictVersioning() throws {
    let h = try makeDriveHarness()
    let fullPayload = Data("0123456789ABCDEF".utf8) // 16 bytes

    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_media" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"id":"itm_media","parent_id":"fld_1","name":"clip.mp4","kind":"file","size_bytes":16,"modified_at":"2026-12-24T10:00:00Z","write_etag":"\"wtag-v1\""}"#.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    // 1. 206 Partial Content aligned to 4-byte boundary: requesting (5, 4) -> aligned (4, 8) -> bytes=4-11
    let dest206 = tempDir.appendingPathComponent("partial-206.bin")
    h.http.onDownload = { request, destinationURL in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_media/download")
      XCTAssertEqual(request.headers["Range"], "bytes=4-11")
      XCTAssertEqual(request.headers["If-Range"], "\"ctag-v1\"")
      let slice = fullPayload.subdata(in: 4..<12)
      try slice.write(to: destinationURL)
      return FileProviderDownloadResponse(
        statusCode: 206,
        headers: [
          "Content-Range": "bytes 4-11/16",
          "ETag": "\"ctag-v1\"",
          "X-Outpost-Write-ETag": "\"wtag-v1\"",
        ],
        fileURL: destinationURL
      )
    }

    let out206 = try h.service.fetchPartialContents(
      itemIdentifier: "itm_media",
      requestedRange: FileProviderByteRange(location: 5, length: 4),
      aligningTo: 4,
      expectedWriteETag: "\"wtag-v1\"",
      ifRangeETag: "\"ctag-v1\"",
      strictVersioning: true,
      destinationURL: dest206
    )
    XCTAssertEqual(out206.retrievedRange, FileProviderByteRange(location: 4, length: 8))
    // Bytes MUST sit at their real offset (4..<12) in the returned file for Apple NSFileProviderPartialContentFetching.
    let alignedFileBytes = try Data(contentsOf: out206.fileURL)
    XCTAssertEqual(alignedFileBytes.count, 12)
    XCTAssertEqual(alignedFileBytes.subdata(in: 4..<12), Data("456789AB".utf8))
    XCTAssertEqual(out206.writeETag, "\"wtag-v1\"")
    XCTAssertEqual(out206.contentETag, "\"ctag-v1\"")
    XCTAssertFalse(out206.wasFullResponseFallback)

    // 2. 200 OK full-body fallback; when ifRangeETag is nil, If-Range header is NOT sent (never sends writeETag as If-Range).
    let dest200 = tempDir.appendingPathComponent("partial-200.bin")
    h.http.onDownload = { request, destinationURL in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_media/download")
      XCTAssertEqual(request.headers["Range"], "bytes=4-11")
      XCTAssertNil(request.headers["If-Range"])
      try fullPayload.write(to: destinationURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: [
          "ETag": "\"ctag-other\"",
          "X-Outpost-Write-ETag": "\"wtag-v1\"",
        ],
        fileURL: destinationURL
      )
    }

    let out200 = try h.service.fetchPartialContents(
      itemIdentifier: "itm_media",
      requestedRange: FileProviderByteRange(location: 5, length: 4),
      aligningTo: 4,
      expectedWriteETag: "\"wtag-v1\"",
      ifRangeETag: nil,
      strictVersioning: true,
      destinationURL: dest200
    )
    XCTAssertEqual(out200.retrievedRange, FileProviderByteRange(location: 0, length: 16))
    XCTAssertEqual(try Data(contentsOf: out200.fileURL), fullPayload)
    XCTAssertEqual(out200.writeETag, "\"wtag-v1\"")
    XCTAssertTrue(out200.wasFullResponseFallback)

    // 3. strictVersioning mismatch when X-Outpost-Write-ETag changed mid-download -> .versionNoLongerAvailable (and cleans up temp file).
    let destStale = tempDir.appendingPathComponent("partial-stale.bin")
    h.http.onDownload = { _, destinationURL in
      try fullPayload.write(to: destinationURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: [
          "ETag": "\"ctag-v2\"",
          "X-Outpost-Write-ETag": "\"wtag-v2\"",
        ],
        fileURL: destinationURL
      )
    }
    XCTAssertThrowsError(
      try h.service.fetchPartialContents(
        itemIdentifier: "itm_media",
        requestedRange: FileProviderByteRange(location: 0, length: 8),
        aligningTo: 4,
        expectedWriteETag: "\"wtag-v1\"",
        strictVersioning: true,
        destinationURL: destStale
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .versionNoLongerAvailable(currentETag: "\"wtag-v2\""))
    }
    XCTAssertFalse(FileManager.default.fileExists(atPath: destStale.path))

    // 4. 416 Range Not Satisfiable -> .versionNoLongerAvailable.
    let dest416 = tempDir.appendingPathComponent("partial-416.bin")
    h.http.onDownload = { _, _ in
      FileProviderDownloadResponse(
        statusCode: 416,
        headers: ["Content-Range": "bytes */16", "ETag": "\"ctag-v2\""],
        fileURL: nil,
        errorBody: Data(#"{"code":"range_not_satisfiable"}"#.utf8)
      )
    }
    XCTAssertThrowsError(
      try h.service.fetchPartialContents(
        itemIdentifier: "itm_media",
        requestedRange: FileProviderByteRange(location: 0, length: 8),
        aligningTo: 4,
        expectedWriteETag: "\"wtag-v1\"",
        strictVersioning: false,
        destinationURL: dest416
      )
    ) { error in
      guard case FileProviderError.versionNoLongerAvailable = error else {
        XCTFail("Expected .versionNoLongerAvailable on 416, got \(error)")
        return
      }
    }
  }

  // MARK: - Slice 4: .drive Conflicts (412 Self-Heal, Re-Edit Update, Remote Delete, Reconnect Collision) & Trash Impact Holds

  func testDrive412ConflictSelfHealsViaSha256AndByteCompareAndStagesReadOnlyServerCopyWithReEditUpdate() throws {
    let h = try makeDriveHarness()
    h.stateStore.saveWriteETag("\"etag-v1\"", for: "itm_note", name: "plan.md", parentId: "fld_notes")

    let matchingBytes = Data("identical content".utf8)
    let matchingURL = try writeTempFile("plan-same.md", contents: matchingBytes)
    let matchingSha = try FileProviderByteComparator.sha256Hex(ofFileAt: matchingURL)

    // 1. Fast-path self-heal via content_sha256 (zero download call!).
    let downloadCount = SynchronizedBox(0)
    h.http.onUpload = { _, _ in FileProviderHttpResponse(statusCode: 412) }
    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_note" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("""
          {"id":"itm_note","parent_id":"fld_notes","name":"plan.md","kind":"file","size_bytes":\(matchingBytes.count),"modified_at":"2026-12-24T11:00:00Z","write_etag":"\\"etag-v2\\"","content_sha256":"\(matchingSha)","last_modified_device_name":"Linux Desktop","last_modified_source":"drive"}
          """.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    h.http.onDownload = { _, _ in
      downloadCount.withValue { $0 += 1 }
      return FileProviderDownloadResponse(statusCode: 500)
    }

    let selfHealed = try h.service.modifyItem(
      itemIdentifier: "itm_note",
      parentIdentifier: "fld_notes",
      filename: "plan.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-v1\"",
      contentsURL: matchingURL,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(downloadCount.current, 0)
    XCTAssertEqual(selfHealed.item.writeETag, "\"etag-v2\"")
    if case .matchedRemoteNoDuplicate = selfHealed.conflictResolution {
      // expected
    } else {
      XCTFail("Expected .matchedRemoteNoDuplicate, got \(String(describing: selfHealed.conflictResolution))")
    }
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)

    // 2. Fallback streaming 64 KiB byte compare self-heal when content_sha256 is absent.
    let bigIdentical = Data(repeating: 0x5A, count: 70 * 1024)
    let bigLocalURL = try writeTempFile("plan-big.md", contents: bigIdentical)
    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_note" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("""
          {"id":"itm_note","parent_id":"fld_notes","name":"plan.md","kind":"file","size_bytes":\(bigIdentical.count),"modified_at":"2026-12-24T11:05:00Z","write_etag":"\\"etag-v3\\""}
          """.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    h.http.onDownload = { _, destinationURL in
      downloadCount.withValue { $0 += 1 }
      try bigIdentical.write(to: destinationURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"etag-v3\""],
        fileURL: destinationURL
      )
    }

    let byteHealed = try h.service.modifyItem(
      itemIdentifier: "itm_note",
      parentIdentifier: "fld_notes",
      filename: "plan.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-v2\"",
      contentsURL: bigLocalURL,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(downloadCount.current, 1)
    XCTAssertEqual(byteHealed.item.writeETag, "\"etag-v3\"")
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)

    // 3. Genuine divergence: stages local + read-only server copy + attribution + returns .cannotSynchronize!
    let localEdit1 = Data("my local edit v1".utf8)
    let serverBytes = Data("remote edit from linux".utf8)
    let localEdit1URL = try writeTempFile("plan-edit-1.md", contents: localEdit1)
    let serverSha = try FileProviderByteComparator.sha256Hex(
      ofFileAt: try writeTempFile("server-ref.md", contents: serverBytes)
    )
    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_note" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("""
          {"id":"itm_note","parent_id":"fld_notes","name":"plan.md","kind":"file","size_bytes":\(serverBytes.count),"modified_at":"2026-12-24T11:10:00Z","path":"Notes/plan.md","mime_type":"text/markdown","write_etag":"\\"etag-v4\\"","content_sha256":"\(serverSha)","last_modified_device_name":"Arch Workstation","last_modified_source":"drive"}
          """.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    h.http.onDownload = { _, destinationURL in
      try serverBytes.write(to: destinationURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"etag-v4\""],
        fileURL: destinationURL
      )
    }

    var firstConflictId: String?
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_note",
        parentIdentifier: "fld_notes",
        filename: "plan.md",
        parentChanged: false,
        filenameChanged: false,
        contentsChanged: true,
        baseWriteETag: "\"etag-v1\"",
        contentsURL: localEdit1URL,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(_, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize on genuine 412 conflict, got \(error)")
        return
      }
      firstConflictId = conflictId
    }

    let id1 = try XCTUnwrap(firstConflictId)
    let envelopes1 = h.conflictStore.listConflictEnvelopes()
    XCTAssertEqual(envelopes1.count, 1)
    let env1 = try XCTUnwrap(envelopes1.first)
    XCTAssertEqual(env1.conflictId, id1)
    XCTAssertEqual(env1.source, FileProviderConstants.driveConflictHandoffSource)
    XCTAssertEqual(env1.conflictKind, .versionConflict)
    XCTAssertEqual(env1.serverVersion?.lastModifiedDeviceName, "Arch Workstation")
    XCTAssertEqual(env1.serverVersion?.lastModifiedSource, "drive")
    XCTAssertEqual(env1.serverVersion?.writeEtag, "\"etag-v4\"")
    XCTAssertEqual(env1.serverVersion?.modifiedAt, "2026-12-24T11:10:00Z")
    XCTAssertEqual(env1.localVersion.deviceName, "MacBook-Pro")
    let localStaged1 = h.conflictStore.rootDirectoryURL.appendingPathComponent(try XCTUnwrap(env1.localVersion.relativePath))
    let serverStaged1 = h.conflictStore.rootDirectoryURL.appendingPathComponent(try XCTUnwrap(env1.serverVersion?.relativePath))
    XCTAssertEqual(try Data(contentsOf: localStaged1), localEdit1)
    XCTAssertEqual(try Data(contentsOf: serverStaged1), serverBytes)
    // Server copy must be read-only (0o444).
    let serverPerms = try FileManager.default.attributesOfItem(atPath: serverStaged1.path)[.posixPermissions] as? Int
    XCTAssertEqual(serverPerms, 0o444)

    // 4. User edits the conflicted file AGAIN before resolving -> updates the SAME conflict record cleanly!
    h.nowBox.withValue { $0 = $0.addingTimeInterval(120) }
    let localEdit2 = Data("my updated local edit v2".utf8)
    let localEdit2URL = try writeTempFile("plan-edit-2.md", contents: localEdit2)

    var secondConflictId: String?
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_note",
        parentIdentifier: "fld_notes",
        filename: "plan.md",
        parentChanged: false,
        filenameChanged: false,
        contentsChanged: true,
        baseWriteETag: "\"etag-v1\"",
        contentsURL: localEdit2URL,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(_, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize on re-edit of conflicted file, got \(error)")
        return
      }
      secondConflictId = conflictId
    }

    XCTAssertEqual(secondConflictId, id1, "Re-editing a conflicted file must update the existing conflict record, not duplicate it")
    let envelopes2 = h.conflictStore.listConflictEnvelopes()
    XCTAssertEqual(envelopes2.count, 1)
    let env2 = try XCTUnwrap(envelopes2.first)
    XCTAssertEqual(try Data(contentsOf: localStaged1), localEdit2)
    XCTAssertNotEqual(env2.localVersion.modifiedAt, env1.localVersion.modifiedAt)

    // 5. If user edits the conflicted file so its bytes now match the server, it auto-heals AND clears the conflict!
    let healedURL = try writeTempFile("plan-matches-server.md", contents: serverBytes)
    let autoHealedAfterConflict = try h.service.modifyItem(
      itemIdentifier: "itm_note",
      parentIdentifier: "fld_notes",
      filename: "plan.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-v1\"",
      contentsURL: healedURL,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(autoHealedAfterConflict.item.writeETag, "\"etag-v4\"")
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)
  }

  func testDriveEditVsRemoteDeleteAndReconnectNameCollisionReturnCannotSynchronizeOrSelfHeal() throws {
    let h = try makeDriveHarness()
    h.stateStore.saveWriteETag("\"etag-gone\"", for: "itm_gone", name: "deleted.md", parentId: "fld_1")

    // 1. Edit vs remote delete (404 on upload) -> stages edit_vs_remote_delete + throws .cannotSynchronize.
    let localBytes = Data("still editing locally".utf8)
    let localURL = try writeTempFile("deleted-local.md", contents: localBytes)
    h.http.onUpload = { _, _ in FileProviderHttpResponse(statusCode: 404) }

    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_gone",
        parentIdentifier: "fld_1",
        filename: "deleted.md",
        parentChanged: false,
        filenameChanged: false,
        contentsChanged: true,
        baseWriteETag: "\"etag-gone\"",
        contentsURL: localURL,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(_, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize for edit_vs_remote_delete, got \(error)")
        return
      }
      XCTAssertNotNil(conflictId)
    }
    let remoteDelEnv = try XCTUnwrap(h.conflictStore.listConflictEnvelopes().first)
    XCTAssertEqual(remoteDelEnv.conflictKind, .editVsRemoteDelete)

    // 2. Reconnect name collision (createItem with mayAlreadyExist: true) with matching bytes -> auto-heals!
    let sameCreateBytes = Data("same reconnect file".utf8)
    let sameCreateURL = try writeTempFile("reconnect-same.md", contents: sameCreateBytes)
    let sameCreateSha = try FileProviderByteComparator.sha256Hex(ofFileAt: sameCreateURL)
    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(statusCode: 409, body: Data(#"{"code":"already_exists","existing_name":"sync.md"}"#.utf8))
    }
    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("""
          {"items":[{"id":"itm_remote_sync","parent_id":"fld_1","name":"sync.md","kind":"file","size_bytes":\(sameCreateBytes.count),"modified_at":"2026-12-24T12:00:00Z","write_etag":"\\"etag-sync\\"","content_sha256":"\(sameCreateSha)","last_modified_device_name":"Web Browser","last_modified_source":"web"}],"next_cursor":null,"has_more":false}
          """.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let healedCreate = try h.service.createItem(
      parentIdentifier: "fld_1",
      filename: "sync.md",
      isFolder: false,
      contentsURL: sameCreateURL,
      mayAlreadyExist: true,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(healedCreate.item.itemIdentifier, "itm_remote_sync")
    if case .matchedRemoteNoDuplicate = healedCreate.conflictResolution {
      // expected
    } else {
      XCTFail("Expected reconnect name collision auto-heal")
    }

    // 3. Reconnect name collision with diverging bytes -> stages name_collision + throws .cannotSynchronize.
    let diffCreateBytes = Data("divergent reconnect bytes".utf8)
    let diffCreateURL = try writeTempFile("reconnect-diff.md", contents: diffCreateBytes)
    h.http.onDownload = { _, destinationURL in
      try sameCreateBytes.write(to: destinationURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"etag-sync\""],
        fileURL: destinationURL
      )
    }

    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: "fld_1",
        filename: "sync.md",
        isFolder: false,
        contentsURL: diffCreateURL,
        mayAlreadyExist: true,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(_, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize for divergent reconnect collision, got \(error)")
        return
      }
      XCTAssertNotNil(conflictId)
    }

    let nameCollisionEnv = try XCTUnwrap(h.conflictStore.listConflictEnvelopes().first(where: { $0.conflictKind == .nameCollision }))
    XCTAssertEqual(nameCollisionEnv.mutationKind, .fileCreate)
    XCTAssertEqual(nameCollisionEnv.serverVersion?.lastModifiedDeviceName, "Web Browser")
    XCTAssertEqual(nameCollisionEnv.serverVersion?.lastModifiedSource, "web")
  }

  func testDriveDeleteChecksTrashImpactStagesTrashImpactHoldAndExecutesOnFrozenConfirmationWithS3Polling() throws {
    let h = try makeDriveHarness()
    h.stateStore.saveWriteETag("\"etag-shared-1\"", for: "itm_shared", name: "Proposal.pdf", parentId: "fld_work")

    let trashPostCount = SynchronizedBox(0)
    let pollCount = SynchronizedBox(0)
    let shareListJSON = SynchronizedBox(
      #"{"items":[{"id":"shr_1","item_id":"itm_shared","item_path":"Work/Proposal.pdf","label":"Client Review","status":"active","expires_at":"2027-01-01T00:00:00Z"}],"next_cursor":null,"has_more":false}"#
    )
    let impactJSON = SynchronizedBox(#"{"active_share_count":1,"affected_item_count":1}"#)

    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_shared" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"id":"itm_shared","parent_id":"fld_work","name":"Proposal.pdf","kind":"file","size_bytes":4096,"modified_at":"2026-12-24T12:00:00Z","path":"Work/Proposal.pdf","mime_type":"application/pdf","write_etag":"\"etag-shared-1\""}"#.utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(impactJSON.current.utf8)
        )
      }
      if request.method == "GET" && request.url.path == "/api/v1/shares" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(shareListJSON.current.utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        trashPostCount.withValue { $0 += 1 }
        XCTAssertNotNil(request.headers["Idempotency-Key"])
        let bodyJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(request.body)) as? [String: Any])
        XCTAssertEqual(bodyJSON["item_ids"] as? [String], ["itm_shared"])
        let expected = bodyJSON["expected_write_etag"] as? [String: String]
        XCTAssertEqual(expected?["itm_shared"], "\"etag-shared-1\"")
        return FileProviderHttpResponse(statusCode: 202, body: Data(#"{"job_id":"job_trash_1"}"#.utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_trash_1" {
        let count = pollCount.withValue { c -> Int in
          c += 1
          return c
        }
        let status = (count >= 2) ? "succeeded" : "running"
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"id":"job_trash_1","status":"\#(status)"}"#.utf8))
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    // 1. Unconfirmed delete with active Share Link stages trashImpactHold (both conflict handoff + frozen trash-holds.json)
    //    and fails cleanly WITHOUT calling POST /api/v1/drive/trash or writing pending-saves/.
    var stagedHoldId: String?
    XCTAssertThrowsError(
      try h.service.deleteItem(itemIdentifier: "itm_shared", baseWriteETag: "\"etag-shared-1\"")
    ) { error in
      guard case FileProviderError.activeShareLinkHold(let count, let holdId, let existingItem) = error else {
        XCTFail("Expected .activeShareLinkHold, got \(error)")
        return
      }
      XCTAssertEqual(count, 1)
      XCTAssertNotNil(holdId)
      XCTAssertEqual(existingItem?.itemIdentifier, "itm_shared")
      XCTAssertEqual(existingItem?.filename, "Proposal.pdf")
      stagedHoldId = holdId
    }
    XCTAssertEqual(trashPostCount.current, 0)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)

    let holdId = try XCTUnwrap(stagedHoldId)
    let holdConflict = try XCTUnwrap(h.conflictStore.listConflictEnvelopes().first)
    XCTAssertEqual(holdConflict.conflictKind, .trashImpactHold)
    XCTAssertEqual(holdConflict.activeShareCount, 1)

    let frozenHold = try XCTUnwrap(
      h.trashHoldStore.activeHold(
        forItemId: "itm_shared",
        instanceUrl: "https://outpost.example.com",
        userId: "usr_alice"
      )
    )
    XCTAssertEqual(frozenHold.kind, "trash_impact_hold")
    XCTAssertEqual(frozenHold.holdId, holdId)
    XCTAssertEqual(frozenHold.expectedWriteEtag, "\"etag-shared-1\"")
    XCTAssertEqual(frozenHold.activeShareLinks.map(\.shareId), ["shr_1"])

    // Verify frozen JSON wire keys directly (100% compatible with OutpostDriveMacCore.TrashHoldStore).
    let rawHoldData = try Data(contentsOf: h.trashHoldStore.fileURL)
    let rawJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: rawHoldData) as? [String: Any])
    XCTAssertEqual(rawJSON["schema_version"] as? Int, 1)
    let holdsDict = try XCTUnwrap(rawJSON["holds"] as? [String: Any])
    let itemHoldJSON = try XCTUnwrap(holdsDict["itm_shared"] as? [String: Any])
    XCTAssertEqual(itemHoldJSON["kind"] as? String, "trash_impact_hold")
    XCTAssertEqual(itemHoldJSON["affected_share_count"] as? Int, 1)

    // 2. Write a stale confirmation (wrong ETag) -> must STILL be held!
    try h.trashHoldStore.setConfirmationIntent(
      FileProviderTrashHoldConfirmation(
        intentId: "intent-stale",
        holdId: holdId,
        itemId: "itm_shared",
        action: .confirmTrashAndRevokeShares,
        expectedWriteEtag: "\"etag-wrong\"",
        confirmedShareIds: ["shr_1"],
        requestedAt: "2026-12-24T12:01:00Z",
        requestedBy: "app"
      ),
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      now: "2026-12-24T12:01:00Z"
    )
    XCTAssertThrowsError(
      try h.service.deleteItem(itemIdentifier: "itm_shared", baseWriteETag: "\"etag-shared-1\"")
    ) { error in
      guard case FileProviderError.activeShareLinkHold = error else {
        XCTFail("Expected stale ETag confirmation to stay held, got \(error)")
        return
      }
    }
    XCTAssertEqual(trashPostCount.current, 0)

    // 3. If a NEW Share Link (shr_2) appears after user confirmed shr_1, MUST NOT silently revoke!
    try h.trashHoldStore.setConfirmationIntent(
      FileProviderTrashHoldConfirmation(
        intentId: "intent-only-shr1",
        holdId: holdId,
        itemId: "itm_shared",
        action: .confirmTrashAndRevokeShares,
        expectedWriteEtag: "\"etag-shared-1\"",
        confirmedShareIds: ["shr_1"],
        requestedAt: "2026-12-24T12:01:30Z",
        requestedBy: "app"
      ),
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      now: "2026-12-24T12:01:30Z"
    )
    impactJSON.withValue { $0 = #"{"active_share_count":2,"affected_item_count":1}"# }
    shareListJSON.withValue {
      $0 = #"{"items":[{"id":"shr_1","item_id":"itm_shared","item_path":"Work/Proposal.pdf","label":"Client Review","status":"active"},{"id":"shr_2","item_id":"itm_shared","item_path":"Work/Proposal.pdf","label":"New Link","status":"active"}],"next_cursor":null,"has_more":false}"#
    }
    var refreshedHoldId: String?
    XCTAssertThrowsError(
      try h.service.deleteItem(itemIdentifier: "itm_shared", baseWriteETag: "\"etag-shared-1\"")
    ) { error in
      guard case FileProviderError.activeShareLinkHold(let count, let nextHoldId, _) = error else {
        XCTFail("Expected newly added Share Link to trigger fresh hold, got \(error)")
        return
      }
      XCTAssertEqual(count, 2)
      refreshedHoldId = nextHoldId
    }
    XCTAssertEqual(trashPostCount.current, 0)
    let holdId2 = try XCTUnwrap(refreshedHoldId)
    XCTAssertNotEqual(holdId2, holdId, "New Share Link must mint a new holdId and invalidate prior confirmation")
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().count, 1)

    // 4. Write matching frozen confirmation intent covering BOTH shr_1 & shr_2 -> executes POST /api/v1/drive/trash + polls S3 202 job + cleans up hold!
    try h.trashHoldStore.setConfirmationIntent(
      FileProviderTrashHoldConfirmation(
        intentId: "intent-confirmed-2",
        holdId: holdId2,
        itemId: "itm_shared",
        action: .confirmTrashAndRevokeShares,
        expectedWriteEtag: "\"etag-shared-1\"",
        confirmedShareIds: ["shr_1", "shr_2"],
        requestedAt: "2026-12-24T12:02:00Z",
        requestedBy: "app"
      ),
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      now: "2026-12-24T12:02:00Z"
    )

    let deleteOutcome = try h.service.deleteItem(itemIdentifier: "itm_shared", baseWriteETag: "\"etag-shared-1\"")
    XCTAssertFalse(deleteOutcome.queuedOffline)
    XCTAssertFalse(deleteOutcome.jobStillRunning)
    XCTAssertEqual(trashPostCount.current, 1)
    XCTAssertEqual(pollCount.current, 2)
    XCTAssertNil(
      h.trashHoldStore.activeHold(
        forItemId: "itm_shared",
        instanceUrl: "https://outpost.example.com",
        userId: "usr_alice"
      )
    )
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
  }

  // MARK: - Critic Regression Tests

  func testDriveRenamePlusEdit412PreservesLocalBytesAndNormalUploadClearsConflict() throws {
    let h = try makeDriveHarness()
    h.stateStore.saveWriteETag("\"etag-1\"", for: "itm_combo", name: "old.md", parentId: "fld_1")
    let localBytes = Data("brand new edited text".utf8)
    let serverBytes = Data("remote edit on server".utf8)
    let localURL = try writeTempFile("combo-local.md", contents: localBytes)
    let serverSha = try FileProviderByteComparator.sha256Hex(
      ofFileAt: try writeTempFile("combo-server.md", contents: serverBytes)
    )

    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_combo" {
        return FileProviderHttpResponse(statusCode: 412)
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_combo" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("""
          {"id":"itm_combo","parent_id":"fld_1","name":"old.md","kind":"file","size_bytes":\(serverBytes.count),"modified_at":"2026-12-24T13:00:00Z","write_etag":"\\"etag-2\\"","content_sha256":"\(serverSha)","last_modified_device_name":"Linux","last_modified_source":"drive"}
          """.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    h.http.onDownload = { _, dest in
      try serverBytes.write(to: dest)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"etag-2\""],
        fileURL: dest
      )
    }

    // 1. Rename + edit hitting 412 MUST stage local edited bytes (never leave localVersion empty!).
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_combo",
        parentIdentifier: "fld_1",
        filename: "new.md",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: true,
        baseWriteETag: "\"etag-1\"",
        contentsURL: localURL,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(_, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize, got \(error)")
        return
      }
      XCTAssertNotNil(conflictId)
    }

    let env = try XCTUnwrap(h.conflictStore.listConflictEnvelopes().first)
    let stagedLocalRel = try XCTUnwrap(env.localVersion.relativePath)
    XCTAssertEqual(
      try Data(contentsOf: h.conflictStore.rootDirectoryURL.appendingPathComponent(stagedLocalRel)),
      localBytes
    )

    // 2. Subsequent normal successful upload on the same item clears the active conflict cleanly!
    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(
        statusCode: 200,
        headers: ["ETag": "\"etag-3\""],
        body: Data(#"{"id":"itm_combo","parent_id":"fld_1","name":"old.md","kind":"file","size_bytes":21,"write_etag":"\"etag-3\""}"#.utf8)
      )
    }
    let ok = try h.service.modifyItem(
      itemIdentifier: "itm_combo",
      parentIdentifier: "fld_1",
      filename: "old.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-2\"",
      contentsURL: localURL,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(ok.item.writeETag, "\"etag-3\"")
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)
  }

  func testDriveRetryAfterRenameAlreadySucceededContinuesWithoutFalseConflict() throws {
    let h = try makeDriveHarness()
    let baseContent = Data("base content".utf8)
    let baseSha = try FileProviderByteComparator.sha256Hex(
      ofFileAt: try writeTempFile("retry-base.md", contents: baseContent)
    )
    h.stateStore.saveWriteETags(
      from: [
        FileProviderDriveItem(
          id: "itm_retry",
          parentId: "fld_1",
          name: "before.md",
          kind: "file",
          sizeBytes: Int64(baseContent.count),
          writeETag: "\"etag-1\"",
          contentSha256: baseSha
        ),
      ],
      updatedAt: h.nowBox.current
    )

    // Server already renamed the item to after.md (producing etag-2 with unchanged content_sha256),
    // so retrying PATCH with old etag-1 returns 412.
    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_retry" {
        return FileProviderHttpResponse(statusCode: 412)
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_retry" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("""
          {"id":"itm_retry","parent_id":"fld_1","name":"after.md","kind":"file","size_bytes":\(baseContent.count),"write_etag":"\\"etag-2\\"","content_sha256":"\(baseSha)"}
          """.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let outcome = try h.service.modifyItem(
      itemIdentifier: "itm_retry",
      parentIdentifier: "fld_1",
      filename: "after.md",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(outcome.item.filename, "after.md")
    XCTAssertEqual(outcome.item.writeETag, "\"etag-2\"")
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)
  }

  func testDriveCreateCollisionWithoutMayAlreadyExistAutoHealsIdenticalBytes() throws {
    let h = try makeDriveHarness()
    let sameBytes = Data("lost response payload".utf8)
    let fileURL = try writeTempFile("lost-resp.md", contents: sameBytes)
    let sameSha = try FileProviderByteComparator.sha256Hex(ofFileAt: fileURL)

    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(statusCode: 409, body: Data(#"{"code":"already_exists","existing_name":"lost-resp.md"}"#.utf8))
    }
    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("""
          {"items":[{"id":"itm_committed","parent_id":"fld_1","name":"lost-resp.md","kind":"file","size_bytes":\(sameBytes.count),"write_etag":"\\"etag-committed\\"","content_sha256":"\(sameSha)"}],"next_cursor":null,"has_more":false}
          """.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    // Even with mayAlreadyExist == false (default), identical content auto-heals cleanly!
    let outcome = try h.service.createItem(
      parentIdentifier: "fld_1",
      filename: "lost-resp.md",
      isFolder: false,
      contentsURL: fileURL,
      mayAlreadyExist: false,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(outcome.item.itemIdentifier, "itm_committed")
    XCTAssertEqual(outcome.item.writeETag, "\"etag-committed\"")
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)
  }

  func testDriveTrashFailsClosedOnBadImpactAndPreservesConfirmationOnTransientShareListFailure() throws {
    let h = try makeDriveHarness()
    h.stateStore.saveWriteETag("\"etag-s1\"", for: "itm_s", name: "deck.pdf", parentId: "fld_1")

    // 1. Undecodable 200 impact response -> throws .serverUnreachable (NEVER proceeds to Trash).
    let trashCalled = SynchronizedBox(false)
    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{not-json".utf8))
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        trashCalled.withValue { $0 = true }
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_s", baseWriteETag: "\"etag-s1\"")) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable on undecodable trash impact, got \(error)")
        return
      }
    }
    XCTAssertFalse(trashCalled.current)

    // 1b. Missing active_share_count in 200 impact response -> fails closed (NEVER defaults to 0).
    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"affected_item_count":1}"#.utf8))
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        trashCalled.withValue { $0 = true }
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_s", baseWriteETag: "\"etag-s1\"")) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable on missing active_share_count, got \(error)")
        return
      }
    }
    XCTAssertFalse(trashCalled.current)

    // 1c. Non-version-conflict 412 (e.g. tus_version_unsupported) maps to .cannotSynchronize, not .versionConflict.
    h.http.onSend = { _ in
      FileProviderHttpResponse(
        statusCode: 412,
        body: Data(#"{"status":412,"code":"tus_version_unsupported","detail":"Unsupported tus version"}"#.utf8)
      )
    }
    XCTAssertThrowsError(try h.service.fetchItem(identifier: "itm_s")) { error in
      guard case FileProviderError.cannotSynchronize = error else {
        XCTFail("Expected .cannotSynchronize on non-version 412, got \(error)")
        return
      }
    }

    // 1d. S3 job poll returning 410 Gone fails cleanly as .jobFailed in .drive mode.
    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"active_share_count":0,"affected_item_count":1}"#.utf8))
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        return FileProviderHttpResponse(statusCode: 202, body: Data(#"{"job_id":"job_gone_410"}"#.utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_gone_410" {
        return FileProviderHttpResponse(statusCode: 410, body: Data(#"{"code":"gone"}"#.utf8))
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_s", baseWriteETag: "\"etag-s1\"")) { error in
      guard case FileProviderError.jobFailed = error else {
        XCTFail("Expected .jobFailed on 410 job poll in .drive mode, got \(error)")
        return
      }
    }

    // 2. 405 on impact -> fails closed with .cannotSynchronize.
    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 405)
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        trashCalled.withValue { $0 = true }
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_s", baseWriteETag: "\"etag-s1\"")) { error in
      guard case FileProviderError.cannotSynchronize = error else {
        XCTFail("Expected .cannotSynchronize on 405 impact, got \(error)")
        return
      }
    }
    XCTAssertFalse(trashCalled.current)

    // 3. Transient failure on GET /api/v1/shares after user already confirmed -> throws .serverUnreachable
    //    WITHOUT invalidating or deleting the user's saved confirmation intent!
    try h.trashHoldStore.upsertHold(
      FileProviderTrashHoldRecord(
        holdId: "hold_saved",
        itemId: "itm_s",
        itemKind: .file,
        itemName: "deck.pdf",
        expectedWriteEtag: "\"etag-s1\"",
        activeShareLinks: [FileProviderTrashHoldShareLink(shareId: "shr_1", itemId: "itm_s")],
        affectedShareCount: 1,
        createdAt: "2026-12-24T12:00:00Z",
        updatedAt: "2026-12-24T12:00:00Z"
      ),
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      now: "2026-12-24T12:00:00Z"
    )
    try h.trashHoldStore.setConfirmationIntent(
      FileProviderTrashHoldConfirmation(
        intentId: "intent_saved",
        holdId: "hold_saved",
        itemId: "itm_s",
        action: .confirmTrashAndRevokeShares,
        expectedWriteEtag: "\"etag-s1\"",
        confirmedShareIds: ["shr_1"],
        requestedAt: "2026-12-24T12:01:00Z",
        requestedBy: "app"
      ),
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      now: "2026-12-24T12:01:00Z"
    )

    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"active_share_count":1,"affected_item_count":1}"#.utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/shares" {
        throw URLError(.networkConnectionLost)
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_s" {
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"id":"itm_s","name":"deck.pdf","kind":"file","write_etag":"\"etag-s1\""}"#.utf8))
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_s", baseWriteETag: "\"etag-s1\"")) { error in
      guard case FileProviderError.serverUnreachable = error else {
        XCTFail("Expected .serverUnreachable on transient /shares failure, got \(error)")
        return
      }
    }

    // Saved hold AND confirmation intent must still be completely intact!
    XCTAssertEqual(
      h.trashHoldStore.activeHold(forItemId: "itm_s", instanceUrl: "https://outpost.example.com", userId: "usr_alice")?.holdId,
      "hold_saved"
    )
    XCTAssertEqual(
      h.trashHoldStore.pendingConfirmation(
        forItemId: "itm_s",
        holdId: "hold_saved",
        expectedWriteEtag: "\"etag-s1\"",
        activeShareIds: ["shr_1"],
        instanceUrl: "https://outpost.example.com",
        userId: "usr_alice"
      )?.intentId,
      "intent_saved"
    )
  }

  func testTrashHoldStoreAccountNormalizationMatchesFrozenOutpostDriveAccountKey() throws {
    let storeDir = tempDir.appendingPathComponent("norm-store", isDirectory: true)
    let store = FileProviderTrashHoldStore(rootDirectoryURL: storeDir)
    let hold = FileProviderTrashHoldRecord(
      holdId: "hold_port",
      itemId: "itm_port",
      itemKind: .file,
      itemName: "a.txt",
      expectedWriteEtag: "\"e1\"",
      activeShareLinks: [],
      affectedShareCount: 1,
      createdAt: "2026-12-24T12:00:00Z",
      updatedAt: "2026-12-24T12:00:00Z"
    )
    try store.upsertHold(hold, instanceUrl: "HTTPS://Example.COM:443/sub/", userId: "u1", now: "2026-12-24T12:00:00Z")
    // Exact match with OutpostDriveAccountKey.normalizeInstanceUrl: preserves :443 and /sub, lowercases scheme/host, strips trailing slash.
    XCTAssertEqual(
      store.activeHold(forItemId: "itm_port", instanceUrl: "https://example.com:443/sub", userId: "u1")?.holdId,
      "hold_port"
    )
  }

  func testDriveTusUploadOutcomesRouteNameCollisionBusyAndVersionConflictExplicitly() throws {
    let h = try makeDriveHarness(simpleUploadThresholdBytes: 4)
    let localBytes = Data("large-drive-local-bytes".utf8)
    let localFile = try writeTempFile("tus-create.bin", contents: localBytes)
    let localSha = try FileProviderByteComparator.sha256Hex(ofFileAt: localFile)

    // 1. .nameCollision on createItem reaches resolveDriveCreateCollision and auto-heals identical bytes.
    h.tus.handler = { _ in .nameCollision }
    h.http.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"items":[{"id":"itm_same_big","name":"tus-create.bin","kind":"file","size_bytes":23,"write_etag":"\"etag-same-1\"","content_sha256":"\#(localSha)"}],"has_more":false}"#.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    let healed = try h.service.createItem(
      parentIdentifier: FileProviderConstants.rootIdentifier,
      filename: "tus-create.bin",
      isFolder: false,
      contentsURL: localFile,
      mayAlreadyExist: false,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(healed.item.itemIdentifier, "itm_same_big")
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)

    // 2. .nameCollision on diverged bytes with mayAlreadyExist == false throws .filenameCollision with remote metadata.
    let remoteDifferentURL = try writeTempFile("remote-diff.bin", contents: Data("remote-divergent-bytes".utf8))
    h.http.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"items":[{"id":"itm_diff_big","name":"tus-create.bin","kind":"file","size_bytes":22,"write_etag":"\"etag-diff-1\"","content_sha256":"\#(String(repeating: "f", count: 64))"}],"has_more":false}"#.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    h.http.onDownload = { _, destURL in
      try FileManager.default.copyItem(at: remoteDifferentURL, to: destURL)
      return FileProviderDownloadResponse(statusCode: 200, headers: ["X-Outpost-Write-ETag": "\"etag-diff-1\""], fileURL: destURL)
    }
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "tus-create.bin",
        isFolder: false,
        contentsURL: localFile,
        mayAlreadyExist: false,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.filenameCollision(_, let existingItem) = error else {
        XCTFail("Expected .filenameCollision, got \(error)")
        return
      }
      XCTAssertEqual(existingItem?.itemIdentifier, "itm_diff_big")
    }

    // 3. .nameCollision on diverged bytes with mayAlreadyExist == true stages a .nameCollision conflict.
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "tus-create.bin",
        isFolder: false,
        contentsURL: localFile,
        mayAlreadyExist: true,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(_, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize with conflictId, got \(error)")
        return
      }
      XCTAssertNotNil(conflictId)
    }
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().first?.conflictKind, .nameCollision)

    // 4. .storageJobConflict on createItem throws retryable .serverUnreachable (never filenameCollision).
    h.tus.handler = { _ in .storageJobConflict("Storage job running") }
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "tus-busy.bin",
        isFolder: false,
        contentsURL: localFile,
        mayAlreadyExist: false,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .serverUnreachable("Storage job running"))
    }

    // 5. modifyItem > threshold: .storageJobConflict -> .serverUnreachable, .versionConflict -> resolve412Conflict,
    //    noSuchItem -> .editVsRemoteDelete.
    h.stateStore.saveWriteETag("\"etag-m1\"", for: "itm_mod_big", name: "mod-big.bin", parentId: nil)
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_mod_big",
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "mod-big.bin",
        parentChanged: false,
        filenameChanged: false,
        contentsChanged: true,
        baseWriteETag: "\"etag-m1\"",
        contentsURL: localFile,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .serverUnreachable("Storage job running"))
    }

    h.tus.handler = { _ in .versionConflict(currentETag: "\"etag-m2\"") }
    h.http.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items/itm_mod_big" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"id":"itm_mod_big","name":"mod-big.bin","kind":"file","size_bytes":22,"write_etag":"\"etag-m2\""}"#.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_mod_big",
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "mod-big.bin",
        parentChanged: false,
        filenameChanged: false,
        contentsChanged: true,
        baseWriteETag: "\"etag-m1\"",
        contentsURL: localFile,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(_, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize with conflictId for 412 conflict, got \(error)")
        return
      }
      XCTAssertNotNil(conflictId)
    }

    h.tus.handler = { _ in throw FileProviderError.noSuchItem("") }
    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_mod_big",
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "mod-big.bin",
        parentChanged: false,
        filenameChanged: false,
        contentsChanged: true,
        baseWriteETag: "\"etag-m1\"",
        contentsURL: localFile,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      guard case FileProviderError.cannotSynchronize(_, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize with conflictId for edit-vs-remote-delete, got \(error)")
        return
      }
      XCTAssertNotNil(conflictId)
    }
    XCTAssertTrue(
      h.conflictStore.listConflictEnvelopes().contains { $0.itemId == "itm_mod_big" && $0.conflictKind == .editVsRemoteDelete }
    )
  }

  func testDriveOnlineTrashS3JobFailureInspectsLiveStateWithoutEnglishMatching() throws {
    let h = try makeDriveHarness(capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-d1\"", for: "itm_dt", name: "secret.txt", parentId: nil)

    // 1. Opaque non-English job failure + shifted live write_etag -> hands off trash_conflict and throws cannotSynchronize!
    h.http.onSend = { req in
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"active_share_count":0,"affected_item_count":1}"#.utf8))
      }
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash" {
        return FileProviderHttpResponse(statusCode: 202, body: Data(#"{"job_id":"job_dt_1"}"#.utf8))
      }
      if req.method == "GET" && req.url.path == "/api/v1/jobs/job_dt_1" {
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"id":"job_dt_1","status":"failed","last_error":"erreur_stockage_77"}"#.utf8))
      }
      if req.method == "GET" && req.url.path == "/api/v1/drive/items/itm_dt" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"id":"itm_dt","name":"secret.txt","kind":"file","size_bytes":20,"write_etag":"\"etag-d2\""}"#.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_dt", baseWriteETag: "\"etag-d1\"")) { error in
      guard case FileProviderError.cannotSynchronize(_, let conflictId) = error else {
        XCTFail("Expected .cannotSynchronize with trash conflict, got \(error)")
        return
      }
      XCTAssertNotNil(conflictId)
    }
    XCTAssertTrue(
      h.conflictStore.listConflictEnvelopes().contains { $0.itemId == "itm_dt" && $0.conflictKind == .trashConflict }
    )

    // 2. Opaque non-English job failure + unchanged write_etag + live active share link -> activeShareLinkHold!
    final class ImpactCounter: @unchecked Sendable {
      private let lock = NSLock()
      private var value = 0
      func next() -> Int {
        lock.lock()
        defer { lock.unlock() }
        value += 1
        return value
      }
    }
    let impactCounter = ImpactCounter()
    h.stateStore.saveWriteETag("\"etag-s1\"", for: "itm_ds", name: "shared.txt", parentId: nil)
    h.http.onSend = { req in
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash/impact" {
        let n = impactCounter.next()
        // First preflight sees 0 shares; second live inspection after job failure sees 1 active share link.
        let count = n == 1 ? 0 : 1
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":\(count),\"affected_item_count\":1}".utf8))
      }
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash" {
        return FileProviderHttpResponse(statusCode: 202, body: Data(#"{"job_id":"job_ds_1"}"#.utf8))
      }
      if req.method == "GET" && req.url.path == "/api/v1/jobs/job_ds_1" {
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"id":"job_ds_1","status":"failed","last_error":"fehler_code_88"}"#.utf8))
      }
      if req.method == "GET" && req.url.path == "/api/v1/drive/items/itm_ds" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"id":"itm_ds","name":"shared.txt","kind":"file","size_bytes":20,"write_etag":"\"etag-s1\""}"#.utf8)
        )
      }
      if req.method == "GET" && req.url.path == "/api/v1/shares" {
        return FileProviderHttpResponse(statusCode: 200, body: Data(#"{"items":[]}"#.utf8))
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_ds", baseWriteETag: "\"etag-s1\"")) { error in
      guard case FileProviderError.activeShareLinkHold(let activeShareCount, _, _) = error else {
        XCTFail("Expected .activeShareLinkHold via live impact check, got \(error)")
        return
      }
      XCTAssertEqual(activeShareCount, 1)
    }
  }
}
