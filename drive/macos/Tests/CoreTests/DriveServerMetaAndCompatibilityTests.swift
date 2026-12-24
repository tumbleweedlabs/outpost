import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostFileProviderCore
import XCTest
@testable import OutpostDriveMacCore

final class DriveServerMetaAndCompatibilityTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-meta-compat-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: tempDir)
  }

  func testServerMetaRecordsUpdateSoonAndClearsBackToOkAndLiftsCompatibilityPause() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    let controlStore = ControlStateStore(layout: layout)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    let metaBox = LockedBox<DriveServerMeta>(
      DriveServerMeta(
        serverVersion: "1.2.0",
        driveProtocolRevision: 2,
        minDriveProtocolRevision: 1,
        warnDriveProtocolRevision: 2
      )
    )
    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "GET", req.target == "/api/v1/meta" {
        let data = (try? JSONEncoder().encode(metaBox.get())) ?? Data("{}".utf8)
        return .simple(status: 200, headers: ["Content-Type": "application/json"], body: data)
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let checker = DriveServerMetaChecker(
      customCAStore: customCAStore,
      controlStateStore: controlStore,
      domainController: domainController,
      protocolRevision: 1
    )

    // 1. current (1) < warn (2) and >= min (1) -> `.updateSoon` (sync stays unpaused).
    let warnResult = await checker.checkCompatibility(instanceUrl: server.baseURLString)
    XCTAssertEqual(warnResult?.compatibility.status, .updateSoon)
    XCTAssertEqual(warnResult?.compatibility.serverWarnProtocolRevision, 2)
    XCTAssertEqual(controlStore.load()?.compatibilityState?.status, .updateSoon)
    XCTAssertFalse(controlStore.isPaused())

    // 2. Server raises min to 2 -> `.appTooOld` + automatic `.compatibility` pause.
    metaBox.set(
      DriveServerMeta(
        serverVersion: "1.3.0",
        driveProtocolRevision: 2,
        minDriveProtocolRevision: 2,
        warnDriveProtocolRevision: 2
      )
    )
    let oldResult = await checker.checkCompatibility(instanceUrl: server.baseURLString)
    XCTAssertEqual(oldResult?.compatibility.status, .appTooOld)
    XCTAssertTrue(controlStore.isPaused())
    XCTAssertEqual(controlStore.load()?.pauseState.pausedBy, .compatibility)

    // 3. Server lowers thresholds back to min=1, warn=1 -> `.ok`, `.compatibility` pause lifted,
    //    AND signals `signalErrorResolved(.cannotSynchronize)` + `.workingSet`!
    metaBox.set(
      DriveServerMeta(
        serverVersion: "1.3.1",
        driveProtocolRevision: 1,
        minDriveProtocolRevision: 1,
        warnDriveProtocolRevision: 1
      )
    )
    let okResult = await checker.checkCompatibility(instanceUrl: server.baseURLString)
    XCTAssertEqual(okResult?.compatibility.status, .ok)
    XCTAssertEqual(okResult?.liftedCompatibilityPause, true)
    XCTAssertEqual(controlStore.load()?.compatibilityState?.status, .ok)
    XCTAssertFalse(controlStore.isPaused())
    XCTAssertEqual(domainClient.snapshotOperations(), [
      .signalErrorResolved(
        identifier: OutpostDriveMacConfig().domainIdentifier,
        errorDomain: NSFileProviderErrorDomain,
        errorCode: NSFileProviderError.cannotSynchronize.rawValue
      ),
      .signalEnumerator(
        identifier: OutpostDriveMacConfig().domainIdentifier,
        containerIdentifier: NSFileProviderItemIdentifier.workingSet.rawValue
      ),
    ])
  }

  func testSSEReconnectLiftsCompatibilityPauseAndPreservesManualUserPause() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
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
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: authDir),
      appGroupDirectoryURL: authDir
    )
    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: "https://outpost.example.com",
        clientId: "outpost-drive",
        familyId: "fam-sse",
        refreshToken: "ref-sse",
        accessToken: "acc-sse",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
      ),
      userId: "usr-sse"
    )

    let controlStore = ControlStateStore(layout: layout)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    // Seed `.appTooOld` + automatic `.compatibility` pause.
    try controlStore.setCompatibility(
      DriveCompatibilityState(
        status: .appTooOld,
        clientProtocolRevision: 1,
        serverMinProtocolRevision: 2,
        recordedAt: "2026-12-24T12:00:00Z"
      )
    )
    try controlStore.setPaused(true, by: .compatibility, reason: "Update required")

    final class SingleOKTransport: DriveSSETransport, @unchecked Sendable {
      func openStream(request: URLRequest) async throws -> DriveSSEStreamResponse {
        let stream = AsyncThrowingStream<Data, Error> { continuation in
          continuation.yield(Data(": heartbeat\n\n".utf8))
          continuation.finish()
        }
        return DriveSSEStreamResponse(statusCode: 200, headers: [:], bodyChunks: stream)
      }
    }

    let connectedExp = expectation(description: "SSE connected cleanly after 426 resolved")
    connectedExp.assertForOverFulfill = false
    let delayer = ControlledAsyncDelayer()
    let sse = DriveSSEClient(
      authStore: authStore,
      controlStateStore: controlStore,
      domainController: domainController,
      transport: SingleOKTransport(),
      delayer: delayer,
      onConnectionStateChanged: { connected in
        if connected { connectedExp.fulfill() }
      }
    )
    await sse.start()
    await fulfillment(of: [connectedExp], timeout: 5.0)
    await sse.stop()

    XCTAssertEqual(controlStore.load()?.compatibilityState?.status, .ok)
    XCTAssertFalse(controlStore.isPaused(), "Automatic .compatibility pause MUST lift on healthy SSE 200")
    XCTAssertTrue(
      domainClient.snapshotOperations().contains(
        .signalErrorResolved(
          identifier: OutpostDriveMacConfig().domainIdentifier,
          errorDomain: NSFileProviderErrorDomain,
          errorCode: NSFileProviderError.cannotSynchronize.rawValue
        )
      )
    )
    XCTAssertTrue(
      domainClient.snapshotOperations().contains(
        .signalEnumerator(
          identifier: OutpostDriveMacConfig().domainIdentifier,
          containerIdentifier: NSFileProviderItemIdentifier.workingSet.rawValue
        )
      )
    )

    // Repeat with manual `.app` user pause + `.appTooOld` -> `.appTooOld` clears, manual pause PRESERVED!
    try controlStore.setCompatibility(
      DriveCompatibilityState(
        status: .appTooOld,
        clientProtocolRevision: 1,
        serverMinProtocolRevision: 2,
        recordedAt: "2026-12-24T12:01:00Z"
      )
    )
    try controlStore.setPaused(true, by: .app, reason: "User paused manually")

    let connectedManualExp = expectation(description: "SSE connected with manual pause active")
    connectedManualExp.assertForOverFulfill = false
    let sse2 = DriveSSEClient(
      authStore: authStore,
      controlStateStore: controlStore,
      domainController: domainController,
      transport: SingleOKTransport(),
      delayer: delayer,
      onConnectionStateChanged: { connected in
        if connected { connectedManualExp.fulfill() }
      }
    )
    await sse2.start()
    await fulfillment(of: [connectedManualExp], timeout: 5.0)
    await sse2.stop()

    XCTAssertEqual(controlStore.load()?.compatibilityState?.status, .ok)
    XCTAssertTrue(controlStore.isPaused(), "Manual user pause MUST remain intact when 426 resolves")
    XCTAssertEqual(controlStore.load()?.pauseState.pausedBy, .app)
  }

  func testAuthenticatedHTTPClientAutoClearsCompatibilityPauseOnHealthyResponse() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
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
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: authDir),
      appGroupDirectoryURL: authDir
    )

    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.target == "/api/v1/me/capabilities" {
        return .json(status: 200, object: ["user_id": "usr-http", "capabilities": []])
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: server.baseURLString,
        clientId: "outpost-drive",
        familyId: "fam-http",
        refreshToken: "ref-http",
        accessToken: "acc-http",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
      ),
      userId: "usr-http"
    )

    let controlStore = ControlStateStore(layout: layout)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    try controlStore.setCompatibility(
      DriveCompatibilityState(status: .appTooOld, clientProtocolRevision: 1, serverMinProtocolRevision: 2, recordedAt: "2026-12-24T12:00:00Z")
    )
    try controlStore.setPaused(true, by: .compatibility, reason: "Update required")

    let httpClient = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: OutpostDriveCustomCAStore(layout: layout),
      controlStateStore: controlStore,
      domainController: domainController
    )

    let (resp, _) = try await httpClient.send(method: "GET", apiPath: "/api/v1/me/capabilities")
    XCTAssertEqual(resp.statusCode, 200)
    XCTAssertEqual(controlStore.load()?.compatibilityState?.status, .ok)
    XCTAssertFalse(controlStore.isPaused())
    XCTAssertEqual(domainClient.snapshotOperations(), [
      .signalErrorResolved(
        identifier: OutpostDriveMacConfig().domainIdentifier,
        errorDomain: NSFileProviderErrorDomain,
        errorCode: NSFileProviderError.cannotSynchronize.rawValue
      ),
      .signalEnumerator(
        identifier: OutpostDriveMacConfig().domainIdentifier,
        containerIdentifier: NSFileProviderItemIdentifier.workingSet.rawValue
      ),
    ])
  }
}
