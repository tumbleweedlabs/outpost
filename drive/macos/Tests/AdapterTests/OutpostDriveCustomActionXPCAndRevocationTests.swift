import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest
@testable import OutpostDriveFileProviderAdapter

// MARK: - Deterministic Test Doubles (Zero Sleep)

private final class LockedValue<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: T

  init(_ value: T) { self.value = value }
  func get() -> T { lock.withLock { value } }
  func set(_ next: T) { lock.withLock { value = next } }
  func mutate(_ body: (inout T) -> Void) { lock.withLock { body(&value) } }
}

private final class ActionXPCHTTPClient: FileProviderHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var requests: [FileProviderHttpRequest] = []
  var onSend: (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)?

  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    let handler = lock.withLock { () -> (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)? in
      requests.append(request)
      return onSend
    }
    guard let handler else { return FileProviderHttpResponse(statusCode: 404) }
    return try handler(request)
  }

  func downloadToFile(_ request: FileProviderHttpRequest, destinationURL: URL) throws -> FileProviderDownloadResponse {
    FileProviderDownloadResponse(statusCode: 404)
  }

  func uploadFile(_ request: FileProviderHttpRequest, fileURL: URL) throws -> FileProviderHttpResponse {
    FileProviderHttpResponse(statusCode: 404)
  }

  func snapshotRequests() -> [FileProviderHttpRequest] { lock.withLock { requests } }
}

private final class MockAuthRefreshHTTPClient: AuthHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var calls: Int = 0
  var handler: (@Sendable (URL, [String: String], [(String, String)]) throws -> AuthHttpResponse)?

  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    let cb = lock.withLock { () -> (@Sendable (URL, [String: String], [(String, String)]) throws -> AuthHttpResponse)? in
      calls += 1
      return handler
    }
    guard let cb else { return AuthHttpResponse(statusCode: 500, body: Data()) }
    return try cb(url, headers, formFields)
  }

  func callCount() -> Int { lock.withLock { calls } }
}

private final class MockDomainManagerClient: FileProviderDomainManagerClient, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var disconnectedReasons: [String] = []
  private(set) var reconnectedCount = 0
  private(set) var removedCalls: [(mode: DriveDomainRemovalMode, supportsSyncingTrash: Bool)] = []
  var preservedDirtyURLToReturn: URL?
  var removeErrorToThrow: Error?
  var registeredDomainId: String?

  func domains() async throws -> [DriveDomainSummary] {
    guard let id = lock.withLock({ registeredDomainId }) else { return [] }
    return [
      DriveDomainSummary(
        identifier: id,
        displayName: "Outpost Drive",
        supportsSyncingTrash: false,
        userEnabled: true,
        isDisconnected: false,
        isHidden: false
      ),
    ]
  }
  func addDomain(_ domain: NSFileProviderDomain) async throws {}

  func disconnect(
    domain: NSFileProviderDomain,
    reason: String,
    options: NSFileProviderManager.DisconnectionOptions
  ) async throws {
    XCTAssertFalse(domain.supportsSyncingTrash, "supportsSyncingTrash must stay false on disconnect")
    lock.withLock { disconnectedReasons.append(reason) }
  }

  func reconnect(domain: NSFileProviderDomain) async throws {
    XCTAssertFalse(domain.supportsSyncingTrash, "supportsSyncingTrash must stay false on reconnect")
    lock.withLock { reconnectedCount += 1 }
  }

  func remove(domain: NSFileProviderDomain, mode: DriveDomainRemovalMode) async throws -> URL? {
    let (preserved, err) = lock.withLock { () -> (URL?, Error?) in
      removedCalls.append((mode: mode, supportsSyncingTrash: domain.supportsSyncingTrash))
      return (mode == .preserveDirtyUserData ? preservedDirtyURLToReturn : nil, removeErrorToThrow)
    }
    if let err {
      throw err
    }
    return preserved
  }

  func waitForStabilization(domain: NSFileProviderDomain) async throws {}
  func userVisibleURL(for itemIdentifier: NSFileProviderItemIdentifier, domain: NSFileProviderDomain) async throws -> URL {
    FileManager.default.temporaryDirectory
  }
  func signalEnumerator(for containerItemIdentifier: NSFileProviderItemIdentifier, domain: NSFileProviderDomain) async throws {}
  func signalErrorResolved(_ error: Error, domain: NSFileProviderDomain) async throws {}
  func pendingItemsHintCount(domain: NSFileProviderDomain) async throws -> Int { 0 }

  func snapshotRemovedCalls() -> [(mode: DriveDomainRemovalMode, supportsSyncingTrash: Bool)] {
    lock.withLock { removedCalls }
  }
  func snapshotReconnectedCount() -> Int { lock.withLock { reconnectedCount } }
}

private final class StubActionTusUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    .completed(itemId: "tus-1", etag: "\"w1\"")
  }
  func uploadViaTus(_ request: FileProviderTusUploadRequest, progress: Progress?) throws -> FileProviderTusUploadOutcome {
    .completed(itemId: "tus-1", etag: "\"w1\"")
  }
}

private final class ControlledCompanionWaker: OutpostDriveCompanionWaking, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var wakeURLs: [URL] = []
  var nextResult: Result<Void, Error> = .success(())
  var onWake: (@Sendable (URL) -> Void)?

  func wakeCompanionApp(url: URL) async -> Result<Void, Error> {
    let (res, cb) = lock.withLock { () -> (Result<Void, Error>, (@Sendable (URL) -> Void)?) in
      wakeURLs.append(url)
      return (nextResult, onWake)
    }
    cb?(url)
    return res
  }

  func snapshotURLs() -> [URL] { lock.withLock { wakeURLs } }
}

// MARK: - Copy Share Link Custom Action, Restricted XPC & Closed-App Revocation Tests

final class OutpostDriveCustomActionXPCAndRevocationTests: XCTestCase {
  private var tempDir: URL!
  private var tempDownloadDir: URL!
  private var userDefaultsSuiteName: String!
  private var userDefaults: UserDefaults!

  override func setUpWithError() throws {
    try super.setUpWithError()
    let id = UUID().uuidString.lowercased()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-xpc-rev-\(id)", isDirectory: true)
    tempDownloadDir = tempDir.appendingPathComponent("fp-temp", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDownloadDir, withIntermediateDirectories: true)
    userDefaultsSuiteName = "com.tumbleweedlabs.outpost.xpc-rev.\(id)"
    userDefaults = UserDefaults(suiteName: userDefaultsSuiteName)
  }

  override func tearDownWithError() throws {
    if let userDefaultsSuiteName {
      userDefaults?.removePersistentDomain(forName: userDefaultsSuiteName)
    }
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  private struct Harness {
    let layout: OutpostDriveAppGroupLayout
    let config: OutpostDriveMacConfig
    let domain: NSFileProviderDomain
    let account: OutpostDriveAccountKey
    let credStorage: AdapterTestCredentialStorage
    let authRefreshClient: MockAuthRefreshHTTPClient
    let authStore: OutpostAuthStoreCore
    let httpClient: ActionXPCHTTPClient
    let domainClient: MockDomainManagerClient
    let controlStateStore: ControlStateStore
    let marksStore: AvailableOfflineMarksStore
    let conflictStore: FileProviderConflictHandoffStore
    let handoffStore: ShareLinkHandoffStore
    let revocationCoordinator: DriveRevocationCoordinator
    let waker: ControlledCompanionWaker
    let workingSetSignals: LockedValue<Int>
    let enqueuedHandoffs: LockedValue<[ShareLinkClipboardHandoffRecord]>
    let revokedActions: LockedValue<[DriveRevocationAction]>
    let adapter: OutpostDriveReplicatedExtensionAdapter
  }

  private func makeHarness(
    accessTokenExpiresIn: TimeInterval = 3600,
    preExistingMarker: PendingRevocationMarker? = nil,
    subdirectory: String? = nil
  ) throws -> Harness {
    let containerRoot = subdirectory.map { tempDir.appendingPathComponent($0, isDirectory: true) } ?? tempDir!
    try FileManager.default.createDirectory(at: containerRoot, withIntermediateDirectories: true)
    let layout = OutpostDriveAppGroupLayout(containerURL: containerRoot)
    let config = OutpostDriveMacConfig(teamID: "TEAM123456", appBundleID: "com.tumbleweedlabs.outpost.drive")
    let domain = OutpostDriveDomainFactory.makeDomain(config: config)
    let authDir = layout.authStoreDirectoryURL
    let credStorage = AdapterTestCredentialStorage()
    let authRefreshClient = MockAuthRefreshHTTPClient()
    let authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: credStorage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: layout.containerURL.appendingPathComponent(FileSharedMetadataStorage.directoryName, isDirectory: true)
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: authDir),
      httpClient: authRefreshClient,
      appGroupDirectoryURL: authDir
    )

    let instanceUrl = "https://drive.example.com"
    let userId = "usr-xpc"
    let account = OutpostDriveAccountKey(instanceUrl: instanceUrl, userId: userId)
    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: instanceUrl,
        clientId: "outpost-drive",
        familyId: "fam-xpc-1",
        refreshToken: "ref-xpc-1",
        accessToken: "acc-xpc-1",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(accessTokenExpiresIn))
      ),
      userId: userId
    )
    try authStore.setSharedCapabilities(
      SharedCapabilitiesMetadata(
        instanceUrl: instanceUrl,
        capabilities: [
          "drive_oauth",
          "drive_write_etag",
          "drive_mutation_preconditions",
          "drive_content_sha256",
        ],
        serverVersion: "1.6.0",
        updatedAt: OutpostAuthStoreCore.formatISO8601(Date())
      )
    )
    if let preExistingMarker {
      try authStore.setPendingRevocationMarker(preExistingMarker)
    }

    let httpClient = ActionXPCHTTPClient()
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    let trashCoordinator = FileProviderTrashHoldStore(rootDirectoryURL: layout.rootDirectoryURL)
    let controlStateStore = ControlStateStore(layout: layout)
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    let handoffStore = ShareLinkHandoffStore(layout: layout)

    let domainClient = MockDomainManagerClient()
    domainClient.registeredDomainId = config.domainIdentifier
    let domainController = DriveDomainLifecycleController(config: config, client: domainClient)
    let revocationCoordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      controlStateStore: controlStateStore,
      availableOfflineMarksStore: marksStore,
      shareLinkHandoffStore: handoffStore,
      conflictHandoffStore: conflictStore,
      fileProviderStateStore: stateStore
    )

    let workingSetSignals = LockedValue(0)
    let enqueuedHandoffs = LockedValue<[ShareLinkClipboardHandoffRecord]>([])
    let revokedActions = LockedValue<[DriveRevocationAction]>([])
    let waker = ControlledCompanionWaker()

    let service = FileProviderService(
      authStore: authStore,
      httpClient: httpClient,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      trashHoldCoordinator: trashCoordinator,
      backgroundUploader: StubActionTusUploader(),
      profile: .drive,
      sleep: { _ in }
    )

    let dlDir = self.tempDownloadDir!
    let adapter = try OutpostDriveReplicatedExtensionAdapter(
      domain: domain,
      config: config,
      layout: layout,
      service: service,
      availableOfflineMarksStore: marksStore,
      controlStateStore: controlStateStore,
      shareLinkHandoffStore: handoffStore,
      revocationCoordinator: revocationCoordinator,
      companionWaker: waker,
      userDefaults: userDefaults,
      temporaryDirectoryProvider: { dlDir },
      workingSetSignaler: { workingSetSignals.mutate { $0 += 1 } },
      onShareLinkHandoffEnqueued: { rec in enqueuedHandoffs.mutate { $0.append(rec) } },
      hooks: OutpostDriveAdapterHooks(
        onAuthRevoked: { action in revokedActions.mutate { $0.append(action) } }
      )
    )

    return Harness(
      layout: layout,
      config: config,
      domain: domain,
      account: account,
      credStorage: credStorage,
      authRefreshClient: authRefreshClient,
      authStore: authStore,
      httpClient: httpClient,
      domainClient: domainClient,
      controlStateStore: controlStateStore,
      marksStore: marksStore,
      conflictStore: conflictStore,
      handoffStore: handoffStore,
      revocationCoordinator: revocationCoordinator,
      waker: waker,
      workingSetSignals: workingSetSignals,
      enqueuedHandoffs: enqueuedHandoffs,
      revokedActions: revokedActions,
      adapter: adapter
    )
  }

  private static func jsonData(_ object: Any) -> Data {
    (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
  }

  private func connectXPC(
    to adapter: OutpostDriveReplicatedExtensionAdapter
  ) throws -> (connection: NSXPCConnection, proxy: OutpostDriveExtensionXPCProtocol) {
    let endpoint = try adapter.xpcServiceSource.makeListenerEndpoint()
    let connection = NSXPCConnection(listenerEndpoint: endpoint)
    connection.remoteObjectInterface = OutpostDriveXPCInterface.makeExtensionInterface()
    connection.resume()
    guard let proxy = connection.remoteObjectProxy as? OutpostDriveExtensionXPCProtocol else {
      connection.invalidate()
      throw NSError(domain: "XPC", code: 1)
    }
    return (connection, proxy)
  }

  // MARK: - AC 5: Copy Share Link Custom Action (Create, Reuse, Ordering & Fallback)

  func testCopyShareLinkCreatesLinkWritesHandoffBeforeWakeNotifiesXPCAndUpdatesDecoration() throws {
    let h = try makeHarness()
    let postShareCalls = LockedValue(0)
    let handoffExistedBeforeWake = LockedValue(false)

    h.httpClient.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/shares" {
        return FileProviderHttpResponse(statusCode: 200, body: Self.jsonData(["items": [], "has_more": false]))
      }
      if req.method == "POST" && req.url.path == "/api/v1/shares" {
        postShareCalls.mutate { $0 += 1 }
        return FileProviderHttpResponse(
          statusCode: 201,
          body: Self.jsonData([
            "id": "sh-new-42",
            "item_id": "file-spec",
            "item_name": "Architecture.md",
            "status": "active",
            "url": "/s/secret-share-token-42",
            "can_copy": true,
            "created_at": "2026-12-24T12:00:00Z",
            "updated_at": "2026-12-24T12:00:00Z",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    // Assert ordering: the canonical App Group record MUST already be persisted BEFORE wake runs!
    let expectedScheme = h.config.urlScheme
    let storeForWakeCheck = h.handoffStore
    h.waker.onWake = { url in
      if case .copyShareLink(let handoffId) = OutpostDriveCustomURL.parse(url, expectedScheme: expectedScheme) {
        let pending = storeForWakeCheck.pendingRecords()
        handoffExistedBeforeWake.set(pending.contains { $0.handoffId == handoffId })
      }
    }

    let actionId = NSFileProviderExtensionActionIdentifier(h.config.copyShareLinkActionIdentifier)
    let exp = expectation(description: "copy share link completes")
    let actionErr = LockedValue<Error?>(nil)
    _ = h.adapter.performAction(
      identifier: actionId,
      onItemsWithIdentifiers: [NSFileProviderItemIdentifier("file-spec")]
    ) { err in
      actionErr.set(err)
      exp.fulfill()
    }
    wait(for: [exp], timeout: 5.0)

    XCTAssertNil(actionErr.get())
    XCTAssertEqual(postShareCalls.get(), 1)
    XCTAssertTrue(handoffExistedBeforeWake.get(), "Canonical App Group handoff MUST be written BEFORE waking companion app")
    XCTAssertEqual(h.enqueuedHandoffs.get().count, 1)
    XCTAssertEqual(h.enqueuedHandoffs.get().first?.shareUrl, "https://drive.example.com/s/secret-share-token-42")
    XCTAssertGreaterThanOrEqual(h.workingSetSignals.get(), 1)

    // Active Share Link decoration is immediately active for Finder Sharing category!
    let decSnap = h.adapter.snapshotDecorations()
    XCTAssertEqual(
      h.adapter.decorationResolver.decorations(forItemIdentifier: "file-spec", snapshot: decSnap),
      [NSFileProviderItemDecorationIdentifier(h.config.shareLinkDecorationIdentifier)]
    )

    // Verify wake URL matches canonical scheme + handoff_id.
    let wakeURL = try XCTUnwrap(h.waker.snapshotURLs().first)
    XCTAssertEqual(
      OutpostDriveCustomURL.parse(wakeURL, expectedScheme: h.config.urlScheme),
      .copyShareLink(handoffId: try XCTUnwrap(h.enqueuedHandoffs.get().first?.handoffId))
    )
  }

  func testCopyShareLinkReusesExistingActiveLinkAndProvidesSafeFallbackWhenWakeFails() throws {
    let h = try makeHarness()
    let postShareCalls = LockedValue(0)

    h.httpClient.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/shares" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "items": [
              [
                "id": "sh-existing-7",
                "item_id": "file-existing",
                "item_name": "Proposal.pdf",
                "status": "active",
                "url": "https://drive.example.com/s/existing-bearer-token",
                "can_copy": true,
                "password_protected": false,
                "created_at": "2026-12-24T10:00:00Z",
                "updated_at": "2026-12-24T10:00:00Z",
              ],
            ],
            "has_more": false,
          ])
        )
      }
      if req.method == "POST" && req.url.path == "/api/v1/shares" {
        postShareCalls.mutate { $0 += 1 }
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    h.waker.nextResult = .failure(
      NSError(domain: NSCocoaErrorDomain, code: NSFileNoSuchFileError, userInfo: [NSLocalizedDescriptionKey: "App unavailable"])
    )

    let exp = expectation(description: "copy share link returns clear fallback error when wake fails")
    let actionErr = LockedValue<Error?>(nil)
    _ = h.adapter.performAction(
      identifier: NSFileProviderExtensionActionIdentifier(h.config.copyShareLinkActionIdentifier),
      onItemsWithIdentifiers: [NSFileProviderItemIdentifier("file-existing")]
    ) { err in
      actionErr.set(err)
      exp.fulfill()
    }
    wait(for: [exp], timeout: 5.0)

    XCTAssertEqual(postShareCalls.get(), 0, "Should reuse existing active copyable Share Link without creating duplicates")
    let nsErr = try XCTUnwrap(actionErr.get() as NSError?)
    XCTAssertTrue(nsErr.localizedDescription.contains("Proposal.pdf"))
    XCTAssertTrue(nsErr.localizedDescription.contains("Open Outpost Drive"))
    XCTAssertFalse(
      nsErr.localizedDescription.contains("existing-bearer-token"),
      "Fallback error message must not leak bearer Share Link token into system logs"
    )
    // Canonical pending handoff stays persisted in App Group so opening Outpost Drive delivers it automatically!
    let pending = h.handoffStore.pendingRecords()
    XCTAssertEqual(pending.count, 1)
    XCTAssertEqual(pending.first?.shareId, "sh-existing-7")
    XCTAssertEqual(pending.first?.shareUrl, "https://drive.example.com/s/existing-bearer-token")
  }

  // MARK: - AC 5 (Restricted XPC): Ping, Handoff Drain, Diagnostics, Control Reload & Bare-CLI Token Bridge

  func testRestrictedXPCServesPingDrainDiagnosticsControlReloadAndBareCLICredentialFallback() throws {
    let h = try makeHarness()
    XCTAssertTrue(h.adapter.xpcServiceSource.isRestricted)

    try h.handoffStore.enqueue(
      ShareLinkClipboardHandoffRecord(
        handoffId: "ho-xpc-1",
        itemId: "file-1",
        itemName: "Deck.key",
        shareId: "sh-1",
        shareUrl: "https://drive.example.com/s/tok-xpc-1",
        createdAt: OutpostISO8601.format(Date()),
        expiresAt: OutpostISO8601.format(Date().addingTimeInterval(600))
      )
    )

    let (connection, proxy) = try connectXPC(to: h.adapter)
    defer { connection.invalidate() }

    // 1. ping
    let pingExp = expectation(description: "xpc ping")
    let pingJSON = LockedValue("")
    proxy.ping { json in
      pingJSON.set(json)
      pingExp.fulfill()
    }
    wait(for: [pingExp], timeout: 5.0)
    let ping = try OutpostDriveXPCCodec.decode(XPCExtensionPingResponse.self, from: pingJSON.get())
    XCTAssertTrue(ping.ok)
    XCTAssertEqual(ping.extensionBundleId, h.config.extensionBundleID)
    XCTAssertEqual(ping.domainIdentifier, h.config.domainIdentifier)
    XCTAssertFalse(ping.supportsSyncingTrash)
    XCTAssertTrue(ping.appGroupReadable)
    XCTAssertEqual(ping.pendingShareLinkHandoffs, 1)

    // 2. drainPendingShareLinkHandoffs
    let drainExp = expectation(description: "xpc drain handoffs")
    let drainJSON = LockedValue("")
    proxy.drainPendingShareLinkHandoffs { json in
      drainJSON.set(json)
      drainExp.fulfill()
    }
    wait(for: [drainExp], timeout: 5.0)
    let batch = try OutpostDriveXPCCodec.decode(XPCShareLinkHandoffBatch.self, from: drainJSON.get())
    XCTAssertEqual(batch.records.count, 1)
    XCTAssertEqual(batch.records.first?.handoffId, "ho-xpc-1")

    // 3. notifyControlStateChanged
    let signalsBefore = h.workingSetSignals.get()
    let notifyExp = expectation(description: "xpc notify control state changed")
    let notifyJSON = LockedValue("")
    proxy.notifyControlStateChanged { json in
      notifyJSON.set(json)
      notifyExp.fulfill()
    }
    wait(for: [notifyExp], timeout: 5.0)
    let ack = try OutpostDriveXPCCodec.decode(XPCSimpleAck.self, from: notifyJSON.get())
    XCTAssertTrue(ack.ok)
    XCTAssertEqual(h.workingSetSignals.get(), signalsBefore + 1)

    // 4. fetchDiagnostics (healthy, then unhealthy Keychain)
    let diagExp = expectation(description: "xpc fetch diagnostics")
    let diagJSON = LockedValue("")
    proxy.fetchDiagnostics { json in
      diagJSON.set(json)
      diagExp.fulfill()
    }
    wait(for: [diagExp], timeout: 5.0)
    let diag = try OutpostDriveXPCCodec.decode(XPCExtensionDiagnosticsResponse.self, from: diagJSON.get())
    XCTAssertTrue(diag.ok)
    XCTAssertTrue(diag.appGroupOk)
    XCTAssertTrue(diag.keychainOk)
    XCTAssertFalse(diag.supportsSyncingTrash)

    // 5. requestCredentialTokenForCLI (bare-CLI Keychain fallback)
    let credExp = expectation(description: "xpc cli token fallback")
    let credJSON = LockedValue("")
    proxy.requestCredentialTokenForCLI { json in
      credJSON.set(json)
      credExp.fulfill()
    }
    wait(for: [credExp], timeout: 5.0)
    let cred = try OutpostDriveXPCCodec.decode(XPCCredentialFallbackResponse.self, from: credJSON.get())
    XCTAssertTrue(cred.ok)
    XCTAssertEqual(cred.instanceUrl, "https://drive.example.com")
    XCTAssertEqual(cred.accessToken, "acc-xpc-1")
    XCTAssertEqual(cred.userId, "usr-xpc")
    XCTAssertEqual(cred.familyId, "fam-xpc-1")

    // When locked, CLI token fallback refuses cleanly with `account_locked`.
    try h.controlStateStore.setLockState(
      DriveAccountLockState(isLocked: true, instanceUrl: h.account.instanceUrl, userId: h.account.userId, reason: "password_changed")
    )
    let lockedCredExp = expectation(description: "xpc cli token refuses while locked")
    let lockedCredJSON = LockedValue("")
    proxy.requestCredentialTokenForCLI { json in
      lockedCredJSON.set(json)
      lockedCredExp.fulfill()
    }
    wait(for: [lockedCredExp], timeout: 5.0)
    let lockedCred = try OutpostDriveXPCCodec.decode(XPCCredentialFallbackResponse.self, from: lockedCredJSON.get())
    XCTAssertFalse(lockedCred.ok)
    XCTAssertEqual(lockedCred.errorCode, "account_locked")
    XCTAssertNil(lockedCred.accessToken)
  }

  // MARK: - AC 6: Closed-Companion-App Revocation Self-Teardown (Wipe & Lock)

  func testClosedAppOfflineWipeImmediatelyEnforcesNotAuthenticatedRemovesAllAndWipesAppGroup() async throws {
    // Expired access token forces refresh on the first File Provider callback while companion app is closed.
    let h = try makeHarness(accessTokenExpiresIn: -120)
    try h.marksStore.setMark(
      AvailableOfflineMark(itemId: "item-1", itemKind: .file, itemName: "Secret.md", relativePath: "Secret.md", markedAt: "2026-12-24T12:00:00Z"),
      account: h.account
    )

    h.authRefreshClient.handler = { _, _, _ in
      AuthHttpResponse(
        statusCode: 400,
        body: Self.jsonData([
          "error": "invalid_grant",
          "error_description": "Device was remotely signed out",
          "revocation_action": "wipe",
        ])
      )
    }

    let firstErr: Error? = await withCheckedContinuation { cont in
      _ = h.adapter.item(for: NSFileProviderItemIdentifier("item-1"), request: NSFileProviderRequest()) { _, err in
        cont.resume(returning: err)
      }
    }
    let nsErr = try XCTUnwrap(firstErr as NSError?)
    XCTAssertEqual(nsErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsErr.code, NSFileProviderError.notAuthenticated.rawValue)

    // Await standalone teardown deterministically (zero sleep!).
    let outcome = await h.adapter.waitForActiveRevocationTeardown()
    if case .wiped = outcome {
      // Expected
    } else if outcome == nil {
      // Teardown may have already finished before waitForActiveRevocationTeardown was entered.
    } else {
      XCTFail("Expected .wiped outcome, got \(String(describing: outcome))")
    }

    let removed = h.domainClient.snapshotRemovedCalls()
    XCTAssertEqual(removed.count, 1)
    XCTAssertEqual(removed.first?.mode, .removeAll)
    XCTAssertEqual(removed.first?.supportsSyncingTrash, false)
    XCTAssertFalse(h.authStore.getSignInMarker().signedIn)
    XCTAssertTrue(h.marksStore.allMarks().isEmpty, "Terminal wipe must erase Available Offline marks")
    XCTAssertTrue(h.revokedActions.get().contains(.wipe))

    // Subsequent callback immediately returns notAuthenticated without making another refresh HTTP call.
    let refreshCountBefore = h.authRefreshClient.callCount()
    let secondErr: Error? = await withCheckedContinuation { cont in
      _ = h.adapter.item(for: NSFileProviderItemIdentifier("item-2"), request: NSFileProviderRequest()) { _, err in
        cont.resume(returning: err)
      }
    }
    XCTAssertEqual((secondErr as NSError?)?.code, NSFileProviderError.notAuthenticated.rawValue)
    XCTAssertEqual(h.authRefreshClient.callCount(), refreshCountBefore)
  }

  func testClosedAppOfflineLockEnforcesNotAuthenticatedPreservesDirtyDataMarksAndLocksControlState() async throws {
    let h = try makeHarness(accessTokenExpiresIn: -120)
    try h.marksStore.setMark(
      AvailableOfflineMark(itemId: "item-notes", itemKind: .folder, itemName: "Notes", relativePath: "Notes", markedAt: "2026-12-24T12:00:00Z"),
      account: h.account
    )

    // Simulate fileproviderd returning a preserved CloudStorage directory with an unsynced dirty edit.
    let preservedDir = tempDir.appendingPathComponent("CloudStorage-Preserved", isDirectory: true)
    try FileManager.default.createDirectory(at: preservedDir, withIntermediateDirectories: true)
    try Data("Unsynced draft on airplane\n".utf8).write(to: preservedDir.appendingPathComponent("draft.md"))
    h.domainClient.preservedDirtyURLToReturn = preservedDir

    h.authRefreshClient.handler = { _, _, _ in
      AuthHttpResponse(
        statusCode: 400,
        body: Self.jsonData([
          "error": "invalid_grant",
          "error_description": "Password was changed",
          "revocation_action": "lock",
        ])
      )
    }

    let firstErr: Error? = await withCheckedContinuation { cont in
      _ = h.adapter.item(for: NSFileProviderItemIdentifier("item-notes"), request: NSFileProviderRequest()) { _, err in
        cont.resume(returning: err)
      }
    }
    let nsErr = try XCTUnwrap(firstErr as NSError?)
    XCTAssertEqual(nsErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsErr.code, NSFileProviderError.notAuthenticated.rawValue)

    _ = await h.adapter.waitForActiveRevocationTeardown()

    let removed = h.domainClient.snapshotRemovedCalls()
    XCTAssertEqual(removed.count, 1)
    XCTAssertEqual(removed.first?.mode, .preserveDirtyUserData)
    XCTAssertEqual(removed.first?.supportsSyncingTrash, false)
    XCTAssertFalse(h.authStore.getSignInMarker().signedIn)
    XCTAssertTrue(h.controlStateStore.isLocked(), "Lock teardown must persist locked ControlStateStore")
    XCTAssertEqual(h.controlStateStore.load()?.lockState.userId, h.account.userId)
    XCTAssertNotNil(h.controlStateStore.load()?.lockState.preservedDirtyPath)
    XCTAssertEqual(h.marksStore.allMarks(forAccount: h.account).count, 1, "Lock teardown must preserve Available Offline marks")
  }

  func testPreExistingPendingRevocationMarkerTriggersStandaloneTeardownOnExtensionInit() async throws {
    let marker = PendingRevocationMarker(
      action: .wipe,
      instanceUrl: "https://drive.example.com",
      familyId: "fam-xpc-1",
      userId: "usr-xpc",
      errorCode: "invalid_grant",
      message: "user_deleted",
      recordedAt: "2026-12-24T12:00:00Z"
    )
    let h = try makeHarness(preExistingMarker: marker)

    // Preflight immediately rejects with notAuthenticated while standalone teardown completes.
    let err: Error? = await withCheckedContinuation { cont in
      _ = h.adapter.item(for: NSFileProviderItemIdentifier("any-item"), request: NSFileProviderRequest()) { _, e in
        cont.resume(returning: e)
      }
    }
    XCTAssertEqual((err as NSError?)?.code, NSFileProviderError.notAuthenticated.rawValue)

    _ = await h.adapter.waitForActiveRevocationTeardown()
    let removed = h.domainClient.snapshotRemovedCalls()
    XCTAssertEqual(removed.first?.mode, .removeAll)
    XCTAssertFalse(h.authStore.getSignInMarker().signedIn)
  }

  func testXPCTriggerRevocationCheckHandlesOnlineWipeAndTokenStillValidCleanly() async throws {
    // Case 1: Online revocation confirmed as wipe via XPC triggerRevocationCheck.
    let hWipe = try makeHarness()
    hWipe.authRefreshClient.handler = { _, _, _ in
      AuthHttpResponse(
        statusCode: 400,
        body: Self.jsonData(["error": "invalid_grant", "revocation_action": "wipe"])
      )
    }
    let (conn1, proxy1) = try connectXPC(to: hWipe.adapter)
    defer { conn1.invalidate() }

    let wipeAckJSON: String = await withCheckedContinuation { cont in
      proxy1.triggerRevocationCheck(reason: "device_revoked") { json in
        cont.resume(returning: json)
      }
    }
    let wipeAck = try OutpostDriveXPCCodec.decode(XPCSimpleAck.self, from: wipeAckJSON)
    XCTAssertTrue(wipeAck.ok)
    XCTAssertEqual(wipeAck.message, "wiped")
    XCTAssertEqual(hWipe.domainClient.snapshotRemovedCalls().first?.mode, .removeAll)

    // Case 2: Online revocation probe finds token still valid -> reconnects cleanly without locking!
    let hValid = try makeHarness()
    hValid.authRefreshClient.handler = { _, _, _ in
      AuthHttpResponse(
        statusCode: 200,
        body: Self.jsonData([
          "access_token": "acc-fresh-2",
          "refresh_token": "ref-fresh-2",
          "expires_in": 3600,
          "family_id": "fam-xpc-1",
        ])
      )
    }
    let (conn2, proxy2) = try connectXPC(to: hValid.adapter)
    defer { conn2.invalidate() }

    let validAckJSON: String = await withCheckedContinuation { cont in
      proxy2.triggerRevocationCheck(reason: "spurious_disconnect") { json in
        cont.resume(returning: json)
      }
    }
    let validAck = try OutpostDriveXPCCodec.decode(XPCSimpleAck.self, from: validAckJSON)
    XCTAssertTrue(validAck.ok)
    XCTAssertEqual(validAck.message, "token_still_valid")
    XCTAssertEqual(hValid.domainClient.snapshotReconnectedCount(), 1)
    XCTAssertTrue(hValid.domainClient.snapshotRemovedCalls().isEmpty)
    XCTAssertFalse(hValid.controlStateStore.isLocked())
  }

  // MARK: - Critic Regression Tests (Findings 4, 5, 6, 12)

  func testDeferredRevocationConfirmationRecoversCleanlyAndBlocksCLITokenWhilePending() async throws {
    let h = try makeHarness()
    let transientFailure = LockedValue(true)

    h.authRefreshClient.handler = { _, _, _ in
      if transientFailure.get() {
        return AuthHttpResponse(statusCode: 503, body: Data("temporarily unavailable".utf8))
      }
      return AuthHttpResponse(
        statusCode: 200,
        body: Self.jsonData([
          "access_token": "acc-recovered",
          "refresh_token": "ref-recovered",
          "expires_in": 3600,
          "family_id": "fam-xpc-1",
        ])
      )
    }
    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/item-ok" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["id": "item-ok", "name": "ok.md", "kind": "file", "size_bytes": 10, "write_etag": "\"w1\""])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    // 1. Online revocation check hits 503 -> deferredTransientError (unconfirmed marker persists on disk).
    let (conn, proxy) = try connectXPC(to: h.adapter)
    defer { conn.invalidate() }
    let deferredJSON: String = await withCheckedContinuation { cont in
      proxy.triggerRevocationCheck(reason: "sse_disconnect") { json in cont.resume(returning: json) }
    }
    let deferredAck = try OutpostDriveXPCCodec.decode(XPCSimpleAck.self, from: deferredJSON)
    XCTAssertFalse(deferredAck.ok)
    XCTAssertTrue(deferredAck.message?.contains("deferred_transient_error") == true)
    XCTAssertNotNil(h.revocationCoordinator.pendingUnconfirmedRevocation())

    // 2. Finding 12: CLI token fallback refuses while unconfirmed revocation is pending!
    let blockedCredJSON: String = await withCheckedContinuation { cont in
      proxy.requestCredentialTokenForCLI { json in cont.resume(returning: json) }
    }
    let blockedCred = try OutpostDriveXPCCodec.decode(XPCCredentialFallbackResponse.self, from: blockedCredJSON)
    XCTAssertFalse(blockedCred.ok)
    XCTAssertEqual(blockedCred.errorCode, "revocation_pending")
    XCTAssertNil(blockedCred.accessToken)

    // 3. Server recovers (200 OK) -> notifyControlStateChanged resets throttle, confirms `.tokenStillValid`,
    //    and subsequent item lookups succeed instead of staying stuck signed out!
    transientFailure.set(false)
    _ = h.adapter.handleXPCNotifyControlStateChanged()
    _ = await h.adapter.waitForActiveRevocationTeardown()
    XCTAssertNil(h.revocationCoordinator.pendingUnconfirmedRevocation())

    let recoveredItemId: String? = await withCheckedContinuation { cont in
      _ = h.adapter.item(for: NSFileProviderItemIdentifier("item-ok"), request: NSFileProviderRequest()) { item, err in
        XCTAssertNil(err)
        cont.resume(returning: item?.itemIdentifier.rawValue)
      }
    }
    XCTAssertEqual(recoveredItemId, "item-ok")
  }

  func testFailedWipeTeardownRetriesAutomaticallyAndLockCannotDowngradeWipe() async throws {
    let h = try makeHarness(accessTokenExpiresIn: -120)
    h.domainClient.removeErrorToThrow = NSError(
      domain: NSCocoaErrorDomain,
      code: NSFileWriteUnknownError,
      userInfo: [NSLocalizedDescriptionKey: "Simulated transient fileproviderd failure"]
    )
    h.authRefreshClient.handler = { _, _, _ in
      AuthHttpResponse(
        statusCode: 400,
        body: Self.jsonData(["error": "invalid_grant", "revocation_action": "wipe"])
      )
    }

    // 1. First callback triggers wipe; domain removal fails -> returns `.failed`, marker stays on disk,
    //    yet credentials were ALREADY cleared before domain removal (Finding 8)!
    let err1: Error? = await withCheckedContinuation { cont in
      _ = h.adapter.item(for: NSFileProviderItemIdentifier("item-1"), request: NSFileProviderRequest()) { _, err in
        cont.resume(returning: err)
      }
    }
    XCTAssertEqual((err1 as NSError?)?.code, NSFileProviderError.notAuthenticated.rawValue)
    _ = await h.adapter.waitForActiveRevocationTeardown()
    XCTAssertEqual(h.authStore.readCredentials(), .empty, "Credentials must be cleared even if domain removal fails")
    XCTAssertNotNil(h.authStore.getPendingRevocationMarker(), "Marker must stay on disk when wipe failed so it retries")

    // 2. Even if a `.lock` arrives against the pending `.wipe` marker, coordinator MUST NOT downgrade `.wipe` (Finding 6)!
    h.domainClient.removeErrorToThrow = nil
    let lateLockOutcome = await h.revocationCoordinator.executeConfirmedTeardown(action: .lock, reason: "late_lock")
    if case .wiped = lateLockOutcome {
      // Expected: effective action stayed `.wipe`!
    } else {
      XCTFail("Expected late .lock against pending .wipe marker to execute .wipe, got \(lateLockOutcome)")
    }
    XCTAssertNil(h.authStore.getPendingRevocationMarker())
    XCTAssertFalse(h.controlStateStore.isLocked(), "Wipe must not leave locked state")
    XCTAssertTrue(h.domainClient.snapshotRemovedCalls().allSatisfy { $0.mode == .removeAll })

    // 3. Also test adapter-driven retry on failed wipe: stage a fresh wipe marker, fail once, then recover & retry on next callback!
    let h2 = try makeHarness(subdirectory: "retry-wipe")
    try h2.authStore.setPendingRevocationMarker(
      PendingRevocationMarker(
        action: .wipe,
        instanceUrl: h2.account.instanceUrl,
        familyId: "fam-xpc-1",
        userId: h2.account.userId,
        errorCode: "invalid_grant",
        message: "device_revoked",
        recordedAt: "2026-12-24T12:00:00Z"
      )
    )
    h2.domainClient.removeErrorToThrow = NSError(domain: NSCocoaErrorDomain, code: 1)
    let retryErr1: Error? = await withCheckedContinuation { cont in
      _ = h2.adapter.item(for: NSFileProviderItemIdentifier("item-1"), request: NSFileProviderRequest()) { _, err in
        cont.resume(returning: err)
      }
    }
    XCTAssertEqual((retryErr1 as NSError?)?.code, NSFileProviderError.notAuthenticated.rawValue)
    _ = await h2.adapter.waitForActiveRevocationTeardown()
    XCTAssertNotNil(h2.authStore.getPendingRevocationMarker())

    // Clear the transient removal error -> next callback automatically retries and finishes the wipe!
    h2.domainClient.removeErrorToThrow = nil
    let retryErr2: Error? = await withCheckedContinuation { cont in
      _ = h2.adapter.item(for: NSFileProviderItemIdentifier("item-2"), request: NSFileProviderRequest()) { _, err in
        cont.resume(returning: err)
      }
    }
    XCTAssertEqual((retryErr2 as NSError?)?.code, NSFileProviderError.notAuthenticated.rawValue)
    _ = await h2.adapter.waitForActiveRevocationTeardown()
    XCTAssertNil(h2.authStore.getPendingRevocationMarker(), "Second callback must retry and complete the wipe")
    XCTAssertEqual(h2.domainClient.snapshotRemovedCalls().count, 2)
  }
}
