import Foundation
import Security
import XCTest

@testable import OutpostAuthStoreCore
@testable import OutpostFileProviderCore
@testable import OutpostTusCore

private final class ProfileTestCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var state: CredentialReadResult = .empty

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

private final class ProfileRecordingAuthHttp: AuthHttpClient, @unchecked Sendable {
  struct Request: Sendable {
    let url: URL
    let headers: [String: String]
    let formFields: [(String, String)]
  }

  private let lock = NSLock()
  private var requests: [Request] = []
  private var handler: @Sendable (Request) throws -> AuthHttpResponse

  init(_ handler: @escaping @Sendable (Request) throws -> AuthHttpResponse) {
    self.handler = handler
  }

  func recorded() -> [Request] {
    lock.lock()
    defer { lock.unlock() }
    return requests
  }

  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    let req = Request(url: url, headers: headers, formFields: formFields)
    lock.lock()
    requests.append(req)
    let h = handler
    lock.unlock()
    return try h(req)
  }
}

private final class ProfileRecordingFPHttp: FileProviderHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private var requests: [FileProviderHttpRequest] = []
  private var handler: @Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse

  init(_ handler: @escaping @Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse) {
    self.handler = handler
  }

  func recorded() -> [FileProviderHttpRequest] {
    lock.lock()
    defer { lock.unlock() }
    return requests
  }

  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    lock.lock()
    requests.append(request)
    let h = handler
    lock.unlock()
    return try h(request)
  }

  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL
  ) throws -> FileProviderDownloadResponse {
    lock.lock()
    requests.append(request)
    lock.unlock()
    return FileProviderDownloadResponse(statusCode: 200, headers: [:], fileURL: destinationURL)
  }

  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL
  ) throws -> FileProviderHttpResponse {
    lock.lock()
    requests.append(request)
    let h = handler
    lock.unlock()
    return try h(request)
  }
}

final class FileProviderDriveProfileTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-fp-drive-profile-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  func testDriveProfileBaseHeadersAndTokenRefreshNeverSendMobileProtocolHeader() throws {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let authHttp = ProfileRecordingAuthHttp { _ in
      AuthHttpResponse(
        statusCode: 200,
        body: Data(#"{"access_token":"at_fresh_drive","refresh_token":"rt_fresh_drive","expires_in":900,"family_id":"fam_drive"}"#.utf8)
      )
    }

    let authDir = tempDir.appendingPathComponent("drive-auth", isDirectory: true)
    let authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: ProfileTestCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      httpClient: authHttp,
      clock: { now },
      generateAttemptId: { "attempt-fp-drive-1" }
    )
    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: "https://outpost.example.com",
        clientId: "outpost-drive",
        familyId: "fam_drive",
        refreshToken: "rt_old",
        accessToken: "at_expired",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(now.addingTimeInterval(-60))
      ),
      userId: "usr_alice"
    )

    let fpHttp = ProfileRecordingFPHttp { _ in
      FileProviderHttpResponse(
        statusCode: 200,
        headers: ["X-Outpost-Latest-Seq": "42"],
        body: Data(#"{"items":[],"next_cursor":null,"has_more":false}"#.utf8)
      )
    }

    let service = FileProviderService(
      authStore: authStore,
      httpClient: fpHttp,
      stateStore: FileProviderStateStore(rootDirectoryURL: tempDir.appendingPathComponent("fp-state")),
      protocolRevision: 3,
      clock: { now }
    )
    XCTAssertEqual(service.profile, .drive)

    let page = try service.enumerateItems(parentIdentifier: FileProviderConstants.rootIdentifier)
    XCTAssertEqual(page.latestSeq, 42)

    // Verify token refresh used outpost-drive + X-Outpost-Drive-Protocol + drive_protocol_revision + macos.
    let authReq = try XCTUnwrap(authHttp.recorded().first)
    XCTAssertEqual(authReq.headers["X-Outpost-Drive-Protocol"], "3")
    XCTAssertNil(authReq.headers["X-Outpost-Mobile-Protocol"])
    let form = Dictionary(uniqueKeysWithValues: authReq.formFields)
    XCTAssertEqual(form["client_id"], "outpost-drive")
    XCTAssertEqual(form["drive_protocol_revision"], "3")
    XCTAssertEqual(form["device_platform"], "macos")

    // Verify Drive API call used X-Outpost-Drive-Protocol and NEVER X-Outpost-Mobile-Protocol.
    let apiReq = try XCTUnwrap(fpHttp.recorded().first)
    XCTAssertEqual(apiReq.headers["Authorization"], "Bearer at_fresh_drive")
    XCTAssertEqual(apiReq.headers["X-Outpost-Drive-Protocol"], "3")
    XCTAssertNil(apiReq.headers["X-Outpost-Mobile-Protocol"])
  }

  func testDefaultLocalDeviceNameUsesMacFallbackInDriveModeAndIOSFallbackInMobileMode() {
    XCTAssertEqual(
      FileProviderService.defaultLocalDeviceName(profile: .mobile, hostName: "   "),
      "iOS Device"
    )
    XCTAssertEqual(
      FileProviderService.defaultLocalDeviceName(profile: .drive, hostName: "   "),
      "Mac"
    )
    XCTAssertNotEqual(
      FileProviderService.defaultLocalDeviceName(profile: .drive, hostName: ""),
      "iOS Device"
    )
    XCTAssertEqual(
      FileProviderService.defaultLocalDeviceName(profile: .drive, hostName: "Andrews-MacBook-Pro.local"),
      "Andrews-MacBook-Pro.local"
    )
  }

  func testFromBundleInDriveModeWiresCustomCASessionFactoryAndStreamingTusUploader() throws {
    let pem = try Self.generateSingleCertPEM(in: tempDir)
    let trustConfig = try OutpostTLSTrustConfiguration(pemString: pem)
    let factory = OutpostURLSessionFactory(trustConfiguration: trustConfig)

    let driveService = FileProviderService.fromBundle(
      .main,
      profile: .drive,
      sessionFactory: factory
    )

    XCTAssertEqual(driveService.profile, .drive)
    XCTAssertEqual(driveService.authStore.profile, .drive)
    let authHttp = try XCTUnwrap(driveService.authStore.httpClient as? URLSessionAuthHttpClient)
    XCTAssertEqual(authHttp.sessionFactory?.trustConfiguration, trustConfig)
    XCTAssertNotNil(driveService.authStore.appGroupProbeResult)

    let httpClient = try XCTUnwrap(driveService.httpClient as? URLSessionFileProviderHttpClient)
    XCTAssertEqual(httpClient.transferMode, .drive)
    XCTAssertEqual(httpClient.sessionFactory.trustConfiguration, trustConfig)
    XCTAssertEqual(
      httpClient.transferSessionConfiguration.timeoutIntervalForResource,
      OutpostURLSessionFactory.unboundedResourceTimeoutSeconds
    )

    // Must wire pure-Swift StreamingTusFileProviderUploader (never UnavailableFileProviderUploader)
    // sharing the same custom-CA sessionFactory and X-Outpost-Drive-Protocol header.
    let tusUploader = try XCTUnwrap(driveService.backgroundUploader as? StreamingTusFileProviderUploader)
    XCTAssertEqual(tusUploader.protocolHeaderName, "X-Outpost-Drive-Protocol")
    XCTAssertEqual(tusUploader.sessionFactory.trustConfiguration, trustConfig)

    // Mobile default fromBundle preserves .mobile behavior unchanged.
    let mobileService = FileProviderService.fromBundle(.main)
    XCTAssertEqual(mobileService.profile, .mobile)
    XCTAssertEqual(mobileService.authStore.profile, .mobile)
    let mobileClient = try XCTUnwrap(mobileService.httpClient as? URLSessionFileProviderHttpClient)
    XCTAssertEqual(mobileClient.transferMode, .mobile)
    XCTAssertTrue(mobileService.backgroundUploader is UnavailableFileProviderUploader)
  }

  func testDriveProfilePreservesPendingMutationsAndConflictsAcrossLockRevocationAndSecond401AndSurfacesConfigurationError() throws {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let authDir = tempDir.appendingPathComponent("lock-preserve-auth", isDirectory: true)
    let fpStateDir = tempDir.appendingPathComponent("lock-preserve-state", isDirectory: true)
    let conflictDir = tempDir.appendingPathComponent("lock-preserve-conflicts", isDirectory: true)

    let stateStore = FileProviderStateStore(rootDirectoryURL: fpStateDir)
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: conflictDir)

    let localFile = tempDir.appendingPathComponent("unsent.md")
    try Data("unsent draft".utf8).write(to: localFile)
    let pendingFolder = try stateStore.enqueuePendingMutation(
      mutationId: "mut_folder_1",
      kind: .folderCreate,
      itemId: "\(FileProviderConstants.pendingItemPrefix)mut_folder_1",
      isFolder: true,
      parentId: nil,
      destinationId: nil,
      name: "OfflineFolder",
      previousName: nil,
      mimeType: nil,
      baseWriteETag: nil,
      sourceFileURL: nil,
      idempotencyKey: "key-folder-1",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      now: now
    )
    let pendingFile = try stateStore.enqueuePendingMutation(
      mutationId: "mut_file_1",
      kind: .fileCreate,
      itemId: "\(FileProviderConstants.pendingItemPrefix)mut_file_1",
      isFolder: false,
      parentId: pendingFolder.itemId,
      destinationId: nil,
      name: "unsent.md",
      previousName: nil,
      mimeType: "text/markdown",
      baseWriteETag: nil,
      sourceFileURL: localFile,
      idempotencyKey: "key-file-1",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      now: now
    )
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cf_keep_1",
        instanceUrl: "https://outpost.example.com",
        userId: "usr_alice",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_1",
        itemKind: .file,
        itemName: "notes.md",
        idempotencyKey: "cf-key-1",
        createdAt: OutpostAuthStoreCore.formatISO8601(now),
        localSourceURL: localFile,
        localModifiedAt: OutpostAuthStoreCore.formatISO8601(now)
      )
    )

    // 1. Refresh succeeds, then API returns a second 401 -> .drive MUST NOT clear state or conflicts.
    let okAuthHttp = ProfileRecordingAuthHttp { _ in
      AuthHttpResponse(
        statusCode: 200,
        body: Data(#"{"access_token":"at_2","refresh_token":"rt_2","expires_in":900,"family_id":"fam_1"}"#.utf8)
      )
    }
    let authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: ProfileTestCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      httpClient: okAuthHttp,
      clock: { now }
    )
    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: "https://outpost.example.com",
        clientId: "outpost-drive",
        familyId: "fam_1",
        refreshToken: "rt_1",
        accessToken: "at_1",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(now.addingTimeInterval(900))
      ),
      userId: "usr_alice"
    )
    let always401Http = ProfileRecordingFPHttp { _ in
      FileProviderHttpResponse(statusCode: 401, headers: [:], body: Data())
    }
    let service = FileProviderService(
      authStore: authStore,
      httpClient: always401Http,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      clock: { now }
    )
    XCTAssertThrowsError(try service.enumerateItems(parentIdentifier: FileProviderConstants.rootIdentifier)) { error in
      XCTAssertEqual(error as? FileProviderError, .notAuthenticated)
    }
    XCTAssertEqual(stateStore.listPendingMutations().count, 2)
    XCTAssertEqual(conflictStore.listConflictEnvelopes().count, 1)

    // 2. After a `lock` revocation clears credentials/marker, fetchItem & enumerateItems on pending
    //    local items throw .notAuthenticated WITHOUT deleting pending mutations or conflicts.
    let lockAuthStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: ProfileTestCredentialStorage(
        .ok(
          AuthCredentialRecord(
            instanceUrl: "https://outpost.example.com",
            clientId: "outpost-drive",
            familyId: "fam_1",
            refreshToken: "rt_dead",
            accessToken: "at_expired",
            accessExpiresAt: OutpostAuthStoreCore.formatISO8601(now.addingTimeInterval(-60))
          )
        )
      ),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      httpClient: ProfileRecordingAuthHttp { _ in
        AuthHttpResponse(statusCode: 400, body: Data(#"{"error":"invalid_grant","revocation_action":"lock"}"#.utf8))
      },
      clock: { now }
    )
    XCTAssertEqual(lockAuthStore.refresh(), .revoked(action: .lock))
    let lockedService = FileProviderService(
      authStore: lockAuthStore,
      httpClient: always401Http,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      clock: { now }
    )
    XCTAssertThrowsError(try lockedService.fetchItem(identifier: pendingFile.itemId)) { error in
      XCTAssertEqual(error as? FileProviderError, .notAuthenticated)
    }
    XCTAssertThrowsError(try lockedService.enumerateItems(parentIdentifier: pendingFolder.itemId)) { error in
      XCTAssertEqual(error as? FileProviderError, .notAuthenticated)
    }
    XCTAssertEqual(stateStore.listPendingMutations().count, 2)
    XCTAssertEqual(conflictStore.listConflictEnvelopes().count, 1)

    // 3. Keychain missing entitlement / App Group failure surfaces typed FileProviderError.configurationError
    //    (not generic localIOError).
    let cfgDir = tempDir.appendingPathComponent("cfg-err", isDirectory: true)
    let cfgStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: cfgDir),
      credentialStorage: ProfileTestCredentialStorage(
        .configurationError(code: "keychain_missing_entitlement", message: "missing -34018")
      ),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: cfgDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: cfgDir),
      clock: { now }
    )
    try FileSignInMarkerStorage(directoryURL: cfgDir).write(
      SignInMarker(signedIn: true, instanceUrl: "https://outpost.example.com", familyId: "fam_1")
    )
    let cfgService = FileProviderService(
      authStore: cfgStore,
      httpClient: always401Http,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      clock: { now }
    )
    XCTAssertThrowsError(try cfgService.enumerateItems(parentIdentifier: FileProviderConstants.rootIdentifier)) { error in
      XCTAssertEqual(error as? FileProviderError, .configurationError("missing -34018"))
    }
  }

  private static func generateSingleCertPEM(in directory: URL) throws -> String {
    let keyURL = directory.appendingPathComponent("from-bundle-key.pem")
    let certURL = directory.appendingPathComponent("from-bundle-cert.pem")
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    p.arguments = [
      "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-subj", "/CN=OutpostFromBundleTestCA",
      "-keyout", keyURL.path, "-out", certURL.path,
      "-days", "7", "-sha256",
    ]
    p.standardOutput = Pipe()
    p.standardError = Pipe()
    try p.run()
    p.waitUntilExit()
    guard p.terminationStatus == 0 else {
      throw NSError(domain: "FileProviderDriveProfileTests", code: Int(p.terminationStatus))
    }
    return try String(contentsOf: certURL, encoding: .utf8)
  }
}
