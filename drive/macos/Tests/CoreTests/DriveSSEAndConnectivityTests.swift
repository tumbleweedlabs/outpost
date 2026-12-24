import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import XCTest

/// Deterministic delay controller that records requested delays and lets tests release
/// them instantaneously without any `Thread.sleep` or wall-clock waiting.
final class ControlledAsyncDelayer: DriveAsyncDelaying, @unchecked Sendable {
  private let lock = NSLock()
  private var recordedDelays: [TimeInterval] = []
  private var waiters: [CheckedContinuation<Void, Error>] = []
  private var delayObserver: (@Sendable (TimeInterval) -> Void)?
  var autoRelease = false

  func setObserver(_ observer: @escaping @Sendable (TimeInterval) -> Void) {
    lock.withLock { delayObserver = observer }
  }

  func delays() -> [TimeInterval] {
    lock.withLock { recordedDelays }
  }

  func sleep(seconds: TimeInterval) async throws {
    if lock.withLock({ () -> Bool in
      recordedDelays.append(seconds)
      return autoRelease
    }) {
      lock.withLock({ delayObserver })?(seconds)
      return
    }

    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        let obs: (@Sendable (TimeInterval) -> Void)? = lock.withLock {
          waiters.append(continuation)
          return delayObserver
        }
        obs?(seconds)
      }
    } onCancel: {
      self.cancelAllWaiters()
    }
  }

  func releaseNext() {
    let cont = lock.withLock { () -> CheckedContinuation<Void, Error>? in
      guard !waiters.isEmpty else { return nil }
      return waiters.removeFirst()
    }
    cont?.resume()
  }

  func releaseAll() {
    let pending = lock.withLock { () -> [CheckedContinuation<Void, Error>] in
      let all = waiters
      waiters.removeAll()
      return all
    }
    for c in pending {
      c.resume()
    }
  }

  private func cancelAllWaiters() {
    let pending = lock.withLock { () -> [CheckedContinuation<Void, Error>] in
      let all = waiters
      waiters.removeAll()
      return all
    }
    for c in pending {
      c.resume(throwing: CancellationError())
    }
  }
}

final class FakeNetworkPathMonitor: NetworkPathMonitoring, @unchecked Sendable {
  private let lock = NSLock()
  private var state: DriveNetworkReachability = .unknown
  private var handler: (@Sendable (DriveNetworkReachability) -> Void)?

  var currentReachability: DriveNetworkReachability {
    lock.withLock { state }
  }

  func start(onUpdate: @escaping @Sendable (DriveNetworkReachability) -> Void) {
    lock.withLock { handler = onUpdate }
  }

  func stop() {
    lock.withLock { handler = nil }
  }

  func emit(_ next: DriveNetworkReachability) {
    let callback = lock.withLock { () -> (@Sendable (DriveNetworkReachability) -> Void)? in
      state = next
      return handler
    }
    callback?(next)
  }
}

final class DriveSSEAndConnectivityTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-sse-net-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testSSEParserHandlesChunkSplitCRLFAndDecodesTypedDriveEvents() throws {
    var parser = DriveSSEParser()
    let raw = [
      ": keepalive ping\r\n",
      "id: 42\r\n",
      "event: item.changed\r\n",
      "data: {\"seq\":42,\"pillar\":\"drive\",\"resource_type\":\"file\",\"resource_id\":\"f-1\",\"op\":\"updated\"}\r\n",
      "\r\n",
      "event: auth.revoked\r",
      "data: {\"reason\":\"device_revoked\"}\r",
      "\r",
    ].joined()

    // Feed 3 bytes at a time to exercise chunk-boundary `\r` / `\n` splitting.
    var frames: [DriveSSEFrame] = []
    let bytes = Array(raw.utf8)
    var idx = 0
    while idx < bytes.count {
      let end = min(bytes.count, idx + 3)
      frames.append(contentsOf: try parser.push(Data(bytes[idx..<end])))
      idx = end
    }

    XCTAssertEqual(frames.count, 2)
    XCTAssertEqual(frames[0].id, "42")
    let ev1 = try DriveSSEParser.decodeEvent(from: frames[0])
    guard case .itemChanged(let changed) = ev1 else {
      return XCTFail("Expected itemChanged, got \(ev1)")
    }
    XCTAssertEqual(changed.seq, 42)
    XCTAssertEqual(changed.resourceId, "f-1")

    let ev2 = try DriveSSEParser.decodeEvent(from: frames[1])
    XCTAssertEqual(ev2, .authRevoked(DriveSSEAuthRevokedEvent(reason: "device_revoked")))
  }

  func testBackoffPolicyComputesExponentialDelaysWithJitter() {
    let policy = DriveSSEBackoffPolicy(
      baseDelaySeconds: 1.0,
      maxDelaySeconds: 10.0,
      multiplier: 2.0,
      jitterFraction: 0.25
    )
    // randomUnit = 0.0 -> 0.75x, randomUnit = 0.5 -> 1.0x, randomUnit = 1.0 -> 1.25x (capped at max).
    XCTAssertEqual(policy.delaySeconds(attempt: 0, randomUnit: 0.0), 0.75, accuracy: 0.0001)
    XCTAssertEqual(policy.delaySeconds(attempt: 0, randomUnit: 0.5), 1.00, accuracy: 0.0001)
    XCTAssertEqual(policy.delaySeconds(attempt: 0, randomUnit: 1.0), 1.25, accuracy: 0.0001)
    XCTAssertEqual(policy.delaySeconds(attempt: 1, randomUnit: 0.5), 2.00, accuracy: 0.0001)
    XCTAssertEqual(policy.delaySeconds(attempt: 2, randomUnit: 0.5), 4.00, accuracy: 0.0001)
    XCTAssertEqual(policy.delaySeconds(attempt: 5, randomUnit: 1.0), 10.0, accuracy: 0.0001)
  }

  func testLiveSSELaunchRefreshDebouncedWorkingSetAndImmediateAuthRevokedOverRealHTTP() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "http://127.0.0.1:1")
    let controlStore = ControlStateStore(layout: layout)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    let requestCapture = LockedBox<(target: String?, auth: String?, proto: String?)>((nil, nil, nil))
    let sseConnectionReady = expectation(description: "SSE server received connection")
    let holdSSEConnection = LockedBox<(@Sendable () -> Void)?>(nil)

    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "GET", req.target.hasPrefix("/api/v1/events") {
        requestCapture.set((req.target, req.header("Authorization"), req.header("X-Outpost-Drive-Protocol")))
        return .custom { _, conn, finish in
          let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n"
          let burst =
            "id: 10\nevent: item.changed\ndata: {\"seq\":10,\"pillar\":\"drive\",\"resource_type\":\"file\",\"resource_id\":\"a\",\"op\":\"created\"}\n\n" +
            "id: 11\nevent: item.changed\ndata: {\"seq\":11,\"pillar\":\"drive\",\"resource_type\":\"file\",\"resource_id\":\"b\",\"op\":\"updated\"}\n\n" +
            "id: 12\nevent: item.changed\ndata: {\"seq\":12,\"pillar\":\"drive\",\"resource_type\":\"file\",\"resource_id\":\"c\",\"op\":\"updated\"}\n\n"
          var payload = Data(head.utf8)
          payload.append(Data(burst.utf8))
          conn.send(content: payload, isComplete: false, completion: .contentProcessed { _ in
            holdSSEConnection.set {
              let revoked = "event: auth.revoked\ndata: {\"reason\":\"device_revoked\"}\n\n"
              conn.send(content: Data(revoked.utf8), isComplete: true, completion: .contentProcessed { _ in
                finish()
              })
            }
            sseConnectionReady.fulfill()
          })
        }
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    // Update credentials to point to the running local test server.
    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: server.baseURLString,
        clientId: "outpost-drive",
        familyId: "fam-1",
        refreshToken: "ref-1",
        accessToken: "acc-live",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
      ),
      userId: "usr-1"
    )

    let delayer = ControlledAsyncDelayer()
    let thirdDelayRecordedExp = expectation(description: "Third debounce delay scheduled")
    let delayCount = LockedBox<Int>(0)
    delayer.setObserver { _ in
      let n = delayCount.modify { val -> Int in
        val += 1
        return val
      }
      if n == 3 {
        thirdDelayRecordedExp.fulfill()
      }
    }
    let launchSignalExp = expectation(description: "Immediate .workingSet signal on launch")
    let debouncedSignalExp = expectation(description: "Single debounced .workingSet signal for burst")
    let signalCount = LockedBox<Int>(0)
    domainClient.onOperation = { op in
      guard case .signalEnumerator(_, let container) = op,
            container == NSFileProviderItemIdentifier.workingSet.rawValue else { return }
      let count = signalCount.modify { val in
        val += 1
        return val
      }
      if count == 1 {
        launchSignalExp.fulfill()
      } else if count == 2 {
        debouncedSignalExp.fulfill()
      }
    }

    let threeEventsReceived = expectation(description: "Received all 3 item.changed events")
    let eventCount = LockedBox<Int>(0)
    let revokedReason = LockedBox<String?>(nil)
    let authRevokedExp = expectation(description: "Received immediate auth.revoked")

    let transport = URLSessionDriveSSETransport(sessionFactory: OutpostURLSessionFactory())
    let sseClient = DriveSSEClient(
      authStore: authStore,
      controlStateStore: controlStore,
      domainController: domainController,
      transport: transport,
      configuration: DriveSSEClientConfiguration(protocolRevision: 1, debounceSeconds: 0.4),
      delayer: delayer,
      onAuthRevoked: { reason in
        revokedReason.set(reason)
        authRevokedExp.fulfill()
      },
      onEvent: { event in
        if case .itemChanged = event {
          let n = eventCount.modify { val in
            val += 1
            return val
          }
          if n == 3 {
            threeEventsReceived.fulfill()
          }
        }
      }
    )

    await sseClient.start()
    await fulfillment(of: [launchSignalExp, sseConnectionReady, threeEventsReceived, thirdDelayRecordedExp], timeout: 5.0)

    // Verify request targeted `/api/v1/events?pillars=drive` with auth + drive protocol header.
    let reqInfo = requestCapture.get()
    XCTAssertEqual(reqInfo.target, "/api/v1/events?pillars=drive")
    XCTAssertEqual(reqInfo.auth, "Bearer acc-live")
    XCTAssertEqual(reqInfo.proto, "1")

    // Before releasing debounce timer, only the initial launch signal has fired.
    XCTAssertEqual(signalCount.get(), 1)

    // Release the debounce timer -> all 3 item.changed events coalesce into ONE `.workingSet` signal.
    delayer.releaseAll()
    await fulfillment(of: [debouncedSignalExp], timeout: 5.0)
    XCTAssertEqual(signalCount.get(), 2)
    let lastId = await sseClient.currentLastEventId
    XCTAssertEqual(lastId, "12")

    // Now push `auth.revoked` over the live SSE stream -> must trigger immediately!
    holdSSEConnection.get()?()
    await fulfillment(of: [authRevokedExp], timeout: 5.0)
    XCTAssertEqual(revokedReason.get(), "device_revoked")

    await sseClient.stop()
  }

  func testSSEAuthRevokedStillFiresWhenPausedWhileWorkingSetIsSuppressed() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com")
    let controlStore = ControlStateStore(layout: layout)
    try controlStore.setPaused(true, by: .cli, reason: "Paused for test")

    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    final class ScriptedTransport: DriveSSETransport, @unchecked Sendable {
      func openStream(request: URLRequest) async throws -> DriveSSEStreamResponse {
        let stream = AsyncThrowingStream<Data, Error> { continuation in
          let payload =
            "id: 1\nevent: item.changed\ndata: {\"seq\":1,\"pillar\":\"drive\",\"resource_type\":\"file\",\"resource_id\":\"x\",\"op\":\"updated\"}\n\n" +
            "event: auth.revoked\ndata: {\"reason\":\"password_changed\"}\n\n"
          continuation.yield(Data(payload.utf8))
          continuation.finish()
        }
        return DriveSSEStreamResponse(statusCode: 200, headers: [:], bodyChunks: stream)
      }
    }

    let revokedExp = expectation(description: "auth.revoked fires even when paused")
    let receivedReason = LockedBox<String?>(nil)
    let delayer = ControlledAsyncDelayer()
    delayer.autoRelease = true

    let sseClient = DriveSSEClient(
      authStore: authStore,
      controlStateStore: controlStore,
      domainController: domainController,
      transport: ScriptedTransport(),
      delayer: delayer,
      onAuthRevoked: { reason in
        receivedReason.set(reason)
        revokedExp.fulfill()
      }
    )

    await sseClient.start()
    await fulfillment(of: [revokedExp], timeout: 5.0)
    XCTAssertEqual(receivedReason.get(), "password_changed")
    // Zero `.workingSet` signals should have fired while paused!
    XCTAssertTrue(domainClient.snapshotOperations().isEmpty)
    await sseClient.stop()
  }

  func testSSEExponentialBackoffReconnectSendsLastEventID() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com")
    let controlStore = ControlStateStore(layout: layout)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)

    let requestHeadersBox = LockedBox<[[String: String]]>([])
    let thirdAttemptExp = expectation(description: "Third SSE connect attempt received")

    final class ReconnectingTransport: DriveSSETransport, @unchecked Sendable {
      let attemptBox = LockedBox<Int>(0)
      let requestHeadersBox: LockedBox<[[String: String]]>
      let thirdAttemptExp: XCTestExpectation

      init(requestHeadersBox: LockedBox<[[String: String]]>, thirdAttemptExp: XCTestExpectation) {
        self.requestHeadersBox = requestHeadersBox
        self.thirdAttemptExp = thirdAttemptExp
      }

      func openStream(request: URLRequest) async throws -> DriveSSEStreamResponse {
        requestHeadersBox.modify { $0.append(request.allHTTPHeaderFields ?? [:]) }
        let n = attemptBox.modify { val -> Int in
          val += 1
          return val
        }
        if n == 1 {
          let stream = AsyncThrowingStream<Data, Error> { continuation in
            continuation.yield(Data("id: 99\nevent: sync.status\ndata: {\"pillar\":\"drive\",\"state\":\"idle\"}\n\n".utf8))
            continuation.finish() // simulate clean disconnect
          }
          return DriveSSEStreamResponse(statusCode: 200, headers: [:], bodyChunks: stream)
        } else if n == 2 {
          throw URLError(.networkConnectionLost)
        } else {
          thirdAttemptExp.fulfill()
          let stream = AsyncThrowingStream<Data, Error> { continuation in
            continuation.yield(Data("event: auth.revoked\ndata: {\"reason\":\"stop_test\"}\n\n".utf8))
            continuation.finish()
          }
          return DriveSSEStreamResponse(statusCode: 200, headers: [:], bodyChunks: stream)
        }
      }
    }

    let delayer = ControlledAsyncDelayer()
    delayer.autoRelease = true
    let transport = ReconnectingTransport(requestHeadersBox: requestHeadersBox, thirdAttemptExp: thirdAttemptExp)
    let sseClient = DriveSSEClient(
      authStore: authStore,
      controlStateStore: controlStore,
      domainController: domainController,
      transport: transport,
      configuration: DriveSSEClientConfiguration(
        debounceSeconds: 0,
        backoff: DriveSSEBackoffPolicy(baseDelaySeconds: 2.0, maxDelaySeconds: 30.0, multiplier: 2.0, jitterFraction: 0.0)
      ),
      delayer: delayer,
      randomUnit: { 0.5 }
    )

    await sseClient.start()
    await fulfillment(of: [thirdAttemptExp], timeout: 5.0)
    await sseClient.stop()

    let delays = delayer.delays()
    // Attempt 1 connected and closed cleanly -> backoff attempt 0 (2.0s).
    // Attempt 2 failed with network error -> backoff attempt 1 (4.0s).
    XCTAssertEqual(delays.prefix(2), [2.0, 4.0])
    let capturedHeaders = requestHeadersBox.get()
    XCTAssertGreaterThanOrEqual(capturedHeaders.count, 3)
    XCTAssertNil(capturedHeaders[0]["Last-Event-ID"])
    XCTAssertEqual(capturedHeaders[1]["Last-Event-ID"], "99")
    XCTAssertEqual(capturedHeaders[2]["Last-Event-ID"], "99")
  }

  func testNWPathMonitorConnectivityRecoverySignalsServerReachableAndWorkingSet() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: "https://outpost.example.com")
    let controlStore = ControlStateStore(layout: layout)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let fakeMonitor = FakeNetworkPathMonitor()

    let restoredCount = LockedBox<Int>(0)
    let coordinator = DriveConnectivityCoordinator(
      monitor: fakeMonitor,
      authStore: authStore,
      controlStateStore: controlStore,
      domainController: domainController,
      onConnectivityRestored: {
        restoredCount.modify { $0 += 1 }
      }
    )

    // Initial unknown -> satisfied should NOT fire spurious recovery.
    await coordinator.handleTransition(from: .unknown, to: .satisfied)
    XCTAssertEqual(restoredCount.get(), 0)
    XCTAssertTrue(domainClient.snapshotOperations().isEmpty)

    // Unsatisfied -> satisfied fires BOTH `signalErrorResolved(.serverUnreachable)` AND `.workingSet` refresh + SSE wake.
    await coordinator.handleTransition(from: .unsatisfied, to: .satisfied)
    XCTAssertEqual(restoredCount.get(), 1)
    XCTAssertEqual(domainClient.snapshotOperations(), [
      .signalErrorResolved(
        identifier: OutpostDriveMacConfig().domainIdentifier,
        errorDomain: NSFileProviderErrorDomain,
        errorCode: NSFileProviderError.serverUnreachable.rawValue
      ),
      .signalEnumerator(
        identifier: OutpostDriveMacConfig().domainIdentifier,
        containerIdentifier: NSFileProviderItemIdentifier.workingSet.rawValue
      ),
    ])

    // While paused, unsatisfied -> satisfied still wakes SSE (for revocation protection)
    // but suppresses File Provider `.workingSet` sync refresh.
    try controlStore.setPaused(true, by: .app, reason: "Paused")
    await coordinator.handleTransition(from: .unsatisfied, to: .satisfied)
    XCTAssertEqual(restoredCount.get(), 2)
    XCTAssertEqual(domainClient.snapshotOperations().count, 2)
  }

  func testSSERestartsCleanlyAfterLoopExitAndFullPathToRevocationWipe() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    _ = try await domainController.registerDomain()

    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "POST", req.target == "/api/v1/oauth/token" {
        return .json(status: 400, object: [
          "error": "invalid_grant",
          "revocation_action": "wipe",
        ])
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage, instanceUrl: server.baseURLString)
    let controlStore = ControlStateStore(layout: layout)
    let revocationCoordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    final class TwoPhaseTransport: DriveSSETransport, @unchecked Sendable {
      let openCount = LockedBox<Int>(0)
      func openStream(request: URLRequest) async throws -> DriveSSEStreamResponse {
        let n = openCount.modify { val -> Int in
          val += 1
          return val
        }
        let stream = AsyncThrowingStream<Data, Error> { continuation in
          if n == 1 {
            continuation.yield(Data("event: auth.revoked\ndata: {\"reason\":\"device_revoked\"}\n\n".utf8))
          } else {
            continuation.yield(Data("id: 500\nevent: sync.status\ndata: {\"pillar\":\"drive\",\"state\":\"idle\"}\n\n".utf8))
          }
          continuation.finish()
        }
        return DriveSSEStreamResponse(statusCode: 200, headers: [:], bodyChunks: stream)
      }
    }

    let transport = TwoPhaseTransport()
    let wipedExp = expectation(description: "Full SSE -> RevocationCoordinator wipe finished")
    let restartedEventExp = expectation(description: "SSE restarted cleanly after loop exit")
    let delayer = ControlledAsyncDelayer()
    delayer.autoRelease = true

    let sseClient = DriveSSEClient(
      authStore: authStore,
      controlStateStore: controlStore,
      domainController: domainController,
      transport: transport,
      delayer: delayer,
      onAuthRevoked: { reason in
        let outcome = await revocationCoordinator.handleOnlineAuthRevoked(reason: reason)
        if outcome == .wiped(reason: "device_revoked") {
          wipedExp.fulfill()
        }
      },
      onEvent: { event in
        if case .syncStatus = event {
          restartedEventExp.fulfill()
        }
      }
    )

    // Phase 1: SSE receives `auth.revoked` -> drives full wipe teardown and exits runLoop.
    await sseClient.start()
    await fulfillment(of: [wipedExp], timeout: 5.0)
    XCTAssertEqual(authStore.readCredentials(), .empty)

    // Phase 2 (H9 regression): Sign back in and call `start()` WITHOUT calling `stop()` first ->
    // SSE MUST restart cleanly because `runTask` cleared on loop exit!
    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: server.baseURLString,
        clientId: "outpost-drive",
        familyId: "fam-2",
        refreshToken: "ref-2",
        accessToken: "acc-2",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
      ),
      userId: "usr-2"
    )
    await sseClient.start()
    await fulfillment(of: [restartedEventExp], timeout: 5.0)
    await sseClient.stop()
  }

  func testSSETransportBlocksCrossOriginRedirectToProtectBearerToken() async throws {
    let otherServer = try CoreTestHTTPServer(ipv6: false) { req in
      XCTFail("Cross-origin redirect target must NEVER receive request (auth=\(req.header("Authorization") ?? "none"))")
      return .simple(status: 200)
    }
    defer { otherServer.stop() }

    let primaryServer = try CoreTestHTTPServer(ipv6: false) { _ in
      .simple(
        status: 302,
        headers: ["Location": "\(otherServer.baseURLString)/steal-token"]
      )
    }
    defer { primaryServer.stop() }

    let transport = URLSessionDriveSSETransport(sessionFactory: OutpostURLSessionFactory())
    var request = URLRequest(url: URL(string: "\(primaryServer.baseURLString)/api/v1/events?pillars=drive")!)
    request.setValue("Bearer super-secret-token", forHTTPHeaderField: "Authorization")

    let response = try await transport.openStream(request: request)
    // Redirect was NOT followed across origins, so caller sees the raw 302 from primaryServer.
    XCTAssertEqual(response.statusCode, 302)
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
        familyId: "fam-1",
        refreshToken: "ref-1",
        accessToken: "acc-1",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
      ),
      userId: "usr-1"
    )
    return store
  }
}

/// Tiny Swift 6 concurrency-safe box for test assertions.
final class LockedBox<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Value

  init(_ initial: Value) {
    self.value = initial
  }

  func get() -> Value {
    lock.withLock { value }
  }

  func set(_ next: Value) {
    lock.withLock { value = next }
  }

  @discardableResult
  func modify<R>(_ body: (inout Value) -> R) -> R {
    lock.withLock { body(&value) }
  }
}
