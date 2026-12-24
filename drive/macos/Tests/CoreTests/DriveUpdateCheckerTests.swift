import Foundation
import OutpostDriveMacCore
import XCTest

final class DriveUpdateCheckerTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-update-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testSemVerParsingAndPrecedenceIgnoresNonDriveTags() throws {
    XCTAssertNil(DriveSemanticVersion.parseReleaseTag("v2.0.0"))
    XCTAssertNil(DriveSemanticVersion.parseReleaseTag("mobile-v1.5.0"))
    XCTAssertNil(DriveSemanticVersion.parseReleaseTag("drive-v01.2.3"))
    XCTAssertNil(DriveSemanticVersion.parseReleaseTag("drive-v1.2"))
    XCTAssertNil(DriveSemanticVersion.parseReleaseTag("drive-v1.2.3-"))
    XCTAssertNil(DriveSemanticVersion.parseReleaseTag("drive-v1.2.3+"))

    let rc1 = try XCTUnwrap(DriveSemanticVersion.parseReleaseTag("drive-v0.2.0-rc.1"))
    let rc2 = try XCTUnwrap(DriveSemanticVersion.parseReleaseTag("drive-v0.2.0-rc.2"))
    let rc10 = try XCTUnwrap(DriveSemanticVersion.parseReleaseTag("drive-v0.2.0-rc.10"))
    let final = try XCTUnwrap(DriveSemanticVersion.parseReleaseTag("drive-v0.2.0"))
    let withBuild = try XCTUnwrap(DriveSemanticVersion.parseReleaseTag("drive-v0.2.0+build.42"))

    XCTAssertLessThan(rc1, rc2)
    XCTAssertLessThan(rc2, rc10)
    XCTAssertLessThan(rc10, final)
    XCTAssertEqual(final, withBuild)
  }

  func testGatesSkipNetworkWhenSignedOutCapabilitiesUnknownInstanceDisabledOrUserOptedOut() async throws {
    final class Counter: @unchecked Sendable {
      let lock = NSLock()
      var requests = 0
    }
    let counter = Counter()
    let server = try CoreTestHTTPServer { _ in
      counter.lock.withLock { counter.requests += 1 }
      return .simple(status: 500)
    }
    defer { server.stop() }

    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let prefsStore = DrivePreferencesStore(layout: layout)
    let stateStore = DriveUpdateCheckStateStore(layout: layout)
    let checker = try DriveUpdateChecker(
      releasesURLString: "\(server.baseURLString)/releases",
      currentVersionString: "0.1.0",
      preferencesStore: prefsStore,
      stateStore: stateStore
    )

    // 1. Signed out -> skipped, zero HTTP calls.
    let s1 = await checker.checkIfDue(signedIn: false, capabilities: nil)
    XCTAssertEqual(s1.state, .skippedSignedOut)

    // 2. Signed in, capabilities not loaded yet -> skipped, zero HTTP calls.
    let s2 = await checker.checkIfDue(signedIn: true, capabilities: nil)
    XCTAssertEqual(s2.state, .skippedCapabilitiesUnknown)

    // 3. Instance disables features.external_lookups -> skipped, zero HTTP calls.
    let disabledCaps = DriveCapabilitiesSnapshot(userId: "usr_1", capabilities: [], externalLookupsEnabled: false)
    let s3 = await checker.checkIfDue(signedIn: true, capabilities: disabledCaps)
    XCTAssertEqual(s3.state, .disabledByInstance)
    XCTAssertEqual(s3.allowedByInstance, false)

    // 4. Local user opt-out (`update_check_enabled == false`) -> skipped even if Instance allows.
    let allowedCaps = DriveCapabilitiesSnapshot(userId: "usr_1", capabilities: [], externalLookupsEnabled: true)
    _ = try prefsStore.setUpdateCheckEnabled(false)
    let s4 = await checker.checkIfDue(signedIn: true, capabilities: allowedCaps)
    XCTAssertEqual(s4.state, .disabledByUser)
    XCTAssertFalse(s4.checkEnabledLocally)

    XCTAssertEqual(counter.lock.withLock { counter.requests }, 0)
  }

  func testDailyCadenceZeroTelemetryHeadersETag304FilteringAndRateLimitBackoff() async throws {
    final class ClockBox: @unchecked Sendable {
      let lock = NSLock()
      var now = Date(timeIntervalSince1970: 1_798_113_600) // 2026-12-24T12:00:00Z
      func current() -> Date { lock.withLock { now } }
      func advance(seconds: TimeInterval) { lock.withLock { now = now.addingTimeInterval(seconds) } }
    }
    final class ServerState: @unchecked Sendable {
      let lock = NSLock()
      var requests: [CoreTestHTTPServer.Request] = []
      var mode: String = "releases"
    }

    let clock = ClockBox()
    let serverState = ServerState()

    let server = try CoreTestHTTPServer { req in
      let mode = serverState.lock.withLock { () -> String in
        serverState.requests.append(req)
        return serverState.mode
      }

      // Zero-telemetry verification: User-Agent is static "OutpostDrive", no Authorization or Drive protocol header.
      XCTAssertEqual(req.header("User-Agent"), "OutpostDrive")
      XCTAssertNil(req.header("Authorization"))
      XCTAssertNil(req.header("X-Outpost-Drive-Protocol"))

      if mode == "rate_limit" {
        return .simple(status: 403, headers: ["X-RateLimit-Remaining": "0", "Retry-After": "120"])
      }
      if req.header("If-None-Match") == "\"gh-etag-1\"" {
        return .simple(status: 304)
      }

      let payload: [[String: Any]] = [
        [
          "tag_name": "v9.9.9", // server release -> MUST be ignored!
          "draft": false,
          "prerelease": false,
          "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/v9.9.9",
        ],
        [
          "tag_name": "mobile-v8.0.0", // mobile release -> MUST be ignored!
          "draft": false,
          "prerelease": false,
          "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/mobile-v8.0.0",
        ],
        [
          "tag_name": "drive-v0.4.0", // draft -> MUST be ignored!
          "draft": true,
          "prerelease": false,
        ],
        [
          "tag_name": "drive-v0.3.0-rc.1", // prerelease -> ignored by default
          "draft": false,
          "prerelease": true,
          "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.3.0-rc.1",
        ],
        [
          "tag_name": "drive-v0.2.0",
          "draft": false,
          "prerelease": false,
          "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
          "published_at": "2026-12-23T18:00:00Z",
        ],
      ]
      let body = try! JSONSerialization.data(withJSONObject: payload, options: [])
      return .simple(status: 200, headers: ["Content-Type": "application/json", "ETag": "\"gh-etag-1\""], body: body)
    }
    defer { server.stop() }

    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let prefsStore = DrivePreferencesStore(layout: layout)
    let stateStore = DriveUpdateCheckStateStore(layout: layout)
    let checker = try DriveUpdateChecker(
      releasesURLString: "\(server.baseURLString)/releases",
      currentVersionString: "0.1.0",
      checkIntervalSeconds: 86_400,
      preferencesStore: prefsStore,
      stateStore: stateStore,
      clock: { clock.current() }
    )
    let caps = DriveCapabilitiesSnapshot(userId: "usr_1", capabilities: [], externalLookupsEnabled: true)

    // 1. Initial check discovers drive-v0.2.0 (ignoring v9.9.9, mobile-v8.0.0, draft, and prerelease).
    let first = await checker.checkIfDue(signedIn: true, capabilities: caps)
    XCTAssertEqual(first.state, .updateAvailable)
    XCTAssertEqual(first.latestVersion, "0.2.0")
    XCTAssertEqual(first.releaseTag, "drive-v0.2.0")
    XCTAssertEqual(first.releaseUrl, "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0")
    XCTAssertNotNil(first.asDriveUpdateNotice())
    XCTAssertEqual(serverState.lock.withLock { serverState.requests.count }, 1)

    // 2. Within 24h cadence (e.g. +12h): returns cached status with ZERO additional HTTP requests.
    clock.advance(seconds: 43_200)
    let withinCadence = await checker.checkIfDue(signedIn: true, capabilities: caps)
    XCTAssertEqual(withinCadence.state, .updateAvailable)
    XCTAssertEqual(serverState.lock.withLock { serverState.requests.count }, 1)

    // 3. After 24h (+12h + 1s): sends If-None-Match ETag, receives 304, preserves cached release!
    clock.advance(seconds: 43_201)
    let afterDay = await checker.checkIfDue(signedIn: true, capabilities: caps)
    XCTAssertEqual(afterDay.state, .updateAvailable)
    XCTAssertEqual(afterDay.latestVersion, "0.2.0")
    XCTAssertEqual(serverState.lock.withLock { serverState.requests.count }, 2)
    XCTAssertEqual(serverState.lock.withLock { serverState.requests.last?.header("If-None-Match") }, "\"gh-etag-1\"")

    // 4. Rate limit backoff after next 24h window.
    clock.advance(seconds: 86_401)
    serverState.lock.withLock { serverState.mode = "rate_limit" }
    let rateLimited = await checker.checkIfDue(signedIn: true, capabilities: caps)
    XCTAssertEqual(rateLimited.state, .rateLimited)
    XCTAssertEqual(serverState.lock.withLock { serverState.requests.count }, 3)

    // Within 120s backoff -> zero extra requests!
    clock.advance(seconds: 60)
    let stillRateLimited = await checker.checkIfDue(signedIn: true, capabilities: caps)
    XCTAssertEqual(stillRateLimited.state, .rateLimited)
    XCTAssertEqual(serverState.lock.withLock { serverState.requests.count }, 3)

    // L7: Turning includePrereleases off hides a previously cached prerelease from currentStatus!
    try stateStore.save(
      DriveUpdateCheckStateDocument(
        lastCheckedAtUnix: Int64(clock.current().timeIntervalSince1970),
        lastAttemptAtUnix: Int64(clock.current().timeIntervalSince1970),
        latestVersion: "0.5.0-rc.1",
        releaseTag: "drive-v0.5.0-rc.1",
        releaseUrl: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.5.0-rc.1"
      )
    )
    let freshChecker = try DriveUpdateChecker(
      releasesURLString: "\(server.baseURLString)/releases",
      currentVersionString: "0.1.0",
      preferencesStore: prefsStore,
      stateStore: stateStore,
      clock: { clock.current() }
    )
    let hiddenPre = freshChecker.currentStatus(signedIn: true, capabilities: caps)
    XCTAssertNotEqual(hiddenPre.state, .updateAvailable)
  }
}
