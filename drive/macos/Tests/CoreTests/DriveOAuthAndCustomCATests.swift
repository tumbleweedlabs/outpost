import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import XCTest

final class DriveOAuthAndCustomCATests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-oauth-ca-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testCustomCAStoreImportsValidatesPersistsAndWiresIntoURLSessionFactory() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let caStore = OutpostDriveCustomCAStore(layout: layout)

    XCTAssertNil(caStore.load())
    XCTAssertEqual(try caStore.loadTrustConfiguration(), .systemDefault)

    // Reject malformed / empty PEM before touching disk.
    XCTAssertThrowsError(try caStore.importPEMString("not a pem"))
    XCTAssertNil(caStore.load())

    // Generate ephemeral private CA + leaf cert for 127.0.0.1 and start an HTTPS server.
    let tlsDir = tempDir.appendingPathComponent("tls", isDirectory: true)
    let (_, leaf) = try CoreEphemeralTLSFixture.generateCAAndLeaf(in: tlsDir, prefix: "custom-ca")
    let server = try CoreTestHTTPServer(ipv6: false, tlsIdentity: leaf.serverIdentity) { _ in
      .json(status: 200, object: ["ok": true])
    }
    defer { server.stop() }

    // Without custom CA imported, default factory rejects the untrusted private CA.
    let untrustedFactory = try caStore.makeSessionFactory()
    let untrustedSession = untrustedFactory.makeSession()
    defer { untrustedSession.finishTasksAndInvalidate() }
    do {
      _ = try await untrustedSession.data(from: URL(string: "\(server.baseURLString)/health")!)
      XCTFail("Expected private CA server to fail TLS verification without custom CA")
    } catch {
      // Expected TLS rejection.
    }

    // Import custom CA PEM -> persisted atomically with backup exclusion & SHA-256 fingerprint.
    let imported = try caStore.importPEMString(
      leaf.caPEM,
      sourceFilename: "corp-root.pem",
      now: "2026-12-24T19:00:00Z"
    )
    XCTAssertEqual(imported.certificateCount, 1)
    XCTAssertEqual(imported.sha256Fingerprints.count, 1)
    XCTAssertEqual(imported.sha256Fingerprints[0].count, 64)
    XCTAssertEqual(imported.sourceFilename, "corp-root.pem")
    XCTAssertEqual(caStore.load(), imported)

    let resourceValues = try layout.customCACertificateURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(resourceValues.isExcludedFromBackup, true)

    // Session factory wired to CustomCAStore now trusts the private CA HTTPS server.
    let trustedFactory = try caStore.makeSessionFactory()
    let trustedSession = trustedFactory.makeSession()
    defer { trustedSession.finishTasksAndInvalidate() }
    let (data, response) = try await trustedSession.data(from: URL(string: "\(server.baseURLString)/health")!)
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertEqual(json["ok"] as? Bool, true)

    // Removing the custom CA restores system-default trust.
    try caStore.clear()
    XCTAssertNil(caStore.load())
    XCTAssertEqual(try caStore.loadTrustConfiguration(), .systemDefault)
  }

  func testPKCES256MatchesRFC7636TestVector() {
    // RFC 7636 Appendix B test vector.
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
    let pair = OutpostDrivePKCEPair.fromVerifier(verifier)
    XCTAssertEqual(pair.verifier, verifier)
    XCTAssertEqual(pair.challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
  }

  func testRFC8252LoopbackIPv4AndIPv6OAuthLoginSendsDriveHeadersAndSavesCredentials() async throws {
    for family in [DriveOAuthLoopbackFamily.ipv4, DriveOAuthLoopbackFamily.ipv6] {
      let runDir = tempDir.appendingPathComponent("run-\(family.rawValue)", isDirectory: true)
      let layout = OutpostDriveAppGroupLayout(containerURL: runDir)
      let credStorage = InMemoryCredentialStorage()
      let authStore = makeAuthStore(layout: layout, credStorage: credStorage)
      let caStore = OutpostDriveCustomCAStore(layout: layout)
      let controlStore = ControlStateStore(layout: layout)

      final class TokenCapture: @unchecked Sendable {
        let lock = NSLock()
        var headers: [String: String] = [:]
        var form: [String: String] = [:]
        var capsAuthHeader: String?
        var capsProtocolHeader: String?
      }
      let capture = TokenCapture()

      let server = try CoreTestHTTPServer(ipv6: false) { req in
        if req.method == "POST", req.target == "/api/v1/oauth/token" {
          capture.lock.lock()
          capture.headers = req.headers
          capture.form = req.formFields()
          capture.lock.unlock()
          return .json(status: 200, object: [
            "access_token": "acc-drive-\(family.rawValue)",
            "refresh_token": "ref-drive-\(family.rawValue)",
            "expires_in": 3600,
            "token_type": "Bearer",
            "scope": "drive:read drive:write offline_access",
            "family_id": "fam-\(family.rawValue)",
          ])
        }
        if req.method == "GET", req.target == "/api/v1/me/capabilities" {
          capture.lock.lock()
          capture.capsAuthHeader = req.header("Authorization")
          capture.capsProtocolHeader = req.header("X-Outpost-Drive-Protocol")
          capture.lock.unlock()
          return .json(status: 200, object: [
            "user_id": "usr-alice",
            "capabilities": ["drive_oauth", "drive_recursive_list"],
            "features": [
              "external_lookups": true,
              "share_links": true,
            ],
            "drive": [
              "read_only": false,
              "can_delete": true,
            ],
          ])
        }
        return .simple(status: 404)
      }
      defer { server.stop() }

      let opener = RecordingDriveURLOpener()
      let service = DriveOAuthService(
        authStore: authStore,
        customCAStore: caStore,
        controlStateStore: controlStore,
        urlOpener: opener
      )

      let options = DriveOAuthLoginOptions(
        instanceUrl: server.baseURLString,
        loopback: family,
        noBrowser: false,
        protocolRevision: 1,
        deviceName: "Andrew's Mac",
        devicePlatform: "macos",
        appVersion: "0.2.0"
      )
      let pending = try await service.startLogin(options: options)
      defer { pending.cancel() }

      // Verify browser was launched with RFC 8252 loopback redirect + Drive parameters.
      XCTAssertEqual(opener.openedURLs.count, 1)
      let authComponents = try XCTUnwrap(URLComponents(url: pending.authorizationURL, resolvingAgainstBaseURL: false))
      let queryItems: [URLQueryItem] = authComponents.queryItems ?? []
      let queryMap = Dictionary(
        queryItems.compactMap { item -> (String, String)? in
          item.value.map { (item.name, $0) }
        },
        uniquingKeysWith: { _, latest in latest }
      )
      XCTAssertEqual(authComponents.path, "/api/v1/oauth/authorize")
      XCTAssertEqual(queryMap["client_id"], "outpost-drive")
      XCTAssertEqual(queryMap["response_type"], "code")
      XCTAssertEqual(queryMap["scope"], "drive:read drive:write offline_access")
      XCTAssertEqual(queryMap["code_challenge_method"], "S256")
      XCTAssertEqual(queryMap["drive_protocol_revision"], "1")
      XCTAssertEqual(queryMap["device_platform"], "macos")
      XCTAssertEqual(queryMap["device_name"], "Andrew's Mac")
      XCTAssertEqual(queryMap["app_version"], "0.2.0")
      if family == .ipv4 {
        XCTAssertTrue(pending.redirectURI.hasPrefix("http://127.0.0.1:"))
      } else {
        XCTAssertTrue(pending.redirectURI.hasPrefix("http://[::1]:"))
      }
      XCTAssertTrue(pending.redirectURI.hasSuffix("/oauth/callback"))

      // Drive the loopback callback: first send a bad-state probe (must return 400 and keep listening),
      // then send the legitimate callback with code + state + iss.
      let loopbackSession = URLSession(configuration: .ephemeral)
      defer { loopbackSession.finishTasksAndInvalidate() }

      let badStateURL = URL(string: "\(pending.redirectURI)?code=rogue&state=wrong-state")!
      let (_, badResp) = try await loopbackSession.data(from: badStateURL)
      XCTAssertEqual((badResp as? HTTPURLResponse)?.statusCode, 400)

      var validComps = URLComponents(string: pending.redirectURI)!
      validComps.queryItems = [
        URLQueryItem(name: "code", value: "auth-code-123"),
        URLQueryItem(name: "state", value: pending.state),
        URLQueryItem(name: "iss", value: server.baseURLString),
      ]
      async let loginTask = service.completeLoginWaitingForCallback(pending, timeoutSeconds: 5.0)
      let (_, okResp) = try await loopbackSession.data(from: validComps.url!)
      XCTAssertEqual((okResp as? HTTPURLResponse)?.statusCode, 200)

      let result = try await loginTask
      XCTAssertEqual(result.account, OutpostDriveAccountKey(instanceUrl: server.baseURLString, userId: "usr-alice"))
      XCTAssertEqual(result.familyId, "fam-\(family.rawValue)")
      XCTAssertEqual(result.capabilities.capabilities, ["drive_oauth", "drive_recursive_list"])

      // Verify token exchange request headers and form fields.
      let (headers, form, capsAuth, capsProto) = capture.lock.withLock {
        (capture.headers, capture.form, capture.capsAuthHeader, capture.capsProtocolHeader)
      }

      XCTAssertEqual(headers.first(where: { $0.key.lowercased() == "x-outpost-drive-protocol" })?.value, "1")
      XCTAssertEqual(form["grant_type"], "authorization_code")
      XCTAssertEqual(form["client_id"], "outpost-drive")
      XCTAssertEqual(form["code"], "auth-code-123")
      XCTAssertEqual(form["redirect_uri"], pending.redirectURI)
      XCTAssertEqual(form["drive_protocol_revision"], "1")
      XCTAssertEqual(form["device_platform"], "macos")
      XCTAssertEqual(form["device_name"], "Andrew's Mac")
      XCTAssertEqual(form["app_version"], "0.2.0")
      XCTAssertNotNil(form["code_verifier"])
      XCTAssertEqual(capsAuth, "Bearer acc-drive-\(family.rawValue)")
      XCTAssertEqual(capsProto, "1")

      // Verify credentials and sign-in marker persisted.
      if case .ok(let stored) = authStore.readCredentials() {
        XCTAssertEqual(stored.accessToken, "acc-drive-\(family.rawValue)")
        XCTAssertEqual(stored.refreshToken, "ref-drive-\(family.rawValue)")
        XCTAssertEqual(stored.familyId, "fam-\(family.rawValue)")
      } else {
        XCTFail("Expected saved credentials")
      }
      let marker = authStore.getSignInMarker()
      XCTAssertTrue(marker.signedIn)
      XCTAssertEqual(marker.userId, "usr-alice")
    }
  }

  func testNoBrowserCallbackURLStdinAndExpectedUserIDMismatchRevokesToken() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeAuthStore(layout: layout, credStorage: credStorage)
    let caStore = OutpostDriveCustomCAStore(layout: layout)
    let controlStore = ControlStateStore(layout: layout)

    final class RevokeCapture: @unchecked Sendable {
      let lock = NSLock()
      var tokens: [String] = []
    }
    let revokeCapture = RevokeCapture()

    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "POST", req.target == "/api/v1/oauth/token" {
        return .json(status: 200, object: [
          "access_token": "acc-bob",
          "refresh_token": "ref-bob",
          "expires_in": 3600,
          "token_type": "Bearer",
          "scope": "drive:read drive:write offline_access",
          "family_id": "fam-bob",
        ])
      }
      if req.method == "GET", req.target == "/api/v1/me/capabilities" {
        return .json(status: 200, object: [
          "user_id": "usr-bob",
          "capabilities": ["drive_oauth"],
        ])
      }
      if req.method == "POST", req.target == "/api/v1/oauth/revoke" {
        let fields = req.formFields()
        if let tok = fields["token"] {
          revokeCapture.lock.lock()
          revokeCapture.tokens.append(tok)
          revokeCapture.lock.unlock()
        }
        return .simple(status: 200)
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let opener = RecordingDriveURLOpener()
    let service = DriveOAuthService(
      authStore: authStore,
      customCAStore: caStore,
      controlStateStore: controlStore,
      urlOpener: opener
    )

    // --no-browser + --user-id mismatch -> must NOT launch browser, must reject & revoke minted token!
    let mismatchOptions = DriveOAuthLoginOptions(
      instanceUrl: server.baseURLString,
      loopback: .ipv4,
      noBrowser: true,
      expectedUserId: "usr-alice"
    )
    let pendingMismatch = try await service.startLogin(options: mismatchOptions)
    defer { pendingMismatch.cancel() }
    XCTAssertTrue(opener.openedURLs.isEmpty, "--no-browser must never launch browser")

    let pastedURL = "\(pendingMismatch.redirectURI)?code=headless-code&state=\(pendingMismatch.state)"
    do {
      _ = try await service.completeLogin(pendingMismatch, callbackURLString: pastedURL)
      XCTFail("Expected userIdMismatch error")
    } catch let error as DriveOAuthError {
      XCTAssertEqual(error, .userIdMismatch(expected: "usr-alice", actual: "usr-bob"))
    }
    XCTAssertEqual(authStore.readCredentials(), .empty)
    let capturedRevoked = revokeCapture.lock.withLock { revokeCapture.tokens }
    XCTAssertEqual(capturedRevoked, ["ref-bob"])

    // Now test matching --user-id succeeds via --callback-url-stdin.
    let matchingOptions = DriveOAuthLoginOptions(
      instanceUrl: server.baseURLString,
      loopback: .ipv4,
      noBrowser: true,
      expectedUserId: "usr-bob"
    )
    let pendingMatch = try await service.startLogin(options: matchingOptions)
    defer { pendingMatch.cancel() }
    let pastedMatchURL = "\(pendingMatch.redirectURI)?code=headless-code-2&state=\(pendingMatch.state)"
    let result = try await service.completeLogin(pendingMatch, callbackURLString: pastedMatchURL)
    XCTAssertEqual(result.account.userId, "usr-bob")
  }

  func testOAuthAppTooOld426RecordsCompatibilityWithoutWiping() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeAuthStore(layout: layout, credStorage: credStorage)
    let caStore = OutpostDriveCustomCAStore(layout: layout)
    let controlStore = ControlStateStore(layout: layout)

    let server = try CoreTestHTTPServer(ipv6: false) { req in
      if req.method == "POST", req.target == "/api/v1/oauth/token" {
        return .json(status: 426, object: [
          "error": "app_too_old",
          "min_drive_protocol_revision": 3,
          "message": "Upgrade Outpost Drive to continue.",
        ])
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let service = DriveOAuthService(
      authStore: authStore,
      customCAStore: caStore,
      controlStateStore: controlStore,
      urlOpener: RecordingDriveURLOpener()
    )

    let pending = try await service.startLogin(
      options: DriveOAuthLoginOptions(instanceUrl: server.baseURLString, noBrowser: true)
    )
    defer { pending.cancel() }

    do {
      _ = try await service.completeLogin(
        pending,
        callbackURLString: "\(pending.redirectURI)?code=c1&state=\(pending.state)"
      )
      XCTFail("Expected appTooOld error")
    } catch let error as DriveOAuthError {
      XCTAssertEqual(error, .appTooOld(minProtocolRevision: 3, message: "Upgrade Outpost Drive to continue."))
    }

    let compat = controlStore.load()?.compatibilityState
    XCTAssertEqual(compat?.status, .appTooOld)
    XCTAssertEqual(compat?.serverMinProtocolRevision, 3)
  }

  private func makeAuthStore(
    layout: OutpostDriveAppGroupLayout,
    credStorage: CredentialStorage
  ) -> OutpostAuthStoreCore {
    let authDir = layout.authStoreDirectoryURL
    return OutpostAuthStoreCore(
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
  }
}
