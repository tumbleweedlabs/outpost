import Foundation
import UniformTypeIdentifiers
import XCTest

@testable import OutpostAuthStoreCore
@testable import OutpostFileProviderCore
@testable import OutpostTusCore

// MARK: - Test Doubles

private final class InMemoryCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var record: AuthCredentialRecord?

  init(initial: AuthCredentialRecord? = nil) {
    self.record = initial
  }

  func read() -> CredentialReadResult {
    lock.lock()
    defer { lock.unlock() }
    guard let record else { return .empty }
    return .ok(record)
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.lock()
    defer { lock.unlock() }
    self.record = record
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    self.record = nil
  }
}

private final class InMemorySignInMarkerStorage: SignInMarkerStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var marker: SignInMarker

  init(initial: SignInMarker = .signedOut) {
    self.marker = initial
  }

  func read() -> SignInMarker {
    lock.lock()
    defer { lock.unlock() }
    return marker
  }

  func write(_ marker: SignInMarker) throws {
    lock.lock()
    defer { lock.unlock() }
    self.marker = marker
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    self.marker = .signedOut
  }
}

private final class InMemoryInstallMarkerStorage: InstallMarkerStorage, @unchecked Sendable {
  private var installed = true
  func exists() -> Bool { installed }
  func write() throws { installed = true }
}

private final class InMemorySharedMetadataStorage: SharedMetadataStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var capabilities: SharedCapabilitiesMetadata?
  private var appLock: SharedAppLockMetadata = .disabled
  private var folders: SharedDriveFolderSnapshot?

  init(capabilities: SharedCapabilitiesMetadata? = nil) {
    self.capabilities = capabilities
  }

  func readCapabilities() -> SharedCapabilitiesMetadata? {
    lock.lock()
    defer { lock.unlock() }
    return capabilities
  }

  func writeCapabilities(_ metadata: SharedCapabilitiesMetadata) throws {
    lock.lock()
    defer { lock.unlock() }
    self.capabilities = metadata
  }

  func readAppLock() -> SharedAppLockMetadata {
    lock.lock()
    defer { lock.unlock() }
    return appLock
  }

  func writeAppLock(_ metadata: SharedAppLockMetadata) throws {
    lock.lock()
    defer { lock.unlock() }
    self.appLock = metadata
  }

  func readDriveFolderSnapshot() -> SharedDriveFolderSnapshot? {
    lock.lock()
    defer { lock.unlock() }
    return folders
  }

  func writeDriveFolderSnapshot(_ snapshot: SharedDriveFolderSnapshot) throws {
    lock.lock()
    defer { lock.unlock() }
    self.folders = snapshot
  }

  func clearShareHandoff() throws {}

  func clearAll() throws {
    lock.lock()
    defer { lock.unlock() }
    capabilities = nil
    appLock = .disabled
    folders = nil
  }
}

private final class NoOpAuthLock: AuthLock, @unchecked Sendable {
  func withLock<T>(_ body: () throws -> T) throws -> T {
    try body()
  }

  func withLock<T>(timeout: TimeInterval?, _ body: () throws -> T) throws -> T {
    try body()
  }
}

private final class StubAuthHttpClient: AuthHttpClient, @unchecked Sendable {
  private let handler: @Sendable (URL, [String: String], [(String, String)]) throws -> AuthHttpResponse

  init(handler: @escaping @Sendable (URL, [String: String], [(String, String)]) throws -> AuthHttpResponse) {
    self.handler = handler
  }

  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    try handler(url, headers, formFields)
  }
}

private final class RecordingHttpClient: FileProviderHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  var sendRequests: [FileProviderHttpRequest] = []
  var downloadRequests: [FileProviderHttpRequest] = []
  var uploadRequests: [(request: FileProviderHttpRequest, uploadedData: Data)] = []

  var onSend: (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)?
  var onDownload: (@Sendable (FileProviderHttpRequest, URL) throws -> FileProviderDownloadResponse)?
  var onUpload: (@Sendable (FileProviderHttpRequest, URL) throws -> FileProviderHttpResponse)?

  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    lock.lock()
    sendRequests.append(request)
    let handler = onSend
    lock.unlock()
    guard let handler else {
      throw URLError(.notConnectedToInternet)
    }
    return try handler(request)
  }

  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL
  ) throws -> FileProviderDownloadResponse {
    lock.lock()
    downloadRequests.append(request)
    let handler = onDownload
    lock.unlock()
    guard let handler else {
      throw URLError(.notConnectedToInternet)
    }
    return try handler(request, destinationURL)
  }

  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL
  ) throws -> FileProviderHttpResponse {
    let data = (try? Data(contentsOf: fileURL)) ?? Data()
    lock.lock()
    uploadRequests.append((request, data))
    let handler = onUpload
    lock.unlock()
    guard let handler else {
      throw URLError(.notConnectedToInternet)
    }
    return try handler(request, fileURL)
  }
}

private final class RecordingBackgroundUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  private let lock = NSLock()
  var requests: [FileProviderTusUploadRequest] = []
  var handler: (@Sendable (FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome)?

  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    lock.lock()
    requests.append(request)
    let current = handler
    lock.unlock()
    guard let current else {
      return .scheduled(transferId: request.transferId)
    }
    return try current(request)
  }
}

private final class LockedBox<T>: @unchecked Sendable {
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

  func get() -> T {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
}

private final class FakeClock: @unchecked Sendable {
  private let lock = NSLock()
  private var current: Date
  var sleepLog: [TimeInterval] = []

  init(start: Date = Date(timeIntervalSince1970: 1_750_000_000)) {
    self.current = start
  }

  func now() -> Date {
    lock.lock()
    defer { lock.unlock() }
    return current
  }

  func advance(by seconds: TimeInterval) {
    lock.lock()
    defer { lock.unlock() }
    sleepLog.append(seconds)
    current = current.addingTimeInterval(seconds)
  }
}

// MARK: - Tests

final class OutpostFileProviderCoreTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-fp-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func makeHarness(
    signedIn: Bool = true,
    capabilities: [String]? = ["drive_write_etag", "drive_mutation_preconditions"],
    capabilitiesInstanceUrl: String = "https://outpost.example.com",
    instanceUrl: String = "https://outpost.example.com",
    userId: String? = "usr_alice",
    accessToken: String = "tok_valid",
    accessExpiresInSeconds: TimeInterval = 3600,
    simpleUploadThresholdBytes: Int64 = FileProviderConstants.simpleUploadThresholdBytes,
    localDeviceName: String = "iPhone 16 Pro",
    authHttpHandler: (@Sendable (URL, [String: String], [(String, String)]) throws -> AuthHttpResponse)? = nil,
    onParentRefreshNeeded: (@Sendable (String?) -> Void)? = nil
  ) -> (
    service: FileProviderService,
    authStore: OutpostAuthStoreCore,
    http: RecordingHttpClient,
    stateStore: FileProviderStateStore,
    conflictStore: FileProviderConflictHandoffStore,
    tus: RecordingBackgroundUploader,
    clock: FakeClock
  ) {
    let clock = FakeClock()
    let record: AuthCredentialRecord? = signedIn
      ? AuthCredentialRecord(
          instanceUrl: instanceUrl,
          clientId: "outpost-mobile",
          familyId: "fam_1",
          refreshToken: "ref_1",
          accessToken: accessToken,
          accessExpiresAt: OutpostAuthStoreCore.formatISO8601(
            clock.now().addingTimeInterval(accessExpiresInSeconds)
          ),
          pendingAttemptId: nil
        )
      : nil
    let marker: SignInMarker = signedIn
      ? SignInMarker(
          signedIn: true,
          instanceUrl: instanceUrl,
          familyId: "fam_1",
          userId: userId,
          updatedAt: OutpostAuthStoreCore.formatISO8601(clock.now())
        )
      : .signedOut
    let sharedCaps: SharedCapabilitiesMetadata? = capabilities.map {
      SharedCapabilitiesMetadata(
        instanceUrl: capabilitiesInstanceUrl,
        capabilities: $0,
        serverVersion: $0.contains("drive_mutation_preconditions")
          ? "1.1.0"
          : ($0.contains("drive_write_etag") ? "1.0.5" : "1.0.4"),
        updatedAt: OutpostAuthStoreCore.formatISO8601(clock.now())
      )
    }

    let authStore = OutpostAuthStoreCore(
      lock: NoOpAuthLock(),
      credentialStorage: InMemoryCredentialStorage(initial: record),
      signInMarkerStorage: InMemorySignInMarkerStorage(initial: marker),
      installMarkerStorage: InMemoryInstallMarkerStorage(),
      sharedMetadataStorage: InMemorySharedMetadataStorage(capabilities: sharedCaps),
      httpClient: StubAuthHttpClient(handler: authHttpHandler ?? { _, _, _ in
        AuthHttpResponse(statusCode: 400, body: Data("{\"error\":\"invalid_grant\"}".utf8))
      }),
      clock: { clock.now() }
    )
    let http = RecordingHttpClient()
    let stateStore = FileProviderStateStore(
      rootDirectoryURL: tempDir.appendingPathComponent("fp-state", isDirectory: true)
    )
    let conflictStore = FileProviderConflictHandoffStore(
      rootDirectoryURL: tempDir.appendingPathComponent(
        FileProviderConstants.conflictHandoffDirectoryName,
        isDirectory: true
      )
    )
    let tus = RecordingBackgroundUploader()
    let service = FileProviderService(
      authStore: authStore,
      httpClient: http,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      backgroundUploader: tus,
      simpleUploadThresholdBytes: simpleUploadThresholdBytes,
      localDeviceName: { localDeviceName },
      clock: { clock.now() },
      sleep: { clock.advance(by: $0) },
      onParentRefreshNeeded: onParentRefreshNeeded
    )
    return (service, authStore, http, stateStore, conflictStore, tus, clock)
  }

  private func writeTempFile(_ name: String, contents: Data) throws -> URL {
    let url = tempDir.appendingPathComponent(name, isDirectory: false)
    try contents.write(to: url)
    return url
  }

  // MARK: - 1. Auth, Sign-Out & Read-Only Capability Gate (ADR-0037)

  func testSignedOutReturnsNotAuthenticatedAndWipesState() throws {
    let h = makeHarness(signedIn: false)
    h.stateStore.saveWriteETag("\"stale-etag\"", for: "itm_1")
    XCTAssertNotNil(h.stateStore.writeETag(for: "itm_1"))

    XCTAssertThrowsError(try h.service.enumerateItems(parentIdentifier: FileProviderConstants.rootIdentifier)) { error in
      XCTAssertEqual(error as? FileProviderError, .notAuthenticated)
    }
    XCTAssertThrowsError(try h.service.fetchItem(identifier: "itm_1")) { error in
      XCTAssertEqual(error as? FileProviderError, .notAuthenticated)
    }
    XCTAssertNil(h.stateStore.writeETag(for: "itm_1"))
  }

  func testRevokedTokenOn401ClearsStateAndReturnsNotAuthenticated() throws {
    let h = makeHarness(
      signedIn: true,
      authHttpHandler: { _, _, _ in
        AuthHttpResponse(statusCode: 400, body: Data("{\"error\":\"invalid_grant\"}".utf8))
      }
    )
    h.stateStore.saveWriteETag("\"v1\"", for: "itm_revoked")
    h.http.onSend = { _ in
      FileProviderHttpResponse(statusCode: 401, body: Data("{\"code\":\"unauthenticated\"}".utf8))
    }

    XCTAssertThrowsError(try h.service.fetchItem(identifier: "itm_revoked")) { error in
      XCTAssertEqual(error as? FileProviderError, .notAuthenticated)
    }
    XCTAssertNil(h.stateStore.writeETag(for: "itm_revoked"))
    XCTAssertFalse(h.authStore.getSignInMarker().signedIn)
  }

  func testOlderServerWithoutDriveWriteETagIsStrictlyReadOnly() throws {
    let h = makeHarness(signedIn: true, capabilities: ["scratchpad_append"])
    XCTAssertFalse(h.service.isWriteEnabled())

    let root = try h.service.fetchItem(identifier: FileProviderConstants.rootIdentifier)
    XCTAssertEqual(root.capabilities, [.allowsReading, .allowsContentEnumerating])

    h.http.onSend = { _ in
      let json = """
      {
        "items": [
          {"id":"itm_folder","name":"Docs","kind":"folder","size_bytes":0},
          {"id":"itm_file","name":"notes.md","kind":"file","size_bytes":42,"mime_type":"text/markdown","write_etag":"\\"w1\\""}
        ],
        "next_cursor": null,
        "has_more": false
      }
      """
      return FileProviderHttpResponse(statusCode: 200, body: Data(json.utf8))
    }

    let page = try h.service.enumerateItems(parentIdentifier: FileProviderConstants.rootIdentifier)
    XCTAssertEqual(page.items.count, 2)
    XCTAssertEqual(page.items[0].capabilities, [.allowsReading, .allowsContentEnumerating])
    XCTAssertEqual(page.items[1].capabilities, [.allowsReading])

    let localFile = try writeTempFile("new.txt", contents: Data("hello".utf8))
    XCTAssertThrowsError(
      try h.service.createItem(
        parentIdentifier: FileProviderConstants.rootIdentifier,
        filename: "new.txt",
        isFolder: false,
        contentsURL: localFile
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .readOnlyServer)
    }

    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_file",
        parentIdentifier: nil,
        filename: "renamed.md",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: nil,
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .readOnlyServer)
    }

    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_file")) { error in
      XCTAssertEqual(error as? FileProviderError, .readOnlyServer)
    }
  }

  func testCapabilitiesFromDifferentInstanceOriginKeepProviderReadOnly() {
    let h = makeHarness(
      signedIn: true,
      capabilities: ["drive_write_etag"],
      capabilitiesInstanceUrl: "https://other.example.com",
      instanceUrl: "https://outpost.example.com"
    )
    XCTAssertFalse(h.service.isWriteEnabled())
  }

  // MARK: - 2. Browse Folders & Streaming Download + Edit-in-Place (If-Match)

  func testBrowseRootAndSubfolderPopulatesReadWriteCapabilitiesAndPagination() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag"])
    XCTAssertTrue(h.service.isWriteEnabled())

    h.http.onSend = { request in
      let comps = URLComponents(url: request.url, resolvingAgainstBaseURL: false)
      let parentId = comps?.queryItems?.first(where: { $0.name == "parent_id" })?.value
      XCTAssertEqual(parentId, "itm_folder_1")
      XCTAssertEqual(request.headers["Authorization"], "Bearer tok_valid")
      XCTAssertEqual(request.headers["X-Outpost-Mobile-Protocol"], "1")
      let json = """
      {
        "items": [
          {
            "id": "itm_doc_1",
            "parent_id": "itm_folder_1",
            "name": "report.pdf",
            "kind": "file",
            "size_bytes": 1024,
            "modified_at": "2026-04-01T12:00:00Z",
            "mime_type": "application/pdf",
            "write_etag": "\\"etag-pdf-1\\""
          }
        ],
        "next_cursor": "cur_page_2",
        "has_more": true
      }
      """
      return FileProviderHttpResponse(
        statusCode: 200,
        headers: ["X-Outpost-Latest-Seq": "42"],
        body: Data(json.utf8)
      )
    }

    let page = try h.service.enumerateItems(parentIdentifier: "itm_folder_1")
    XCTAssertEqual(page.items.count, 1)
    XCTAssertEqual(page.nextCursor, "cur_page_2")
    XCTAssertTrue(page.hasMore)
    XCTAssertEqual(page.latestSeq, 42)
    let doc = page.items[0]
    XCTAssertEqual(doc.itemIdentifier, "itm_doc_1")
    XCTAssertEqual(doc.parentItemIdentifier, "itm_folder_1")
    XCTAssertEqual(doc.utTypeIdentifier, UTType.pdf.identifier)
    XCTAssertEqual(doc.writeETag, "\"etag-pdf-1\"")
    XCTAssertTrue(doc.capabilities.contains([.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsDeleting]))
    XCTAssertEqual(h.stateStore.writeETag(for: "itm_doc_1"), "\"etag-pdf-1\"")
  }

  func testDownloadCapturesXOutpostWriteETagAndEditInPlaceSendsIfMatch() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag"])

    h.http.onSend = { request in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_note_1")
      let json = """
      {
        "id": "itm_note_1",
        "parent_id": "itm_docs",
        "name": "draft.md",
        "kind": "file",
        "size_bytes": 11,
        "modified_at": "2026-04-01T12:00:00Z",
        "mime_type": "text/markdown"
      }
      """
      return FileProviderHttpResponse(statusCode: 200, body: Data(json.utf8))
    }

    h.http.onDownload = { request, destURL in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_note_1/download")
      try Data("hello world".utf8).write(to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: [
          "ETag": "\"content-hash-1\"",
          "X-Outpost-Write-ETag": "\"write-etag-v1\"",
        ],
        fileURL: destURL
      )
    }

    let downloadDest = tempDir.appendingPathComponent("downloaded-draft.md")
    let downloaded = try h.service.fetchContents(itemIdentifier: "itm_note_1", destinationURL: downloadDest)
    XCTAssertEqual(downloaded.writeETag, "\"write-etag-v1\"")
    XCTAssertEqual(downloaded.item.writeETag, "\"write-etag-v1\"")
    XCTAssertEqual(
      FileProviderItemMetadata.extractWriteETag(fromContentVersion: downloaded.item.contentVersion),
      "\"write-etag-v1\""
    )
    XCTAssertEqual(h.stateStore.writeETag(for: "itm_note_1"), "\"write-etag-v1\"")

    // Now edit in place (<= 5 MiB simple upload) using captured write ETag in If-Match.
    h.http.onUpload = { request, _ in
      let comps = URLComponents(url: request.url, resolvingAgainstBaseURL: false)
      XCTAssertEqual(comps?.path, "/api/v1/drive/items/upload")
      XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "name" })?.value, "draft.md")
      XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "parent_id" })?.value, "itm_docs")
      XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "collision" })?.value, "replace")
      XCTAssertEqual(request.headers["If-Match"], "\"write-etag-v1\"")
      XCTAssertEqual(request.headers["Content-Type"], "application/octet-stream")
      XCTAssertNotNil(request.headers["Idempotency-Key"])
      let json = """
      {
        "id": "itm_note_1",
        "parent_id": "itm_docs",
        "name": "draft.md",
        "kind": "file",
        "size_bytes": 15,
        "modified_at": "2026-04-01T12:05:00Z",
        "mime_type": "text/markdown",
        "write_etag": "\\"write-etag-v2\\"",
        "etag": "\\"write-etag-v2\\""
      }
      """
      return FileProviderHttpResponse(
        statusCode: 200,
        headers: ["ETag": "\"write-etag-v2\""],
        body: Data(json.utf8)
      )
    }

    let editedFile = try writeTempFile("edited-draft.md", contents: Data("updated content".utf8))
    let modified = try h.service.modifyItem(
      itemIdentifier: "itm_note_1",
      parentIdentifier: "itm_docs",
      filename: "draft.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: nil, // should pick up "\"write-etag-v1\"" from stateStore!
      contentsURL: editedFile,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertFalse(modified.queuedOffline)
    XCTAssertEqual(modified.item.writeETag, "\"write-etag-v2\"")
    XCTAssertEqual(h.stateStore.writeETag(for: "itm_note_1"), "\"write-etag-v2\"")
  }

  func testLargeFileExceeding5MiBRoutesThroughOutpostTus() throws {
    // Use a small threshold in test (1024 bytes) to exercise the >5 MiB OutpostTus seam without allocating 5 MiB.
    let h = makeHarness(
      signedIn: true,
      capabilities: ["drive_write_etag"],
      simpleUploadThresholdBytes: 1024
    )
    h.tus.handler = { req in
      XCTAssertEqual(req.ownerProcess, .fileProvider)
      XCTAssertEqual(req.collision, "keep_both")
      XCTAssertEqual(req.fileName, "video.mov")
      XCTAssertEqual(req.parentId, "itm_media")
      XCTAssertEqual(req.byteSize, 2048)
      return .completed(itemId: "itm_big_1", etag: "\"tus-etag-1\"")
    }
    h.http.onSend = { request in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_big_1")
      let json = """
      {"id":"itm_big_1","parent_id":"itm_media","name":"video.mov","kind":"file","size_bytes":2048,"write_etag":"\\"tus-etag-1\\""}
      """
      return FileProviderHttpResponse(statusCode: 200, body: Data(json.utf8))
    }

    let largeFile = try writeTempFile("video.mov", contents: Data(repeating: 0xAB, count: 2048))
    let created = try h.service.createItem(
      parentIdentifier: "itm_media",
      filename: "video.mov",
      isFolder: false,
      contentsURL: largeFile
    )
    XCTAssertEqual(created.item.itemIdentifier, "itm_big_1")
    XCTAssertEqual(created.item.writeETag, "\"tus-etag-1\"")
    XCTAssertEqual(h.tus.requests.count, 1)
    XCTAssertTrue(h.http.uploadRequests.isEmpty)
  }

  // MARK: - 3. Save/Copy, Create Folder, Rename, Move, Delete -> Trash & S3 202 Polling

  func testCreateFileUsesKeepBothAndCreateFolderPostsFolderEndpoint() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag"])

    h.http.onUpload = { request, _ in
      let comps = URLComponents(url: request.url, resolvingAgainstBaseURL: false)
      XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "collision" })?.value, "keep_both")
      XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "name" })?.value, "copy.txt")
      XCTAssertNil(request.headers["If-Match"])
      let json = """
      {"id":"itm_copy_1","name":"copy (2).txt","kind":"file","size_bytes":4,"etag":"\\"etag-copy\\""}
      """
      return FileProviderHttpResponse(statusCode: 201, headers: ["ETag": "\"etag-copy\""], body: Data(json.utf8))
    }

    let src = try writeTempFile("copy.txt", contents: Data("data".utf8))
    let createdFile = try h.service.createItem(
      parentIdentifier: FileProviderConstants.rootIdentifier,
      filename: "copy.txt",
      isFolder: false,
      contentsURL: src
    )
    XCTAssertEqual(createdFile.item.filename, "copy (2).txt")
    XCTAssertEqual(createdFile.item.itemIdentifier, "itm_copy_1")

    h.http.onSend = { request in
      XCTAssertEqual(request.method, "POST")
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/folders")
      let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
      XCTAssertEqual(body?["name"] as? String, "Projects")
      XCTAssertEqual(body?["parent_id"] as? String, "itm_work")
      let json = """
      {"id":"itm_projects","parent_id":"itm_work","name":"Projects","kind":"folder","size_bytes":0}
      """
      return FileProviderHttpResponse(statusCode: 201, body: Data(json.utf8))
    }

    let createdFolder = try h.service.createItem(
      parentIdentifier: "itm_work",
      filename: "Projects",
      isFolder: true,
      contentsURL: nil
    )
    XCTAssertTrue(createdFolder.item.isFolder)
    XCTAssertEqual(createdFolder.item.itemIdentifier, "itm_projects")
  }

  func testRenameMoveAndDeleteToTrashWithS3202BoundedPollingAndStillRunningOver20s() throws {
    let refreshSignals = LockedBox(0)
    let h = makeHarness(
      signedIn: true,
      capabilities: ["drive_write_etag"],
      onParentRefreshNeeded: { _ in
        refreshSignals.withValue { $0 += 1 }
      }
    )

    // 1. S3 Rename returns 202 -> polls 250ms, 500ms -> succeeds!
    let pollCount = LockedBox(0)
    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_1" {
        return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_rename_1\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_rename_1" {
        let count = pollCount.withValue { val -> Int in
          val += 1
          return val
        }
        let status = count < 3 ? "running" : "succeeded"
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_rename_1\",\"status\":\"\(status)\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_1" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_1\",\"name\":\"renamed.txt\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"e1\\\"\"}".utf8)
        )
      }
      XCTFail("Unexpected request: \(request.method) \(request.url)")
      return FileProviderHttpResponse(statusCode: 500)
    }

    let renamed = try h.service.modifyItem(
      itemIdentifier: "itm_1",
      parentIdentifier: nil,
      filename: "renamed.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: nil,
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertFalse(renamed.jobStillRunning)
    XCTAssertEqual(renamed.item.filename, "renamed.txt")
    XCTAssertEqual(h.clock.sleepLog, [0.25, 0.5])

    // 1b. Immediate Move online (POST /api/v1/drive/items/transfer operation=move)
    h.http.onSend = { request in
      XCTAssertEqual(request.method, "POST")
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/transfer")
      let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
      XCTAssertEqual(body?["operation"] as? String, "move")
      XCTAssertEqual(body?["destination_id"] as? String, "itm_dest_folder")
      XCTAssertEqual(body?["item_ids"] as? [String], ["itm_1"])
      return FileProviderHttpResponse(
        statusCode: 200,
        body: Data("{\"items\":[{\"id\":\"itm_1\",\"parent_id\":\"itm_dest_folder\",\"name\":\"renamed.txt\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"e1\\\"\"}]}".utf8)
      )
    }
    let moved = try h.service.modifyItem(
      itemIdentifier: "itm_1",
      parentIdentifier: "itm_dest_folder",
      filename: nil,
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: nil,
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertFalse(moved.jobStillRunning)
    XCTAssertEqual(moved.item.parentItemIdentifier, "itm_dest_folder")

    // 2. S3 Delete -> Move to Trash returns 202 and stays running past 20s ->
    // MUST treat as still-running + folder refresh rather than throwing an error!
    h.clock.sleepLog.removeAll()
    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"active_share_count\":0,\"affected_item_count\":0}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["item_ids"] as? [String], ["itm_1"])
        return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_trash_slow\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_trash_slow" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_trash_slow\",\"status\":\"running\"}".utf8))
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let deleteOutcome = try h.service.deleteItem(itemIdentifier: "itm_1")
    XCTAssertFalse(deleteOutcome.queuedOffline)
    XCTAssertTrue(deleteOutcome.jobStillRunning)
    XCTAssertGreaterThanOrEqual(h.clock.sleepLog.reduce(0, +), 20.0)
    XCTAssertEqual(Array(h.clock.sleepLog.prefix(3)), [0.25, 0.5, 1.0])
    XCTAssertEqual(refreshSignals.get(), 1)
  }

  // MARK: - 4. Delta Enumeration (/api/v1/sync/changes) & 410 sync_cursor_expired

  func testDeltaEnumerationMapsUpsertsDeletesAnd410SyncAnchorExpired() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag"])

    // Expired cursor (410 sync_cursor_expired) -> FileProviderError.syncAnchorExpired
    h.http.onSend = { request in
      XCTAssertEqual(request.url.path, "/api/v1/sync/changes")
      return FileProviderHttpResponse(
        statusCode: 410,
        body: Data("{\"status\":410,\"code\":\"sync_cursor_expired\",\"pruned_before_seq\":100,\"latest_seq\":120}".utf8)
      )
    }

    XCTAssertThrowsError(try h.service.enumerateChanges(since: FileProviderSyncAnchor(seq: 10))) { error in
      XCTAssertEqual(error as? FileProviderError, .syncAnchorExpired)
    }

    // Valid delta page with upsert + delete tombstones
    h.http.onSend = { request in
      if request.url.path == "/api/v1/sync/changes" {
        let json = """
        {
          "items": [
            {"seq":121,"pillar":"drive","resource_type":"item","resource_id":"itm_up","op":"upsert"},
            {"seq":122,"pillar":"drive","resource_type":"item","resource_id":"itm_del","op":"delete"}
          ],
          "latest_seq": 122,
          "has_more": false
        }
        """
        return FileProviderHttpResponse(statusCode: 200, body: Data(json.utf8))
      }
      if request.url.path == "/api/v1/drive/items/itm_up" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_up\",\"name\":\"fresh.txt\",\"kind\":\"file\",\"size_bytes\":9,\"write_etag\":\"\\\"e-up\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let page = try h.service.enumerateChanges(since: FileProviderSyncAnchor(seq: 120))
    XCTAssertEqual(page.updatedItems.map(\.itemIdentifier), ["itm_up"])
    XCTAssertEqual(page.deletedItemIdentifiers, ["itm_del"])
    XCTAssertEqual(page.nextAnchor, FileProviderSyncAnchor(seq: 122))
    XCTAssertFalse(page.hasMore)
  }

  func testDeltaEnumerationIgnoresNonItemDriveResourceTypes() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag"])
    h.stateStore.saveWriteETag("\"etag-live-folder\"", for: "itm_folder_live")

    let fetchedPaths = LockedBox<[String]>([])
    h.http.onSend = { request in
      fetchedPaths.withValue { $0.append(request.url.path) }
      if request.url.path == "/api/v1/sync/changes" {
        let json = """
        {
          "items": [
            {"seq":201,"pillar":"drive","resource_type":"folder_layout","resource_id":"itm_folder_live","op":"delete"},
            {"seq":202,"pillar":"drive","resource_type":"trash_item","resource_id":"itm_trashed","op":"upsert"},
            {"seq":203,"pillar":"drive","resource_type":"trash_item","resource_id":"itm_purged","op":"delete"},
            {"seq":204,"pillar":"drive","resource_type":"storage","resource_id":"ws_1","op":"upsert"},
            {"seq":205,"pillar":"drive","resource_type":"storage_usage","resource_id":"ws_1","op":"upsert"},
            {"seq":206,"pillar":"drive","resource_type":"item","resource_id":"itm_real_up","op":"upsert"},
            {"seq":207,"pillar":"drive","resource_type":"item","resource_id":"itm_real_del","op":"delete"}
          ],
          "latest_seq": 207,
          "has_more": false
        }
        """
        return FileProviderHttpResponse(statusCode: 200, body: Data(json.utf8))
      }
      if request.url.path == "/api/v1/drive/items/itm_real_up" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_real_up\",\"name\":\"real.txt\",\"kind\":\"file\",\"size_bytes\":4,\"write_etag\":\"\\\"e-real\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let page = try h.service.enumerateChanges(since: FileProviderSyncAnchor(seq: 200))
    XCTAssertEqual(page.updatedItems.map(\.itemIdentifier), ["itm_real_up"])
    XCTAssertEqual(page.deletedItemIdentifiers, ["itm_real_del"])
    XCTAssertEqual(page.nextAnchor, FileProviderSyncAnchor(seq: 207))
    // Live folder ETag must NOT be wiped by folder_layout delete, and non-item IDs must NOT be fetched.
    XCTAssertEqual(h.stateStore.writeETag(for: "itm_folder_live"), "\"etag-live-folder\"")
    XCTAssertEqual(fetchedPaths.get(), ["/api/v1/sync/changes", "/api/v1/drive/items/itm_real_up"])
  }

  // MARK: - 5. Best-Effort Thumbnails (202 Short Retry & Instant OS Fallback)

  func testThumbnailsRetry202TwiceAndFallbackInstantlyOn415And503() {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag"])

    // 1. Two 202s then 200 -> succeeds after 2 short retries.
    let attempts = LockedBox(0)
    h.http.onSend = { _ in
      let count = attempts.withValue { val -> Int in
        val += 1
        return val
      }
      if count <= 2 {
        return FileProviderHttpResponse(statusCode: 202, headers: ["Retry-After": "1"])
      }
      return FileProviderHttpResponse(statusCode: 200, body: Data([0x89, 0x50, 0x4E, 0x47]))
    }

    let bytes = h.service.fetchThumbnail(itemIdentifier: "itm_img")
    XCTAssertEqual(bytes, Data([0x89, 0x50, 0x4E, 0x47]))
    XCTAssertEqual(attempts.get(), 3)
    XCTAssertEqual(h.clock.sleepLog, [1.0, 1.0])

    // 2. 415 Unsupported -> instant nil fallback (zero sleep, 1 request).
    h.clock.sleepLog.removeAll()
    h.http.sendRequests.removeAll()
    h.http.onSend = { _ in FileProviderHttpResponse(statusCode: 415) }
    XCTAssertNil(h.service.fetchThumbnail(itemIdentifier: "itm_bin"))
    XCTAssertTrue(h.clock.sleepLog.isEmpty)
    XCTAssertEqual(h.http.sendRequests.count, 1)

    // 3. 503 Busy -> instant nil fallback (zero sleep, 1 request).
    h.http.sendRequests.removeAll()
    h.http.onSend = { _ in FileProviderHttpResponse(statusCode: 503) }
    XCTAssertNil(h.service.fetchThumbnail(itemIdentifier: "itm_busy"))
    XCTAssertTrue(h.clock.sleepLog.isEmpty)
    XCTAssertEqual(h.http.sendRequests.count, 1)
  }

  // MARK: - 6. Capability Fallbacks, Unified Offline Queue & First-Class Conflict Hand-Off (#1289)

  func testOlderServerWithoutDriveMutationPreconditionsRefusesOfflineStructuralMutations() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag"])
    XCTAssertTrue(h.service.isWriteEnabled())
    XCTAssertFalse(h.service.supportsMutationPreconditions())
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }

    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_1",
        parentIdentifier: nil,
        filename: "new.txt",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: nil,
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .offlineMutationNotSupported(operation: "rename items"))
      XCTAssertTrue(error.localizedDescription.lowercased().contains("offline"))
      XCTAssertTrue(error.localizedDescription.contains("1.1.0"))
    }

    XCTAssertThrowsError(
      try h.service.modifyItem(
        itemIdentifier: "itm_1",
        parentIdentifier: "itm_dest",
        filename: nil,
        parentChanged: true,
        filenameChanged: false,
        contentsChanged: false,
        baseWriteETag: nil,
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .offlineMutationNotSupported(operation: "move items"))
    }

    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_1")) { error in
      XCTAssertEqual(error as? FileProviderError, .offlineMutationNotSupported(operation: "delete items"))
    }

    // Structural failures on older servers must NEVER queue anything.
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)

    // Online structural mutations on older 1.0.5 server still succeed WITHOUT sending 1.1.0 precondition fields.
    h.stateStore.saveWriteETag("\"etag-1\"", for: "itm_1", name: "old.txt", parentId: "fld_1")
    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_1" {
        XCTAssertNil(request.headers["If-Match"], "Older server without drive_mutation_preconditions must not receive If-Match on rename")
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_1\",\"parent_id\":\"fld_1\",\"name\":\"new.txt\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-2\\\"\"}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/transfer" {
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertNil(body?["expected_write_etag"], "Older server without drive_mutation_preconditions must not receive expected_write_etag on move")
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"items\":[{\"id\":\"itm_1\",\"parent_id\":\"fld_2\",\"name\":\"new.txt\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-3\\\"\"}]}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let renamed = try h.service.modifyItem(
      itemIdentifier: "itm_1",
      parentIdentifier: nil,
      filename: "new.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(renamed.item.filename, "new.txt")

    let moved = try h.service.modifyItem(
      itemIdentifier: "itm_1",
      parentIdentifier: "fld_2",
      filename: nil,
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"etag-2\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertEqual(moved.item.parentItemIdentifier, "fld_2")
  }

  func testOfflineFileSaveQueuesDurablyAndOn412IdenticalBytesSucceedsWithoutDuplicating() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-v1\"", for: "itm_doc", name: "notes.md", parentId: "itm_folder")

    // Offline edit queues durably.
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }
    let localBytes = Data("same final content\n".utf8)
    let localFile = try writeTempFile("notes.md", contents: localBytes)
    let offlineOutcome = try h.service.modifyItem(
      itemIdentifier: "itm_doc",
      parentIdentifier: "itm_folder",
      filename: "notes.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: nil,
      contentsURL: localFile,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(offlineOutcome.queuedOffline)
    XCTAssertEqual(h.stateStore.listPendingSaves().count, 1)

    // Verify staged file is excluded from iCloud/device backup.
    let pending = h.stateStore.listPendingSaves()[0]
    let payloadURL = h.stateStore.pendingSavePayloadURL(id: pending.id)
    let values = try payloadURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(values.isExcludedFromBackup, true)

    // Reconnect: upload with If-Match returns 412 version_conflict, remote item omits content_sha256,
    // so provider falls back to downloading remote bytes and self-heals without duplicating!
    let uploadCount = LockedBox(0)
    h.http.onUpload = { request, _ in
      uploadCount.withValue { $0 += 1 }
      XCTAssertEqual(request.headers["If-Match"], "\"etag-v1\"")
      return FileProviderHttpResponse(
        statusCode: 412,
        body: Data("{\"status\":412,\"code\":\"version_conflict\",\"etag\":\"\\\"etag-v2\\\"\"}".utf8)
      )
    }
    h.http.onDownload = { request, destURL in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_doc/download")
      try localBytes.write(to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"etag-v2\""],
        fileURL: destURL
      )
    }
    h.http.onSend = { request in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_doc")
      return FileProviderHttpResponse(
        statusCode: 200,
        body: Data("{\"id\":\"itm_doc\",\"parent_id\":\"itm_folder\",\"name\":\"notes.md\",\"kind\":\"file\",\"size_bytes\":19,\"write_etag\":\"\\\"etag-v2\\\"\"}".utf8)
      )
    }

    let summary = h.service.replayPendingSaves(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(summary.succeededIds, [pending.id])
    XCTAssertTrue(summary.handedOffConflictIds.isEmpty)
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)
    XCTAssertEqual(uploadCount.get(), 1, "Must NOT upload a conflict copy when bytes are identical")
    XCTAssertTrue(h.stateStore.listPendingSaves().isEmpty)
    XCTAssertEqual(h.stateStore.writeETag(for: "itm_doc"), "\"etag-v2\"")
  }

  func testOn412MatchingContentSha256SelfHealsWithoutDownloadingRemoteBytes() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-v1\"", for: "itm_sha", name: "memo.md", parentId: "fld_notes")

    let localBytes = Data("identical edit from both devices\n".utf8)
    let localFile = try writeTempFile("memo.md", contents: localBytes)
    let expectedSha = try FileProviderByteComparator.sha256Hex(ofFileAt: localFile)

    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(
        statusCode: 412,
        body: Data("{\"status\":412,\"code\":\"version_conflict\",\"etag\":\"\\\"etag-v2\\\"\"}".utf8)
      )
    }
    h.http.onSend = { request in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_sha")
      let json = """
      {
        "id": "itm_sha",
        "parent_id": "fld_notes",
        "name": "memo.md",
        "kind": "file",
        "size_bytes": \(localBytes.count),
        "modified_at": "2026-12-23T10:05:00Z",
        "mime_type": "text/markdown",
        "write_etag": "\\"etag-v2\\"",
        "content_sha256": "\(expectedSha)",
        "last_modified_device_name": "ThinkPad X1",
        "last_modified_source": "drive"
      }
      """
      return FileProviderHttpResponse(statusCode: 200, body: Data(json.utf8))
    }
    h.http.onDownload = { _, _ in
      XCTFail("Must NOT download remote bytes when content_sha256 already matches local SHA-256")
      return FileProviderDownloadResponse(statusCode: 500)
    }

    let outcome = try h.service.modifyItem(
      itemIdentifier: "itm_sha",
      parentIdentifier: "fld_notes",
      filename: "memo.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-v1\"",
      contentsURL: localFile,
      temporaryDirectoryURL: tempDir
    )
    if case .matchedRemoteNoDuplicate(let item) = outcome.conflictResolution {
      XCTAssertEqual(item.writeETag, "\"etag-v2\"")
    } else {
      XCTFail("Expected matchedRemoteNoDuplicate, got \(String(describing: outcome.conflictResolution))")
    }
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)
    XCTAssertTrue(h.http.downloadRequests.isEmpty)
  }

  func testOfflineFileSaveOn412DivergedBytesHandsOffConflictEnvelopeInsteadOfKeepBothCopy() throws {
    let refreshedParents = LockedBox<[String?]>([])
    let h = makeHarness(
      signedIn: true,
      capabilities: ["drive_write_etag", "drive_mutation_preconditions"],
      localDeviceName: "Andrew's iPhone",
      onParentRefreshNeeded: { parent in
        refreshedParents.withValue { $0.append(parent) }
      }
    )
    h.stateStore.saveWriteETag("\"etag-v1\"", for: "itm_doc", name: "notes.md", parentId: "itm_folder")

    // Offline save
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }
    let localBytes = Data("my offline flight edits".utf8)
    let localFile = try writeTempFile("notes-offline.md", contents: localBytes)
    let queued = try h.service.modifyItem(
      itemIdentifier: "itm_doc",
      parentIdentifier: "itm_folder",
      filename: "notes.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: nil,
      contentsURL: localFile,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(queued.queuedOffline)
    let pendingId = h.stateStore.listPendingSaves()[0].id

    // Reconnect: 412 with genuinely diverged remote bytes -> MUST hand off conflict envelope
    // with timestamps & device attribution, and MUST NEVER upload a keep_both copy!
    let uploadCallCount = LockedBox(0)
    let serverBytes = Data("different server edits from desktop".utf8)
    let serverFileTmp = try writeTempFile("server-sha-calc.md", contents: serverBytes)
    let serverSha = try FileProviderByteComparator.sha256Hex(ofFileAt: serverFileTmp)

    h.http.onUpload = { request, _ in
      uploadCallCount.withValue { $0 += 1 }
      let comps = URLComponents(url: request.url, resolvingAgainstBaseURL: false)
      XCTAssertEqual(request.headers["If-Match"], "\"etag-v1\"")
      XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "collision" })?.value, "replace")
      return FileProviderHttpResponse(
        statusCode: 412,
        body: Data("{\"status\":412,\"code\":\"version_conflict\",\"etag\":\"\\\"etag-v2\\\"\"}".utf8)
      )
    }
    h.http.onSend = { request in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_doc")
      let json = """
      {
        "id": "itm_doc",
        "parent_id": "itm_folder",
        "name": "notes.md",
        "kind": "file",
        "path": "Work/notes.md",
        "size_bytes": \(serverBytes.count),
        "modified_at": "2026-12-23T09:59:00Z",
        "mime_type": "text/markdown",
        "write_etag": "\\"etag-v2\\"",
        "content_sha256": "\(serverSha)",
        "last_modified_device_name": "ThinkPad X1",
        "last_modified_source": "drive"
      }
      """
      return FileProviderHttpResponse(statusCode: 200, body: Data(json.utf8))
    }
    h.http.onDownload = { _, destURL in
      try serverBytes.write(to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"etag-v2\""],
        fileURL: destURL
      )
    }

    let summary = h.service.replayPendingSaves(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(summary.handedOffConflictIds, [pendingId])
    XCTAssertTrue(summary.succeededIds.isEmpty)
    XCTAssertEqual(uploadCallCount.get(), 1, "Must NEVER upload a silent keep_both conflict copy")
    XCTAssertTrue(h.stateStore.listPendingSaves().isEmpty)
    XCTAssertEqual(summary.refreshedParentIds, ["itm_folder"])
    XCTAssertTrue(refreshedParents.get().contains("itm_folder"))

    // Verify conflict hand-off envelope matches shared files-provider contract!
    let envelopes = h.conflictStore.listConflictEnvelopes()
    XCTAssertEqual(envelopes.count, 1)
    let env = envelopes[0]
    XCTAssertEqual(env.schemaVersion, 1)
    XCTAssertEqual(env.source, "ios_file_provider")
    XCTAssertEqual(env.instanceUrl, "https://outpost.example.com")
    XCTAssertEqual(env.userId, "usr_alice")
    XCTAssertEqual(env.conflictKind, .versionConflict)
    XCTAssertEqual(env.mutationKind, .fileEdit)
    XCTAssertEqual(env.itemId, "itm_doc")
    XCTAssertEqual(env.itemKind, .file)
    XCTAssertEqual(env.itemName, "notes.md")
    XCTAssertEqual(env.itemPath, "Work/notes.md")
    XCTAssertEqual(env.parentId, "itm_folder")
    XCTAssertEqual(env.localVersion.deviceName, "Andrew's iPhone")
    XCTAssertEqual(env.localVersion.baseWriteEtag, "\"etag-v1\"")
    XCTAssertEqual(env.localVersion.contentText, "my offline flight edits")
    XCTAssertEqual(env.localVersion.byteSize, Int64(localBytes.count))
    XCTAssertEqual(env.serverVersion?.writeEtag, "\"etag-v2\"")
    XCTAssertEqual(env.serverVersion?.modifiedAt, "2026-12-23T09:59:00Z")
    XCTAssertEqual(env.serverVersion?.lastModifiedDeviceName, "ThinkPad X1")
    XCTAssertEqual(env.serverVersion?.lastModifiedSource, "drive")
    XCTAssertEqual(env.serverVersion?.contentText, "different server edits from desktop")
    XCTAssertEqual(env.serverVersion?.contentSha256, serverSha)

    // Verify staged local & server files exist under files/<conflictId>/ and match bytes.
    let localRel = try XCTUnwrap(env.localVersion.relativePath)
    let serverRel = try XCTUnwrap(env.serverVersion?.relativePath)
    XCTAssertTrue(localRel.hasPrefix("files/\(env.conflictId)/local-"))
    XCTAssertTrue(serverRel.hasPrefix("files/\(env.conflictId)/server-"))
    XCTAssertEqual(try Data(contentsOf: h.conflictStore.rootDirectoryURL.appendingPathComponent(localRel)), localBytes)
    XCTAssertEqual(try Data(contentsOf: h.conflictStore.rootDirectoryURL.appendingPathComponent(serverRel)), serverBytes)
  }

  func testOfflineEditVsRemoteDeleteAndReconnectFileCreateCollisionHandOffConflicts() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-v1\"", for: "itm_deleted", name: "gone.md", parentId: "fld_1")

    // 1. Offline edit to file deleted remotely
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }
    let localEdit = try writeTempFile("gone-edit.md", contents: Data("my offline prose".utf8))
    let editQueued = try h.service.modifyItem(
      itemIdentifier: "itm_deleted",
      parentIdentifier: "fld_1",
      filename: "gone.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-v1\"",
      contentsURL: localEdit,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(editQueued.queuedOffline)

    // 2. Offline file create that collides with a diverged file created on another device
    let localNew = try writeTempFile("readme.md", contents: Data("created offline on iphone".utf8))
    let createQueued = try h.service.createItem(
      parentIdentifier: "fld_1",
      filename: "readme.md",
      isFolder: false,
      contentsURL: localNew
    )
    XCTAssertTrue(createQueued.queuedOffline)

    let serverReadmeBytes = Data("created on desktop while iphone offline".utf8)
    h.http.onUpload = { request, _ in
      let comps = URLComponents(url: request.url, resolvingAgainstBaseURL: false)
      let name = comps?.queryItems?.first(where: { $0.name == "name" })?.value
      if name == "gone.md" {
        return FileProviderHttpResponse(statusCode: 404, body: Data("{\"code\":\"not_found\"}".utf8))
      }
      if name == "readme.md" {
        // Offline fileCreate replay MUST use create_only (no collision=keep_both) so reconnect collisions are detected!
        XCTAssertNil(comps?.queryItems?.first(where: { $0.name == "collision" })?.value)
        return FileProviderHttpResponse(
          statusCode: 409,
          body: Data("{\"status\":409,\"code\":\"already_exists\",\"existing_name\":\"readme.md\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    h.http.onSend = { request in
      if request.url.path == "/api/v1/drive/items" {
        let json = """
        {
          "items": [
            {
              "id": "itm_srv_readme",
              "parent_id": "fld_1",
              "name": "readme.md",
              "kind": "file",
              "size_bytes": \(serverReadmeBytes.count),
              "modified_at": "2026-12-23T09:50:00Z",
              "mime_type": "text/markdown",
              "write_etag": "\\"etag-readme-srv\\"",
              "last_modified_device_name": "MacBook Pro",
              "last_modified_source": "drive"
            }
          ],
          "next_cursor": null,
          "has_more": false
        }
        """
        return FileProviderHttpResponse(statusCode: 200, body: Data(json.utf8))
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    h.http.onDownload = { request, destURL in
      XCTAssertEqual(request.url.path, "/api/v1/drive/items/itm_srv_readme/download")
      try serverReadmeBytes.write(to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"etag-readme-srv\""],
        fileURL: destURL
      )
    }

    let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(summary.handedOffConflictIds.count, 2)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)

    let envelopes = h.conflictStore.listConflictEnvelopes()
    XCTAssertEqual(envelopes.count, 2)
    let delConflict = try XCTUnwrap(envelopes.first(where: { $0.conflictKind == .editVsRemoteDelete }))
    XCTAssertEqual(delConflict.mutationKind, .fileEdit)
    XCTAssertEqual(delConflict.itemId, "itm_deleted")
    XCTAssertNil(delConflict.serverVersion)
    XCTAssertEqual(delConflict.localVersion.contentText, "my offline prose")

    let colConflict = try XCTUnwrap(envelopes.first(where: { $0.conflictKind == .nameCollision }))
    XCTAssertEqual(colConflict.mutationKind, .fileCreate)
    XCTAssertEqual(colConflict.itemName, "readme.md")
    XCTAssertEqual(colConflict.serverVersion?.lastModifiedDeviceName, "MacBook Pro")
    XCTAssertEqual(colConflict.serverVersion?.lastModifiedSource, "drive")
    XCTAssertEqual(colConflict.serverVersion?.writeEtag, "\"etag-readme-srv\"")
  }

  func testOfflineCausalChainFolderCreateFileCreateEditRenameMoveAndTrashWithS3202AndETagChaining() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    // Go offline
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }

    // 1. Offline folder create
    let fldOutcome = try h.service.createItem(
      parentIdentifier: FileProviderConstants.rootIdentifier,
      filename: "Trip",
      isFolder: true,
      contentsURL: nil
    )
    XCTAssertTrue(fldOutcome.queuedOffline)
    XCTAssertTrue(fldOutcome.item.isFolder)
    let localFolderId = fldOutcome.item.itemIdentifier
    XCTAssertTrue(localFolderId.hasPrefix(FileProviderConstants.pendingItemPrefix))

    // 2. Offline file create inside the offline folder
    let v1File = try writeTempFile("trip-v1.md", contents: Data("v1".utf8))
    let fileOutcome = try h.service.createItem(
      parentIdentifier: localFolderId,
      filename: "plan.md",
      isFolder: false,
      contentsURL: v1File
    )
    XCTAssertTrue(fileOutcome.queuedOffline)
    let localFileId = fileOutcome.item.itemIdentifier

    // 3. Offline rename of that file (still offline)
    let renameOutcome = try h.service.modifyItem(
      itemIdentifier: localFileId,
      parentIdentifier: localFolderId,
      filename: "itinerary.md",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: nil,
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(renameOutcome.queuedOffline)

    // 4. Offline edit after rename
    let v2File = try writeTempFile("trip-v2.md", contents: Data("v2 edited".utf8))
    let editOutcome = try h.service.modifyItem(
      itemIdentifier: localFileId,
      parentIdentifier: localFolderId,
      filename: "itinerary.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: nil,
      contentsURL: v2File,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(editOutcome.queuedOffline)

    // 5. Offline move to existing server folder "fld_archive"
    let moveOutcome = try h.service.modifyItem(
      itemIdentifier: localFileId,
      parentIdentifier: "fld_archive",
      filename: "itinerary.md",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: nil,
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(moveOutcome.queuedOffline)

    // 6. Offline Trash-only delete of that same file
    let trashOutcome = try h.service.deleteItem(itemIdentifier: localFileId)
    XCTAssertTrue(trashOutcome.queuedOffline)

    XCTAssertEqual(h.stateStore.listPendingMutations().count, 6)

    // Reconnect: trace exact causal order, server ID substitution, S3 202 polling, and write_etag chaining!
    let trace = LockedBox<[String]>([])
    let moveJobPolls = LockedBox(0)

    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/folders" {
        XCTAssertNotNil(request.headers["Idempotency-Key"])
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["name"] as? String, "Trip")
        trace.withValue { $0.append("folder_create") }
        return FileProviderHttpResponse(
          statusCode: 201,
          body: Data("{\"id\":\"fld_srv_trip\",\"name\":\"Trip\",\"kind\":\"folder\",\"size_bytes\":0}".utf8)
        )
      }
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_srv_file" {
        XCTAssertNotNil(request.headers["Idempotency-Key"])
        XCTAssertEqual(request.headers["If-Match"], "\"etag-create-1\"")
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["name"] as? String, "itinerary.md")
        trace.withValue { $0.append("item_rename") }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_srv_file\",\"parent_id\":\"fld_srv_trip\",\"name\":\"itinerary.md\",\"kind\":\"file\",\"size_bytes\":2,\"write_etag\":\"\\\"etag-rename-2\\\"\"}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/transfer" {
        XCTAssertNotNil(request.headers["Idempotency-Key"])
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["operation"] as? String, "move")
        XCTAssertEqual(body?["item_ids"] as? [String], ["itm_srv_file"])
        XCTAssertEqual(body?["destination_id"] as? String, "fld_archive")
        let expectedMap = body?["expected_write_etag"] as? [String: String]
        XCTAssertEqual(expectedMap, ["itm_srv_file": "\"etag-edit-3\""])
        trace.withValue { $0.append("item_move_202") }
        return FileProviderHttpResponse(
          statusCode: 202,
          body: Data("{\"job_id\":\"job_move_s3\"}".utf8)
        )
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_move_s3" {
        let n = moveJobPolls.withValue { v -> Int in v += 1; return v }
        let status = n < 2 ? "running" : "succeeded"
        trace.withValue { $0.append("poll_\(status)") }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"job_move_s3\",\"status\":\"\(status)\"}".utf8)
        )
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_srv_file" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_srv_file\",\"parent_id\":\"fld_archive\",\"name\":\"itinerary.md\",\"kind\":\"file\",\"size_bytes\":9,\"write_etag\":\"\\\"etag-move-4\\\"\"}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["item_ids"] as? [String], ["itm_srv_file"])
        trace.withValue { $0.append("trash_impact") }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"active_share_count\":0,\"affected_item_count\":0}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        XCTAssertNotNil(request.headers["Idempotency-Key"])
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["item_ids"] as? [String], ["itm_srv_file"])
        let expectedMap = body?["expected_write_etag"] as? [String: String]
        XCTAssertEqual(expectedMap, ["itm_srv_file": "\"etag-move-4\""])
        trace.withValue { $0.append("item_trash") }
        return FileProviderHttpResponse(statusCode: 204)
      }
      XCTFail("Unexpected send request: \(request.method) \(request.url)")
      return FileProviderHttpResponse(statusCode: 500)
    }

    h.http.onUpload = { request, _ in
      let comps = URLComponents(url: request.url, resolvingAgainstBaseURL: false)
      let name = comps?.queryItems?.first(where: { $0.name == "name" })?.value
      let parentId = comps?.queryItems?.first(where: { $0.name == "parent_id" })?.value
      XCTAssertNotNil(request.headers["Idempotency-Key"])
      if name == "plan.md" {
        XCTAssertEqual(parentId, "fld_srv_trip")
        XCTAssertNil(request.headers["If-Match"])
        trace.withValue { $0.append("file_create") }
        return FileProviderHttpResponse(
          statusCode: 201,
          headers: ["ETag": "\"etag-create-1\""],
          body: Data("{\"id\":\"itm_srv_file\",\"parent_id\":\"fld_srv_trip\",\"name\":\"plan.md\",\"kind\":\"file\",\"size_bytes\":2,\"write_etag\":\"\\\"etag-create-1\\\"\"}".utf8)
        )
      }
      if name == "itinerary.md" {
        XCTAssertEqual(parentId, "fld_srv_trip")
        XCTAssertEqual(request.headers["If-Match"], "\"etag-rename-2\"")
        trace.withValue { $0.append("file_edit") }
        return FileProviderHttpResponse(
          statusCode: 200,
          headers: ["ETag": "\"etag-edit-3\""],
          body: Data("{\"id\":\"itm_srv_file\",\"parent_id\":\"fld_srv_trip\",\"name\":\"itinerary.md\",\"kind\":\"file\",\"size_bytes\":9,\"write_etag\":\"\\\"etag-edit-3\\\"\"}".utf8)
        )
      }
      XCTFail("Unexpected upload: \(request.url)")
      return FileProviderHttpResponse(statusCode: 500)
    }

    let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(summary.succeededIds.count, 6)
    XCTAssertTrue(summary.handedOffConflictIds.isEmpty)
    XCTAssertTrue(summary.heldShareLinkIds.isEmpty)
    XCTAssertTrue(summary.retainedOfflineIds.isEmpty)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
    XCTAssertEqual(
      trace.get(),
      ["folder_create", "file_create", "item_rename", "file_edit", "item_move_202", "poll_running", "poll_succeeded", "trash_impact", "item_trash"]
    )
  }

  func testOfflineTrashHoldsOnActiveShareLinkImpactAndNeverBlocksIndependentItems() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-shared\"", for: "itm_shared", name: "deck.pdf", parentId: "fld_work")
    h.stateStore.saveWriteETag("\"etag-other\"", for: "itm_other", name: "scratch.txt", parentId: "fld_personal")

    // Go offline: delete shared file AND rename independent file.
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    let delQueued = try h.service.deleteItem(itemIdentifier: "itm_shared")
    XCTAssertTrue(delQueued.queuedOffline)

    let renQueued = try h.service.modifyItem(
      itemIdentifier: "itm_other",
      parentIdentifier: "fld_personal",
      filename: "scratch-renamed.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-other\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(renQueued.queuedOffline)

    // Reconnect: trash/impact reports 2 active Share Links -> MUST hold delete without calling /api/v1/drive/trash,
    // while independent rename of itm_other MUST still succeed!
    let trashCalled = LockedBox(false)
    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"active_share_count\":2,\"affected_item_count\":1}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        trashCalled.withValue { $0 = true }
        return FileProviderHttpResponse(statusCode: 204)
      }
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_other" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_other\",\"parent_id\":\"fld_personal\",\"name\":\"scratch-renamed.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-other-2\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let firstReplay = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(firstReplay.heldShareLinkIds.count, 1)
    XCTAssertEqual(firstReplay.succeededIds.count, 1)
    XCTAssertFalse(trashCalled.get(), "Must NEVER call POST /api/v1/drive/trash while active Share Links are unconfirmed")
    let heldId = firstReplay.heldShareLinkIds[0]
    let heldMut = try XCTUnwrap(h.stateStore.pendingMutation(id: heldId))
    XCTAssertTrue(heldMut.heldForActiveShareLinks)
    XCTAssertEqual(heldMut.observedActiveShareCount, 2)
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().count, 1, "Active Share-Link hold must also surface to the app via conflict hand-off")
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes()[0].mutationKind, .itemTrash)

    // Re-running replay before confirmation still holds and does NOT call /api/v1/drive/trash.
    let secondReplay = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(secondReplay.heldShareLinkIds, [heldId])
    XCTAssertFalse(trashCalled.get())

    // Explicit user confirmation unlocks the held Trash mutation -> next replay calls POST /api/v1/drive/trash.
    try h.service.confirmHeldTrash(mutationId: heldId)
    let thirdReplay = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(thirdReplay.succeededIds, [heldId])
    XCTAssertTrue(trashCalled.get())
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
  }

  func testFolderStructuralMutationsNeverSendIfMatchOrExpectedWriteETag() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETags(from: [
      FileProviderDriveItem(id: "fld_proj", parentId: nil, name: "Proj", kind: "folder", sizeBytes: 0),
    ])

    // Go offline: rename folder, move folder, trash folder
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    _ = try h.service.modifyItem(
      itemIdentifier: "fld_proj",
      parentIdentifier: nil,
      filename: "Projects",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"ignored-for-folder\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "fld_proj",
      parentIdentifier: "fld_dest",
      filename: "Projects",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"ignored-for-folder\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.deleteItem(itemIdentifier: "fld_proj", baseWriteETag: "\"ignored-for-folder\"")

    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/fld_proj" {
        XCTAssertNil(request.headers["If-Match"], "Folders must NEVER send If-Match on rename")
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"fld_proj\",\"name\":\"Projects\",\"kind\":\"folder\",\"size_bytes\":0}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/transfer" {
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertNil(body?["expected_write_etag"], "Folders must NEVER send expected_write_etag on move")
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"items\":[{\"id\":\"fld_proj\",\"parent_id\":\"fld_dest\",\"name\":\"Projects\",\"kind\":\"folder\",\"size_bytes\":0}]}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"active_share_count\":0,\"affected_item_count\":0}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertNil(body?["expected_write_etag"], "Folders must NEVER send expected_write_etag on trash")
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(summary.succeededIds.count, 3)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
  }

  func testReplayPersistsPendingS3JobAcrossPassesWithoutDoublePostingAndDoesNotBlockIndependentItems() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-a1\"", for: "itm_a", name: "alpha.txt", parentId: "fld_1")
    h.stateStore.saveWriteETag("\"etag-b1\"", for: "itm_b", name: "beta.txt", parentId: "fld_2")

    // Queue rename -> move on itm_a, plus independent rename on itm_b while offline.
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_a",
      parentIdentifier: "fld_1",
      filename: "alpha-renamed.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-a1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_a",
      parentIdentifier: "fld_dest",
      filename: "alpha-renamed.txt",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"etag-a1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_b",
      parentIdentifier: "fld_2",
      filename: "beta-renamed.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-b1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )

    // Pass 1: itm_a rename returns 202 and stays running past 20s -> must NOT run itm_a move yet,
    // while independent itm_b rename MUST succeed!
    let patchCountA = LockedBox(0)
    let jobComplete = LockedBox(false)
    let moveETagSeen = LockedBox<String?>(nil)

    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_a" {
        patchCountA.withValue { $0 += 1 }
        return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_a_ren\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_a_ren" {
        let status = jobComplete.get() ? "succeeded" : "running"
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_a_ren\",\"status\":\"\(status)\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_a" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_a\",\"parent_id\":\"fld_1\",\"name\":\"alpha-renamed.txt\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-a2\\\"\"}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/transfer" {
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        let expected = body?["expected_write_etag"] as? [String: String]
        moveETagSeen.withValue { $0 = expected?["itm_a"] }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"items\":[{\"id\":\"itm_a\",\"parent_id\":\"fld_dest\",\"name\":\"alpha-renamed.txt\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-a3\\\"\"}]}".utf8)
        )
      }
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_b" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_b\",\"parent_id\":\"fld_2\",\"name\":\"beta-renamed.txt\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-b2\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let pass1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass1.succeededIds.count, 1, "Independent itm_b rename must succeed in Pass 1")
    XCTAssertEqual(pass1.retainedOfflineIds.count, 2, "itm_a rename (stillRunning) and dependent move must stay queued")
    XCTAssertEqual(patchCountA.get(), 1)
    XCTAssertNil(moveETagSeen.get(), "Dependent move must not run before S3 rename job finishes")

    // Pass 2: S3 job finishes -> MUST poll existing job_a_ren WITHOUT re-PATCHing, chain "\"etag-a2\"", and run move!
    jobComplete.withValue { $0 = true }
    let pass2 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass2.succeededIds.count, 2)
    XCTAssertEqual(patchCountA.get(), 1, "Must NEVER send a duplicate PATCH when resuming persisted pendingJobId")
    XCTAssertEqual(moveETagSeen.get(), "\"etag-a2\"")
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
  }

  func testStructural412ConflictsAndOnlineActiveShareLinkHold() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-r1\"", for: "itm_ren", name: "old.txt", parentId: "fld_1")
    h.stateStore.saveWriteETag("\"etag-m1\"", for: "itm_mov", name: "doc.pdf", parentId: "fld_1")
    h.stateStore.saveWriteETag("\"etag-t1\"", for: "itm_tr", name: "plan.md", parentId: "fld_1")

    // 1. Online deleteItem refuses when trash/impact reports active Share Links (never calls /drive/trash).
    let trashCalled = LockedBox(false)
    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":1,\"affected_item_count\":1}".utf8))
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        trashCalled.withValue { $0 = true }
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_tr")) { error in
      XCTAssertEqual(error as? FileProviderError, .activeShareLinkHold(activeShareCount: 1))
    }
    XCTAssertFalse(trashCalled.get())

    // 2. Offline rename, move, and trash all hit 412 version_conflict -> hand off envelopes with server attribution!
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_ren",
      parentIdentifier: "fld_1",
      filename: "new.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-r1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_mov",
      parentIdentifier: "fld_2",
      filename: "doc.pdf",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"etag-m1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.deleteItem(itemIdentifier: "itm_tr", baseWriteETag: "\"etag-t1\"")

    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":0,\"affected_item_count\":0}".utf8))
      }
      if request.method == "PATCH" || request.url.path == "/api/v1/drive/items/transfer" || request.url.path == "/api/v1/drive/trash" {
        return FileProviderHttpResponse(statusCode: 412, body: Data("{\"status\":412,\"code\":\"version_conflict\"}".utf8))
      }
      if request.method == "GET" && request.url.path.hasPrefix("/api/v1/drive/items/") {
        let id = request.url.lastPathComponent
        let json = """
        {
          "id": "\(id)",
          "parent_id": "fld_1",
          "name": "remote-\(id)",
          "kind": "file",
          "size_bytes": 100,
          "modified_at": "2026-12-23T11:00:00Z",
          "write_etag": "\\"etag-remote\\"",
          "last_modified_device_name": "Chrome on Linux",
          "last_modified_source": "web"
        }
        """
        return FileProviderHttpResponse(statusCode: 200, body: Data(json.utf8))
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(summary.handedOffConflictIds.count, 3)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)

    let envelopes = h.conflictStore.listConflictEnvelopes()
    XCTAssertEqual(envelopes.count, 3)

    let renEnv = try XCTUnwrap(envelopes.first(where: { $0.mutationKind == .itemRename }))
    XCTAssertEqual(renEnv.conflictKind, .versionConflict)
    XCTAssertEqual(renEnv.previousName, "old.txt")
    XCTAssertEqual(renEnv.itemName, "new.txt")
    XCTAssertEqual(renEnv.serverVersion?.lastModifiedDeviceName, "Chrome on Linux")
    XCTAssertEqual(renEnv.serverVersion?.lastModifiedSource, "web")

    let movEnv = try XCTUnwrap(envelopes.first(where: { $0.mutationKind == .itemMove }))
    XCTAssertEqual(movEnv.conflictKind, .moveConflict)
    XCTAssertEqual(movEnv.destinationId, "fld_2")
    XCTAssertEqual(movEnv.serverVersion?.writeEtag, "\"etag-remote\"")

    let trEnv = try XCTUnwrap(envelopes.first(where: { $0.mutationKind == .itemTrash }))
    XCTAssertEqual(trEnv.conflictKind, .trashConflict)
    XCTAssertEqual(trEnv.serverVersion?.lastModifiedDeviceName, "Chrome on Linux")
    XCTAssertEqual(trEnv.serverVersion?.lastModifiedSource, "web")
  }

  func testCriticRegression502And429DuringReplayRetainBytesAndSucceedOnRetry() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-1\"", for: "itm_safe", name: "precious.md", parentId: "fld_1")

    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }
    let bytes = Data("irreplaceable offline work".utf8)
    let src = try writeTempFile("precious.md", contents: bytes)
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_safe",
      parentIdentifier: "fld_1",
      filename: "precious.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-1\"",
      contentsURL: src,
      temporaryDirectoryURL: tempDir
    )
    let mutId = try XCTUnwrap(h.stateStore.listPendingMutations().first?.id)

    // Pass 1: 502 Bad Gateway from proxy -> MUST retain mutation AND staged bytes!
    h.http.onUpload = { _, _ in FileProviderHttpResponse(statusCode: 502, body: Data("Bad Gateway".utf8)) }
    let pass1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass1.retainedOfflineIds, [mutId])
    XCTAssertTrue(pass1.discardedMismatchedIds.isEmpty)
    XCTAssertEqual(try Data(contentsOf: h.stateStore.pendingSavePayloadURL(id: mutId)), bytes)

    // Pass 2: 429 Too Many Requests -> still retained!
    h.http.onUpload = { _, _ in FileProviderHttpResponse(statusCode: 429, body: Data("Rate limited".utf8)) }
    let pass2 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass2.retainedOfflineIds, [mutId])

    // Pass 3: Server recovers -> upload succeeds!
    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(
        statusCode: 200,
        headers: ["ETag": "\"etag-2\""],
        body: Data("{\"id\":\"itm_safe\",\"parent_id\":\"fld_1\",\"name\":\"precious.md\",\"kind\":\"file\",\"size_bytes\":26,\"write_etag\":\"\\\"etag-2\\\"\"}".utf8)
      )
    }
    let pass3 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass3.succeededIds, [mutId])
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
  }

  func testCriticRegressionCombinedRenameConflictDoesNotDropNewContents() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-1\"", for: "itm_combo", name: "old.md", parentId: "fld_1")

    let newBytes = Data("brand new prose saved alongside rename".utf8)
    let src = try writeTempFile("combo-new.md", contents: newBytes)
    let uploadedBytes = LockedBox<Data?>(nil)

    h.http.onSend = { request in
      if request.method == "PATCH" {
        return FileProviderHttpResponse(statusCode: 412, body: Data("{\"code\":\"version_conflict\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_combo" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_combo\",\"parent_id\":\"fld_1\",\"name\":\"old.md\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-srv\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    h.http.onUpload = { _, fileURL in
      uploadedBytes.withValue { $0 = try? Data(contentsOf: fileURL) }
      return FileProviderHttpResponse(statusCode: 412, body: Data("{\"code\":\"version_conflict\"}".utf8))
    }
    h.http.onDownload = { _, destURL in
      try Data("server bytes".utf8).write(to: destURL)
      return FileProviderDownloadResponse(statusCode: 200, headers: ["X-Outpost-Write-ETag": "\"etag-srv\""], fileURL: destURL)
    }

    _ = try h.service.modifyItem(
      itemIdentifier: "itm_combo",
      parentIdentifier: "fld_1",
      filename: "renamed.md",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: true,
      baseWriteETag: "\"etag-1\"",
      contentsURL: src,
      temporaryDirectoryURL: tempDir
    )

    XCTAssertEqual(uploadedBytes.get(), newBytes, "Contents must still be attempted even when rename hits 412")
    let envelopes = h.conflictStore.listConflictEnvelopes()
    XCTAssertEqual(envelopes.count, 2, "Both rename conflict and file_edit conflict must be handed off")
    let editEnv = try XCTUnwrap(envelopes.first(where: { $0.mutationKind == .fileEdit }))
    let localRel = try XCTUnwrap(editEnv.localVersion.relativePath)
    XCTAssertEqual(try Data(contentsOf: h.conflictStore.rootDirectoryURL.appendingPathComponent(localRel)), newBytes)
  }

  func testCriticRegressionConsecutiveEditsUseDistinctFilesAndOfflineExpiredTokenStillQueues() throws {
    // 1. Expired access token while offline (refresh fails offline) MUST still queue offline edits!
    let h = makeHarness(
      signedIn: true,
      capabilities: ["drive_write_etag", "drive_mutation_preconditions"],
      accessExpiresInSeconds: -600,
      authHttpHandler: { _, _, _ in throw URLError(.notConnectedToInternet) }
    )
    h.stateStore.saveWriteETag("\"etag-1\"", for: "itm_flight", name: "draft.md", parentId: "fld_1")

    let edit1 = try writeTempFile("flight-v1.md", contents: Data("edit one".utf8))
    let edit2 = try writeTempFile("flight-v2.md", contents: Data("edit two newer".utf8))

    let out1 = try h.service.modifyItem(
      itemIdentifier: "itm_flight",
      parentIdentifier: "fld_1",
      filename: "draft.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-1\"",
      contentsURL: edit1,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(out1.queuedOffline)

    // Second edit gets its own distinct mutation ID and payload file (never overwrites edit1's .bin!).
    let out2 = try h.service.modifyItem(
      itemIdentifier: "itm_flight",
      parentIdentifier: "fld_1",
      filename: "draft.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-1\"",
      contentsURL: edit2,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(out2.queuedOffline)
    let queued = h.stateStore.listPendingMutations()
    XCTAssertEqual(queued.count, 2)
    XCTAssertNotEqual(queued[0].id, queued[1].id)
    XCTAssertEqual(try Data(contentsOf: h.stateStore.pendingSavePayloadURL(id: queued[0].id)), Data("edit one".utf8))
    XCTAssertEqual(try Data(contentsOf: h.stateStore.pendingSavePayloadURL(id: queued[1].id)), Data("edit two newer".utf8))
  }

  func testCriticRegressionFolderConflictHandsOffStrandedChildrenAndFolderBrowseWorksOffline() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }

    // Create folder + child file offline
    let fld = try h.service.createItem(
      parentIdentifier: FileProviderConstants.rootIdentifier,
      filename: "Notes",
      isFolder: true,
      contentsURL: nil
    )
    let childBytes = Data("child inside conflicted folder".utf8)
    let childSrc = try writeTempFile("child.md", contents: childBytes)
    _ = try h.service.createItem(
      parentIdentifier: fld.item.itemIdentifier,
      filename: "child.md",
      isFolder: false,
      contentsURL: childSrc
    )

    // Browsing the offline-created pending folder works without hitting the server!
    let page = try h.service.enumerateItems(parentIdentifier: fld.item.itemIdentifier)
    XCTAssertEqual(page.items.map(\.filename), ["child.md"])

    // Reconnect: folder create hits 409 name_collision -> MUST hand off BOTH folder AND child file!
    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/folders" {
        return FileProviderHttpResponse(statusCode: 409, body: Data("{\"code\":\"already_exists\",\"existing_name\":\"Notes\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"items\":[{\"id\":\"fld_existing\",\"name\":\"Notes\",\"kind\":\"folder\",\"size_bytes\":0}],\"next_cursor\":null,\"has_more\":false}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(summary.handedOffConflictIds.count, 2)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty, "Child must NOT stay stranded in pending-saves/")

    let envelopes = h.conflictStore.listConflictEnvelopes()
    XCTAssertEqual(envelopes.count, 2)
    let childEnv = try XCTUnwrap(envelopes.first(where: { $0.mutationKind == .fileCreate }))
    let rel = try XCTUnwrap(childEnv.localVersion.relativePath)
    XCTAssertEqual(try Data(contentsOf: h.conflictStore.rootDirectoryURL.appendingPathComponent(rel)), childBytes)
  }

  func testCriticRegressionLargeTusScheduledStaysQueuedWithStableTransferIdAndFolderTrashWaitsForMoveOut() throws {
    let h = makeHarness(
      signedIn: true,
      capabilities: ["drive_write_etag", "drive_mutation_preconditions"],
      simpleUploadThresholdBytes: 16
    )
    h.stateStore.saveWriteETag("\"etag-big-1\"", for: "itm_big", name: "clip.mov", parentId: "fld_src")
    h.stateStore.saveWriteETags(from: [
      FileProviderDriveItem(id: "fld_src", parentId: nil, name: "Source", kind: "folder", sizeBytes: 0),
    ])

    // Go offline: edit big file (>16 bytes), move it OUT of fld_src, then Trash fld_src!
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }
    h.tus.handler = { _ in .offline("no network") }

    let bigSrc = try writeTempFile("clip.mov", contents: Data(repeating: 0xCC, count: 64))
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_big",
      parentIdentifier: "fld_src",
      filename: "clip.mov",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-big-1\"",
      contentsURL: bigSrc,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_big",
      parentIdentifier: "fld_dest",
      filename: "clip.mov",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"etag-big-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.deleteItem(itemIdentifier: "fld_src")

    // Verify Trash of fld_src has causal dependency on the move OUT of fld_src!
    let queued = h.stateStore.listPendingMutations()
    XCTAssertEqual(queued.count, 3)
    XCTAssertTrue(queued[2].dependsOnIds.contains(queued[1].id), "Folder trash must depend on queued move out of folder")

    // Reconnect pass 1: tus returns .scheduled -> MUST stay queued and block move + folder trash!
    h.tus.requests.removeAll()
    h.tus.handler = { req in .scheduled(transferId: req.transferId) }
    let pass1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertTrue(pass1.succeededIds.isEmpty)
    XCTAssertEqual(pass1.retainedOfflineIds.count, 3)
    XCTAssertEqual(h.tus.requests.count, 1)
    let firstTransferId = h.tus.requests[0].transferId

    // Pass 2: tus completes -> MUST reuse the exact same transferId, chain "\"etag-big-2\"" into move, then trash fld_src!
    h.tus.handler = { req in
      XCTAssertEqual(req.transferId, firstTransferId, "Must reuse persisted transferId across replay passes")
      return .completed(itemId: "itm_big", etag: "\"etag-big-2\"")
    }
    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_big" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_big\",\"parent_id\":\"fld_src\",\"name\":\"clip.mov\",\"kind\":\"file\",\"size_bytes\":64,\"write_etag\":\"\\\"etag-big-2\\\"\"}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/transfer" {
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["expected_write_etag"] as? [String: String], ["itm_big": "\"etag-big-2\""])
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"items\":[{\"id\":\"itm_big\",\"parent_id\":\"fld_dest\",\"name\":\"clip.mov\",\"kind\":\"file\",\"size_bytes\":64,\"write_etag\":\"\\\"etag-big-3\\\"\"}]}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":0,\"affected_item_count\":0}".utf8))
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let pass2 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass2.succeededIds.count, 3)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
  }

  func testCriticRegressionMultibyteSanitizationAndMissingUserIdAndMissingETagSafety() throws {
    // 1. Multibyte UTF-8 filename truncates within 120 UTF-8 bytes (never exceeds APFS 255-byte limit).
    let longEmojiName = String(repeating: "🚀", count: 80) + ".md"
    let sanitized = FileProviderConflictHandoffStore.sanitizeFileSegment(longEmojiName)
    XCTAssertLessThanOrEqual(sanitized.utf8.count, 120)

    // 2. Queued mutation with missing userId is rejected as mismatched (never silently accepted).
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    let src = try writeTempFile("orphan.txt", contents: Data("orphan".utf8))
    let orphan = try h.stateStore.enqueuePendingSave(
      saveId: "save_no_user",
      itemId: nil,
      parentId: nil,
      fileName: "orphan.txt",
      baseWriteETag: nil,
      sourceFileURL: src,
      idempotencyKey: "idem_no_user",
      instanceUrl: "https://outpost.example.com",
      userId: nil
    )
    let res1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(res1.discardedMismatchedIds, [orphan.id])

    // 3. Queued fileEdit with nil baseWriteETag is NEVER deleted — hands off conflict instead!
    let editBytes = Data("unsaved prose without etag".utf8)
    let editSrc = try writeTempFile("no-etag.md", contents: editBytes)
    let noEtagMut = try h.stateStore.enqueuePendingSave(
      saveId: "save_no_etag",
      itemId: "itm_no_etag",
      parentId: "fld_1",
      fileName: "no-etag.md",
      baseWriteETag: nil,
      sourceFileURL: editSrc,
      idempotencyKey: "idem_no_etag",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice"
    )
    h.http.onSend = { _ in
      FileProviderHttpResponse(
        statusCode: 200,
        body: Data("{\"id\":\"itm_no_etag\",\"parent_id\":\"fld_1\",\"name\":\"no-etag.md\",\"kind\":\"file\",\"size_bytes\":12,\"write_etag\":\"\\\"etag-srv\\\"\"}".utf8)
      )
    }
    h.http.onDownload = { _, destURL in
      try Data("server bytes".utf8).write(to: destURL)
      return FileProviderDownloadResponse(statusCode: 200, headers: ["X-Outpost-Write-ETag": "\"etag-srv\""], fileURL: destURL)
    }
    let res2 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(res2.handedOffConflictIds, [noEtagMut.id])
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().count, 1)
  }

  func test401RefreshRetryRecoversAndReplayDiscardsMismatchedAccountSaves() throws {
    let h = makeHarness(
      signedIn: true,
      capabilities: ["drive_write_etag"],
      userId: "usr_bob",
      accessToken: "tok_expired",
      authHttpHandler: { _, _, _ in
        let json = """
        {"access_token":"tok_fresh","refresh_token":"ref_2","expires_in":3600,"family_id":"fam_1"}
        """
        return AuthHttpResponse(statusCode: 200, body: Data(json.utf8))
      }
    )

    h.http.onSend = { request in
      if request.headers["Authorization"] == "Bearer tok_expired" {
        return FileProviderHttpResponse(statusCode: 401, body: Data("{\"code\":\"unauthenticated\"}".utf8))
      }
      XCTAssertEqual(request.headers["Authorization"], "Bearer tok_fresh")
      return FileProviderHttpResponse(
        statusCode: 200,
        headers: ["X-Outpost-Latest-Seq": "99"],
        body: Data("{\"items\":[],\"next_cursor\":null,\"has_more\":false}".utf8)
      )
    }

    let anchor = try h.service.currentSyncAnchor()
    XCTAssertEqual(anchor, FileProviderSyncAnchor(seq: 99))

    // Enqueue a stale offline save from a different user (usr_alice) and verify replay discards it.
    let staleFile = try writeTempFile("alice-secret.txt", contents: Data("alice".utf8))
    let staleSave = try h.stateStore.enqueuePendingSave(
      saveId: "save_alice",
      itemId: nil,
      parentId: nil,
      fileName: "alice-secret.txt",
      baseWriteETag: nil,
      sourceFileURL: staleFile,
      idempotencyKey: "idem_alice",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice"
    )
    let replaySummary = h.service.replayPendingSaves(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(replaySummary.discardedMismatchedIds, [staleSave.id])
    XCTAssertTrue(h.stateStore.listPendingSaves().isEmpty)
    XCTAssertTrue(h.http.uploadRequests.isEmpty)
  }

  func testStreamingByteComparatorHandlesMultiChunkFilesWithoutFullBuffering() throws {
    let chunkA = Data(repeating: 0x41, count: 140 * 1024)
    var chunkB = chunkA
    chunkB[130 * 1024] = 0x42

    let url1 = try writeTempFile("big-1.bin", contents: chunkA)
    let url2 = try writeTempFile("big-2.bin", contents: chunkA)
    let url3 = try writeTempFile("big-3.bin", contents: chunkB)

    XCTAssertTrue(try FileProviderByteComparator.filesHaveIdenticalContents(urlA: url1, urlB: url2))
    XCTAssertFalse(try FileProviderByteComparator.filesHaveIdenticalContents(urlA: url1, urlB: url3))
  }

  func testConcurrentTusEventDispatcherIsolatesInFlightTransfersWithoutLostEvents() throws {
    let dispatcher = FileProviderTusEventDispatcher()
    let queue = DispatchQueue(label: "test.concurrent.tus", attributes: .concurrent)

    let bothStarted = DispatchGroup()
    bothStarted.enter()
    bothStarted.enter()

    let uploadADone = DispatchSemaphore(value: 0)
    let allFinished = DispatchGroup()
    let outcomeA = LockedBox<FileProviderTusUploadOutcome?>(nil)
    let outcomeB = LockedBox<FileProviderTusUploadOutcome?>(nil)

    allFinished.enter()
    queue.async {
      defer {
        uploadADone.signal()
        allFinished.leave()
      }
      let result = try? dispatcher.executeUpload(transferId: "tx_a", timeoutSeconds: 5.0) {
        bothStarted.leave()
      }
      outcomeA.withValue { $0 = result }
    }

    allFinished.enter()
    queue.async {
      defer { allFinished.leave() }
      let result = try? dispatcher.executeUpload(transferId: "tx_b", timeoutSeconds: 5.0) {
        bothStarted.leave()
      }
      outcomeB.withValue { $0 = result }
    }

    // Wait until both concurrent uploads are registered and in-flight.
    XCTAssertEqual(bothStarted.wait(timeout: .now() + 2.0), .success)
    XCTAssertEqual(dispatcher.activeHandlerCount, 2)

    // Complete upload A first; its defer must remove ONLY tx_a and leave tx_b intact.
    dispatcher.handleEvent(
      eventName: FileProviderTusEventDispatcher.defaultStateChangeEventName,
      body: [
        "transferId": "tx_a",
        "state": "completed",
        "result": ["itemId": "itm_a", "etag": "\"etag-a\""],
      ]
    )
    XCTAssertEqual(uploadADone.wait(timeout: .now() + 2.0), .success)
    XCTAssertEqual(outcomeA.get(), .completed(itemId: "itm_a", etag: "\"etag-a\""))
    XCTAssertEqual(dispatcher.activeHandlerCount, 1)

    // A throwing third transfer must clean up ONLY tx_c without disturbing tx_b.
    struct StartBoom: Error {}
    XCTAssertThrowsError(
      try dispatcher.executeUpload(transferId: "tx_c", timeoutSeconds: 5.0) {
        throw StartBoom()
      }
    )
    XCTAssertEqual(dispatcher.activeHandlerCount, 1)

    // Non-terminal progress/running event for tx_b must keep waiting.
    dispatcher.handleEvent(
      eventName: FileProviderTusEventDispatcher.defaultStateChangeEventName,
      body: ["transferId": "tx_b", "state": "running"]
    )
    XCTAssertEqual(dispatcher.activeHandlerCount, 1)

    // Now deliver 412 conflict to tx_b — must resolve immediately with zero lost event.
    dispatcher.handleEvent(
      eventName: FileProviderTusEventDispatcher.defaultStateChangeEventName,
      body: [
        "transferId": "tx_b",
        "state": "failed",
        "error": ["code": "version_conflict", "httpStatus": 412, "message": "Conflict"],
      ]
    )

    XCTAssertEqual(allFinished.wait(timeout: .now() + 2.0), .success)
    XCTAssertEqual(outcomeB.get(), .versionConflict(currentETag: nil))
    XCTAssertEqual(dispatcher.activeHandlerCount, 0)
  }

  func testTusEventDispatcherMapsPermanentHTTPFailuresAndNonConflict412ToTypedErrors() throws {
    let dispatcher = FileProviderTusEventDispatcher()

    func dispatchFailure(
      transferId: String,
      errorBody: [String: Any]
    ) throws -> FileProviderTusUploadOutcome {
      try dispatcher.executeUpload(transferId: transferId, timeoutSeconds: 2.0) {
        dispatcher.handleEvent(
          eventName: FileProviderTusEventDispatcher.defaultStateChangeEventName,
          body: [
            "transferId": transferId,
            "state": "failed",
            "error": errorBody,
          ]
        )
      }
    }

    // 412 version_conflict -> .versionConflict (TransferErrorInfo.toDictionary emits code/message/httpStatus only).
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_412_vc_plain",
        errorBody: ["code": "version_conflict", "httpStatus": 412, "message": "Changed"]
      ),
      .versionConflict(currentETag: nil)
    )

    // 409 already_exists -> .nameCollision (no longer .offline).
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_409_exists",
        errorBody: ["code": "already_exists", "httpStatus": 409, "message": "Already exists"]
      ),
      .nameCollision
    )

    // 409 storage_job_conflict -> .storageJobConflict.
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_409_busy",
        errorBody: ["code": "storage_job_conflict", "httpStatus": 409, "message": "Storage job running"]
      ),
      .storageJobConflict("Storage job running")
    )

    // Other permanent 409 -> cannotSynchronize.
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_409_other",
        errorBody: ["code": "protected_notes", "httpStatus": 409, "message": "Protected folder"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Protected folder", conflictId: nil))
    }

    // 410 -> noSuchItem (matching StreamingTusFileProviderUploader).
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_410",
        errorBody: ["code": "gone", "httpStatus": 410, "message": "Gone"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .noSuchItem(""))
    }

    // 412 non-conflict codes (tus_version_unsupported, empty code, fallback upload_failed, unknown code)
    // must NOT be misclassified as version conflict.
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_412_tus_ver",
        errorBody: ["code": "tus_version_unsupported", "httpStatus": 412, "message": "Supply Tus-Resumable: 1.0.0."]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Supply Tus-Resumable: 1.0.0.", conflictId: nil))
    }
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_412_empty",
        errorBody: ["code": "", "httpStatus": 412, "message": "Request failed with HTTP 412"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Request failed with HTTP 412", conflictId: nil))
    }
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_412_fallback",
        errorBody: ["code": "upload_failed", "httpStatus": 412, "message": "Request failed with HTTP 412"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Request failed with HTTP 412", conflictId: nil))
    }
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_412_other",
        errorBody: ["code": "precondition_failed", "httpStatus": 412, "message": "Unsupported precondition"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Unsupported precondition", conflictId: nil))
    }

    // 404 -> noSuchItem (required for edit-vs-remote-delete on tus-sized uploads).
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_404",
        errorBody: ["code": "not_found", "httpStatus": 404, "message": "Item not found"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .noSuchItem(""))
    }

    // 403 storage_read_only -> readOnlyServer.
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_403_ro",
        errorBody: ["code": "storage_read_only", "httpStatus": 403, "message": "Read-only storage"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .readOnlyServer)
    }

    // 403 insufficient_quota -> insufficientQuota.
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_403_quota",
        errorBody: ["code": "insufficient_quota", "httpStatus": 403, "message": "Quota exceeded"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .insufficientQuota("Quota exceeded"))
    }

    // 403 generic -> cannotSynchronize.
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_403_forbidden",
        errorBody: ["code": "forbidden", "httpStatus": 403, "message": "Forbidden"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Forbidden", conflictId: nil))
    }

    // 413 body_too_large / upload_length_exceeded -> cannotSynchronize; other 413 -> insufficientQuota.
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_413_body",
        errorBody: ["code": "body_too_large", "httpStatus": 413, "message": "Too large"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Too large", conflictId: nil))
    }
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_413_len",
        errorBody: ["code": "upload_length_exceeded", "httpStatus": 413, "message": "Length exceeded"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Length exceeded", conflictId: nil))
    }
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_413_quota",
        errorBody: ["code": "quota_exceeded", "httpStatus": 413, "message": "Quota full"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .insufficientQuota("Quota full"))
    }

    // 422 invalid_name -> invalidName; other 422 -> cannotSynchronize.
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_422_name",
        errorBody: ["code": "invalid_name", "httpStatus": 422, "message": "Invalid filename"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .invalidName("Invalid filename"))
    }
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_422_other",
        errorBody: ["code": "validation_error", "httpStatus": 422, "message": "Invalid metadata"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Invalid metadata", conflictId: nil))
    }

    // 507 -> insufficientQuota.
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_507",
        errorBody: ["code": "insufficient_storage", "httpStatus": 507, "message": "Storage full"]
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .insufficientQuota("Storage full"))
    }

    // 426 / app_too_old -> appTooOld.
    XCTAssertThrowsError(
      try dispatchFailure(
        transferId: "tx_426",
        errorBody: ["code": "app_too_old", "httpStatus": 426, "message": "Update Outpost"]
      )
    ) { error in
      XCTAssertEqual(
        error as? FileProviderError,
        .appTooOld(minProtocolRevision: nil, serverVersion: nil, message: "Update Outpost")
      )
    }

    // 401 / unauthenticated / refresh_rejected -> .unauthenticated.
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_401",
        errorBody: ["code": "unauthorized", "httpStatus": 401, "message": "Unauthorized"]
      ),
      .unauthenticated
    )
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_unauth",
        errorBody: ["code": "unauthenticated", "message": "Signed out"]
      ),
      .unauthenticated
    )
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_refresh_rej",
        errorBody: ["code": "refresh_rejected", "message": "Refresh rejected"]
      ),
      .unauthenticated
    )

    // Retryable 5xx / 429 / 408 / 409 upload_offset_mismatch / network_error -> .offline.
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_503",
        errorBody: ["code": "service_unavailable", "httpStatus": 503, "message": "Busy"]
      ),
      .offline("Busy")
    )
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_429",
        errorBody: ["code": "rate_limited", "httpStatus": 429, "message": "Slow down"]
      ),
      .offline("Slow down")
    )
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_offset",
        errorBody: ["code": "upload_offset_mismatch", "httpStatus": 409, "message": "Offset mismatch"]
      ),
      .offline("Offset mismatch")
    )
    XCTAssertEqual(
      try dispatchFailure(
        transferId: "tx_net",
        errorBody: ["code": "network_error", "message": "Offline"]
      ),
      .offline("Offline")
    )
  }

  func testMobileTusEventDispatcherPathsHandleNameCollisionStorageBusyAndEditVsRemoteDelete() throws {
    final class ScriptedDispatcherUploader: FileProviderBackgroundUploader, @unchecked Sendable {
      let dispatcher = FileProviderTusEventDispatcher()
      private let lock = NSLock()
      private var nextErrorBody: [String: Any]?

      func setNextError(_ body: [String: Any]) {
        lock.lock()
        nextErrorBody = body
        lock.unlock()
      }

      func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
        let errorBody: [String: Any] = {
          lock.lock()
          defer { lock.unlock() }
          return nextErrorBody ?? ["code": "network_error", "message": "Offline"]
        }()
        return try dispatcher.executeUpload(transferId: request.transferId, timeoutSeconds: 2.0) {
          dispatcher.handleEvent(
            eventName: FileProviderTusEventDispatcher.defaultStateChangeEventName,
            body: [
              "transferId": request.transferId,
              "state": "failed",
              "error": errorBody,
            ]
          )
        }
      }
    }

    let h = makeHarness()
    let dispatcherUploader = ScriptedDispatcherUploader()
    let service = FileProviderService(
      authStore: h.authStore,
      httpClient: h.http,
      stateStore: h.stateStore,
      conflictHandoffStore: h.conflictStore,
      backgroundUploader: dispatcherUploader,
      simpleUploadThresholdBytes: 4,
      clock: { Date(timeIntervalSince1970: 1_800_000_000) }
    )

    let largeCreateURL = try writeTempFile("collision-big.bin", contents: Data("local-big-create-bytes".utf8))
    let largeEditURL = try writeTempFile("edit-big.bin", contents: Data("local-big-edit-bytes".utf8))

    // 1. Offline fileCreate > threshold hitting 409 storage_job_conflict preserves offline-retry behavior.
    dispatcherUploader.setNextError(["code": "network_error", "message": "Offline"])
    let queuedCreate = try service.createItem(
      parentIdentifier: FileProviderConstants.rootIdentifier,
      filename: "collision-big.bin",
      isFolder: false,
      contentsURL: largeCreateURL
    )
    XCTAssertTrue(queuedCreate.queuedOffline)

    dispatcherUploader.setNextError([
      "code": "storage_job_conflict",
      "httpStatus": 409,
      "message": "Storage job running",
    ])
    let busyCreateReplay = service.replayPendingSaves(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(busyCreateReplay.retainedOfflineIds.count, 1)
    XCTAssertTrue(busyCreateReplay.handedOffConflictIds.isEmpty)
    XCTAssertEqual(h.stateStore.listPendingMutations().count, 1)

    // 2. Next replay hits 409 already_exists -> reaches resolveFileCreateCollision and stages name_collision!
    let remoteFileURL = try writeTempFile("remote-collision-big.bin", contents: Data("server-different-bytes".utf8))
    h.http.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"items":[{"id":"itm_remote_big","name":"collision-big.bin","kind":"file","size_bytes":22,"write_etag":"\"etag-rem-1\""}],"has_more":false}"#.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    h.http.onDownload = { _, destURL in
      try FileManager.default.copyItem(at: remoteFileURL, to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"etag-rem-1\""],
        fileURL: destURL
      )
    }
    dispatcherUploader.setNextError([
      "code": "already_exists",
      "httpStatus": 409,
      "message": "An item with this name already exists.",
    ])
    let collisionReplay = service.replayPendingSaves(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(collisionReplay.handedOffConflictIds.count, 1)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
    let collisionEnvelope = try XCTUnwrap(h.conflictStore.listConflictEnvelopes().first)
    XCTAssertEqual(collisionEnvelope.conflictKind, .nameCollision)

    // 3. Offline fileEdit > threshold hitting 409 storage_job_conflict stays retained offline;
    //    then hitting 404 throws noSuchItem and stages edit_vs_remote_delete!
    h.stateStore.saveWriteETag("\"etag-edit-1\"", for: "itm_edit_big", name: "edit-big.bin", parentId: nil)
    dispatcherUploader.setNextError(["code": "network_error", "message": "Offline"])
    let queuedEdit = try service.modifyItem(
      itemIdentifier: "itm_edit_big",
      parentIdentifier: FileProviderConstants.rootIdentifier,
      filename: "edit-big.bin",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-edit-1\"",
      contentsURL: largeEditURL,
      temporaryDirectoryURL: tempDir
    )
    XCTAssertTrue(queuedEdit.queuedOffline)

    dispatcherUploader.setNextError([
      "code": "storage_job_conflict",
      "httpStatus": 409,
      "message": "Storage job running",
    ])
    let busyEditReplay = service.replayPendingSaves(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(busyEditReplay.retainedOfflineIds.count, 1)
    XCTAssertTrue(busyEditReplay.handedOffConflictIds.isEmpty)

    dispatcherUploader.setNextError([
      "code": "not_found",
      "httpStatus": 404,
      "message": "Item deleted remotely",
    ])
    let deletedEditReplay = service.replayPendingSaves(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(deletedEditReplay.handedOffConflictIds.count, 1)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
    let editDeleteEnvelope = try XCTUnwrap(
      h.conflictStore.listConflictEnvelopes().first { $0.itemId == "itm_edit_big" }
    )
    XCTAssertEqual(editDeleteEnvelope.conflictKind, .editVsRemoteDelete)

    // 4. Online modifyItem > threshold hitting 412 version_conflict stages version_conflict via resolve412Conflict!
    h.stateStore.saveWriteETag("\"etag-vc-1\"", for: "itm_vc_big", name: "vc-big.bin", parentId: nil)
    h.http.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items/itm_vc_big" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data(#"{"id":"itm_vc_big","name":"vc-big.bin","kind":"file","size_bytes":22,"write_etag":"\"etag-vc-2\""}"#.utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    dispatcherUploader.setNextError([
      "code": "version_conflict",
      "httpStatus": 412,
      "message": "Remote changed",
    ])
    let vcOutcome = try service.modifyItem(
      itemIdentifier: "itm_vc_big",
      parentIdentifier: FileProviderConstants.rootIdentifier,
      filename: "vc-big.bin",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-vc-1\"",
      contentsURL: largeEditURL,
      temporaryDirectoryURL: tempDir
    )
    guard case .handedOffConflict = vcOutcome.conflictResolution else {
      XCTFail("Expected .handedOffConflict for 412 version_conflict on tus edit, got \(String(describing: vcOutcome.conflictResolution))")
      return
    }
    let vcEnvelope = try XCTUnwrap(
      h.conflictStore.listConflictEnvelopes().first { $0.itemId == "itm_vc_big" }
    )
    XCTAssertEqual(vcEnvelope.conflictKind, .versionConflict)
  }

  // MARK: - 7. Shared Files-Provider Conflict Hand-Off Store Contract (#1289)

  func testConflictHandoffStoreWritesAtomicSchemaCompliantEnvelopesAndVerifiedStagedFiles() throws {
    let handoffRoot = tempDir.appendingPathComponent(
      FileProviderConstants.conflictHandoffDirectoryName,
      isDirectory: true
    )
    let store = FileProviderConflictHandoffStore(rootDirectoryURL: handoffRoot)

    let localBytes = Data("Edited in Apple Files offline".utf8)
    let serverBytes = Data("Edited on Linux desktop".utf8)
    let localSrc = try writeTempFile("local-Spec.md", contents: localBytes)
    let serverSrc = try writeTempFile("server-Spec.md", contents: serverBytes)

    let written = try store.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "fp_cnf_001",
        instanceUrl: "https://OUTPOST.EXAMPLE.COM/app/drive",
        userId: "usr_maya",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_notes_1",
        itemKind: .file,
        itemName: "Spec.md",
        itemPath: "Projects/Spec.md",
        parentId: "fld_projects",
        destinationId: nil,
        previousName: nil,
        mimeType: "text/markdown",
        idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        createdAt: "2026-12-23T10:00:00.000Z",
        localSourceURL: localSrc,
        localModifiedAt: "2026-12-23T09:58:00.000Z",
        localDeviceName: "iPhone 16 Pro",
        localBaseWriteEtag: "\"w-base-1\"",
        serverSourceURL: serverSrc,
        serverWriteEtag: "\"w-server-2\"",
        serverContentSha256: nil,
        serverByteSize: Int64(serverBytes.count),
        serverModifiedAt: "2026-12-23T09:59:00.000Z",
        serverLastModifiedDeviceName: "ThinkPad X1",
        serverLastModifiedSource: "drive"
      )
    )

    // Verify canonical directory layout matching conflict-handoff-schema.ts.
    XCTAssertEqual(written.envelopeURL.path, handoffRoot.appendingPathComponent("conflicts/fp_cnf_001.json").path)
    XCTAssertTrue(FileManager.default.fileExists(atPath: written.envelopeURL.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: written.envelopeURL.path + ".tmp"))

    // Verify backup exclusion on root, conflicts dir, JSON envelope, and staged bytes.
    let envValues = try written.envelopeURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(envValues.isExcludedFromBackup, true)

    // Parse raw JSON and assert exact camelCase keys matching mobile/src/files-provider/conflict-handoff-schema.ts.
    let rawData = try Data(contentsOf: written.envelopeURL)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: rawData) as? [String: Any])
    XCTAssertEqual(json["schemaVersion"] as? Int, 1)
    XCTAssertEqual(json["conflictId"] as? String, "fp_cnf_001")
    XCTAssertEqual(json["instanceUrl"] as? String, "https://outpost.example.com")
    XCTAssertEqual(json["userId"] as? String, "usr_maya")
    XCTAssertEqual(json["source"] as? String, "ios_file_provider")
    XCTAssertEqual(json["conflictKind"] as? String, "version_conflict")
    XCTAssertEqual(json["mutationKind"] as? String, "file_edit")
    XCTAssertEqual(json["itemId"] as? String, "itm_notes_1")
    XCTAssertEqual(json["itemKind"] as? String, "file")
    XCTAssertEqual(json["itemName"] as? String, "Spec.md")
    XCTAssertEqual(json["itemPath"] as? String, "Projects/Spec.md")
    XCTAssertEqual(json["parentId"] as? String, "fld_projects")
    XCTAssertEqual(json["mimeType"] as? String, "text/markdown")
    XCTAssertEqual(json["idempotencyKey"] as? String, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    XCTAssertEqual(json["createdAt"] as? String, "2026-12-23T10:00:00.000Z")

    let localVersion = try XCTUnwrap(json["localVersion"] as? [String: Any])
    XCTAssertEqual(localVersion["relativePath"] as? String, "files/fp_cnf_001/local-Spec.md")
    XCTAssertEqual(localVersion["contentText"] as? String, "Edited in Apple Files offline")
    XCTAssertEqual(localVersion["byteSize"] as? Int, localBytes.count)
    XCTAssertEqual(localVersion["modifiedAt"] as? String, "2026-12-23T09:58:00.000Z")
    XCTAssertEqual(localVersion["deviceName"] as? String, "iPhone 16 Pro")
    XCTAssertEqual(localVersion["baseWriteEtag"] as? String, "\"w-base-1\"")

    let stagedLocalURL = handoffRoot.appendingPathComponent("files/fp_cnf_001/local-Spec.md")
    XCTAssertEqual(try Data(contentsOf: stagedLocalURL), localBytes)
    XCTAssertEqual(
      localVersion["contentSha256"] as? String,
      try FileProviderByteComparator.sha256Hex(ofFileAt: stagedLocalURL)
    )

    let serverVersion = try XCTUnwrap(json["serverVersion"] as? [String: Any])
    XCTAssertEqual(serverVersion["relativePath"] as? String, "files/fp_cnf_001/server-Spec.md")
    XCTAssertEqual(serverVersion["contentText"] as? String, "Edited on Linux desktop")
    XCTAssertEqual(serverVersion["byteSize"] as? Int, serverBytes.count)
    XCTAssertEqual(serverVersion["writeEtag"] as? String, "\"w-server-2\"")
    XCTAssertEqual(serverVersion["modifiedAt"] as? String, "2026-12-23T09:59:00.000Z")
    XCTAssertEqual(serverVersion["lastModifiedDeviceName"] as? String, "ThinkPad X1")
    XCTAssertEqual(serverVersion["lastModifiedSource"] as? String, "drive")

    let stagedServerURL = handoffRoot.appendingPathComponent("files/fp_cnf_001/server-Spec.md")
    XCTAssertEqual(try Data(contentsOf: stagedServerURL), serverBytes)
    XCTAssertEqual(
      serverVersion["contentSha256"] as? String,
      try FileProviderByteComparator.sha256Hex(ofFileAt: stagedServerURL)
    )

    XCTAssertEqual(store.listConflictEnvelopes().count, 1)
    try store.clearAll()
    XCTAssertFalse(FileManager.default.fileExists(atPath: handoffRoot.path))
  }

  func testInstanceURLResolverNormalizesIPv6LoopbackHostsCleanly() {
    XCTAssertEqual(
      FileProviderInstanceURLResolver.normalizeOrigin("http://[::1]:8080/app/"),
      "http://[::1]:8080"
    )
    XCTAssertEqual(
      FileProviderInstanceURLResolver.normalizeOrigin("http://[::1]:80"),
      "http://[::1]"
    )
    XCTAssertEqual(
      FileProviderInstanceURLResolver.normalizeOrigin("http://[::1]"),
      "http://[::1]"
    )
    XCTAssertEqual(
      FileProviderInstanceURLResolver.normalizeOrigin("https://[::1]:443/"),
      "https://[::1]"
    )
    XCTAssertEqual(
      FileProviderInstanceURLResolver.normalizeOrigin("https://[::1]:8443/"),
      "https://[::1]:8443"
    )
    XCTAssertNil(FileProviderInstanceURLResolver.normalizeOrigin("http://[2001:db8::1]:8080"))

    let resolved = FileProviderInstanceURLResolver.resolve(
      instanceUrl: "http://[::1]:8080",
      apiPath: "/api/v1/drive/items",
      queryItems: [URLQueryItem(name: "limit", value: "50")]
    )
    XCTAssertEqual(resolved?.absoluteString, "http://[::1]:8080/api/v1/drive/items?limit=50")
  }

  func testConflictHandoffStoreAcceptsLoopbackHttpOriginsRejectsRemoteHttpAndRemovesPerConflict() throws {
    let handoffRoot = tempDir.appendingPathComponent(
      FileProviderConstants.conflictHandoffDirectoryName,
      isDirectory: true
    )
    let store = FileProviderConflictHandoffStore(rootDirectoryURL: handoffRoot)
    let localFileA = try writeTempFile("loopback-a.md", contents: Data("local-a".utf8))
    let serverFileA = try writeTempFile("server-a.md", contents: Data("server-a".utf8))
    let localFileB = try writeTempFile("loopback-b.md", contents: Data("local-b".utf8))

    // Accepts ADR-0002 loopback http:// origins (127.0.0.1, localhost, [::1])
    let loopbackCases: [(id: String, rawOrigin: String, expectedOrigin: String, localURL: URL, serverURL: URL?)] = [
      ("cnf_ipv4", "http://127.0.0.1:8080/drive", "http://127.0.0.1:8080", localFileA, serverFileA),
      ("cnf_localhost", "http://LOCALHOST:3000/", "http://localhost:3000", localFileB, nil),
      ("cnf_ipv6", "http://[::1]:9090/", "http://[::1]:9090", localFileB, nil),
    ]

    for item in loopbackCases {
      let written = try store.writeConflict(
        FileProviderConflictWriteInput(
          conflictId: item.id,
          instanceUrl: item.rawOrigin,
          userId: "usr_local",
          conflictKind: .versionConflict,
          mutationKind: .fileEdit,
          itemId: "itm_\(item.id)",
          itemKind: .file,
          itemName: "notes.md",
          idempotencyKey: "idem-\(item.id)",
          createdAt: "2026-12-24T10:00:00.000Z",
          localSourceURL: item.localURL,
          localModifiedAt: "2026-12-24T09:59:00.000Z",
          serverSourceURL: item.serverURL
        )
      )
      XCTAssertEqual(written.envelope.instanceUrl, item.expectedOrigin)
    }

    // Still rejects non-loopback plain http:// origins
    XCTAssertThrowsError(
      try store.writeConflict(
        FileProviderConflictWriteInput(
          conflictId: "cnf_remote_http",
          instanceUrl: "http://outpost.example.com",
          userId: "usr_local",
          conflictKind: .versionConflict,
          mutationKind: .fileEdit,
          itemId: "itm_bad",
          itemKind: .file,
          itemName: "notes.md",
          idempotencyKey: "idem-bad",
          createdAt: "2026-12-24T10:00:00.000Z",
          localModifiedAt: "2026-12-24T09:59:00.000Z"
        )
      )
    )

    XCTAssertEqual(store.listConflictEnvelopes().map(\.conflictId).sorted(), ["cnf_ipv4", "cnf_ipv6", "cnf_localhost"])

    // Per-conflict removal removes ONLY the target envelope + staged files directory.
    let removed = try store.removeConflict(conflictId: "cnf_ipv4")
    XCTAssertTrue(removed)
    XCTAssertFalse(FileManager.default.fileExists(atPath: handoffRoot.appendingPathComponent("conflicts/cnf_ipv4.json").path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: handoffRoot.appendingPathComponent("files/cnf_ipv4").path))

    // Sibling conflicts and their staged files stay completely intact.
    XCTAssertEqual(store.listConflictEnvelopes().map(\.conflictId).sorted(), ["cnf_ipv6", "cnf_localhost"])
    XCTAssertTrue(FileManager.default.fileExists(atPath: handoffRoot.appendingPathComponent("files/cnf_localhost/local-notes.md").path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: handoffRoot.appendingPathComponent("files/cnf_ipv6/local-notes.md").path))

    // Removing a missing or invalid/traversal conflict ID is a safe no-op returning false.
    XCTAssertFalse(try store.removeConflict(conflictId: "cnf_ipv4"))
    XCTAssertFalse(try store.removeConflict(conflictId: "does_not_exist"))
    XCTAssertFalse(try store.removeConflict(conflictId: "../.."))
    XCTAssertEqual(store.listConflictEnvelopes().map(\.conflictId).sorted(), ["cnf_ipv6", "cnf_localhost"])
  }

  func testStateStoreQueuesUnifiedCausalMutationsAndChainsServerIdsAndWriteETags() throws {
    let store = FileProviderStateStore(
      rootDirectoryURL: tempDir.appendingPathComponent("fp-causal-state", isDirectory: true)
    )
    let fileV1 = try writeTempFile("plan-v1.md", contents: Data("# Draft v1".utf8))
    let fileV2 = try writeTempFile("plan-v2.md", contents: Data("# Draft v2".utf8))

    // 1. Offline folder create
    let folderMut = try store.enqueuePendingMutation(
      mutationId: "mut_fld_1",
      kind: .folderCreate,
      itemId: "\(FileProviderConstants.pendingItemPrefix)fld_1",
      isFolder: true,
      parentId: nil,
      destinationId: nil,
      name: "Trip",
      previousName: nil,
      mimeType: nil,
      baseWriteETag: nil,
      sourceFileURL: nil,
      idempotencyKey: "idem_fld_1",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice"
    )

    // 2. Offline file create inside that offline folder
    let fileCreateMut = try store.enqueuePendingMutation(
      mutationId: "mut_file_1",
      kind: .fileCreate,
      itemId: "\(FileProviderConstants.pendingItemPrefix)file_1",
      isFolder: false,
      parentId: folderMut.itemId,
      destinationId: nil,
      name: "plan.md",
      previousName: nil,
      mimeType: "text/markdown",
      baseWriteETag: nil,
      sourceFileURL: fileV1,
      idempotencyKey: "idem_file_1",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      dependsOnIds: [folderMut.id]
    )

    // 3. Offline edit -> rename -> move -> trash on that same offline-created file
    let fileEditMut = try store.enqueuePendingMutation(
      mutationId: "mut_edit_1",
      kind: .fileEdit,
      itemId: fileCreateMut.itemId,
      isFolder: false,
      parentId: folderMut.itemId,
      destinationId: nil,
      name: "plan.md",
      previousName: nil,
      mimeType: "text/markdown",
      baseWriteETag: nil,
      sourceFileURL: fileV2,
      idempotencyKey: "idem_edit_1",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      dependsOnIds: [fileCreateMut.id]
    )

    let renameMut = try store.enqueuePendingMutation(
      mutationId: "mut_ren_1",
      kind: .itemRename,
      itemId: fileCreateMut.itemId,
      isFolder: false,
      parentId: folderMut.itemId,
      destinationId: nil,
      name: "itinerary.md",
      previousName: "plan.md",
      mimeType: "text/markdown",
      baseWriteETag: nil,
      sourceFileURL: nil,
      idempotencyKey: "idem_ren_1",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      dependsOnIds: [fileEditMut.id]
    )

    let moveMut = try store.enqueuePendingMutation(
      mutationId: "mut_mov_1",
      kind: .itemMove,
      itemId: fileCreateMut.itemId,
      isFolder: false,
      parentId: folderMut.itemId,
      destinationId: "fld_archive",
      name: "itinerary.md",
      previousName: nil,
      mimeType: "text/markdown",
      baseWriteETag: nil,
      sourceFileURL: nil,
      idempotencyKey: "idem_mov_1",
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      dependsOnIds: [renameMut.id]
    )

    let ordered = store.listPendingMutations()
    XCTAssertEqual(ordered.map(\.id), [folderMut.id, fileCreateMut.id, fileEditMut.id, renameMut.id, moveMut.id])
    XCTAssertEqual(ordered.map(\.sequence), [1, 2, 3, 4, 5])

    // Apply folder create server mapping -> child file create/edit/rename/move get parentId = "fld_srv_1"
    try store.applyCausalCompletion(
      completedMutationId: folderMut.id,
      localItemId: folderMut.itemId,
      serverItemId: "fld_srv_1",
      isFolder: true,
      updatedName: "Trip",
      updatedParentId: nil,
      updatedWriteETag: nil,
      updatedContentSha256: nil
    )
    XCTAssertEqual(store.resolveServerId(for: folderMut.itemId), "fld_srv_1")
    let afterFolder = store.listPendingMutations()
    XCTAssertEqual(afterFolder.first(where: { $0.id == fileCreateMut.id })?.parentId, "fld_srv_1")
    XCTAssertTrue(afterFolder.first(where: { $0.id == fileCreateMut.id })?.dependsOnIds.isEmpty == true)

    // Apply file create server mapping + initial write_etag -> edit/rename/move get server ID + write_etag "\"e1\""
    try store.applyCausalCompletion(
      completedMutationId: fileCreateMut.id,
      localItemId: fileCreateMut.itemId,
      serverItemId: "itm_srv_1",
      isFolder: false,
      updatedName: "plan.md",
      updatedParentId: "fld_srv_1",
      updatedWriteETag: "\"e1\"",
      updatedContentSha256: "sha_v1"
    )
    let afterCreate = store.listPendingMutations()
    XCTAssertEqual(afterCreate.first(where: { $0.id == fileEditMut.id })?.itemId, "itm_srv_1")
    XCTAssertEqual(afterCreate.first(where: { $0.id == fileEditMut.id })?.baseWriteETag, "\"e1\"")
    XCTAssertEqual(afterCreate.first(where: { $0.id == renameMut.id })?.itemId, "itm_srv_1")
    XCTAssertEqual(afterCreate.first(where: { $0.id == renameMut.id })?.baseWriteETag, "\"e1\"")

    // Apply file edit updated write_etag "\"e2\"" -> rename/move chain "\"e2\""
    try store.applyCausalCompletion(
      completedMutationId: fileEditMut.id,
      localItemId: "itm_srv_1",
      serverItemId: "itm_srv_1",
      isFolder: false,
      updatedName: "plan.md",
      updatedParentId: "fld_srv_1",
      updatedWriteETag: "\"e2\"",
      updatedContentSha256: "sha_v2"
    )
    let afterEdit = store.listPendingMutations()
    XCTAssertEqual(afterEdit.first(where: { $0.id == renameMut.id })?.baseWriteETag, "\"e2\"")
    XCTAssertEqual(afterEdit.first(where: { $0.id == moveMut.id })?.baseWriteETag, "\"e2\"")
    XCTAssertEqual(afterEdit.first(where: { $0.id == renameMut.id })?.name, "itinerary.md")

    // Persist S3 pending job ID and verify round-trip
    try store.updatePendingMutation(id: moveMut.id) { current in
      current.withPendingJobId("job_s3_move_1")
    }
    XCTAssertEqual(store.listPendingMutations().first(where: { $0.id == moveMut.id })?.pendingJobId, "job_s3_move_1")
  }

  // MARK: - 7b. Issue #1612 Offline Drive Convergence Tests

  func testStopTransientAbortsPassOn4295xxAndNetworkWhileStorageJobConflictSkipsOnlyBusySubtree() throws {
    // 1. 429, 5xx, network errors, and tus .offline MUST abort the drain pass immediately without touching remaining items.
    for scenario in ["429", "502", "network", "tus_offline"] {
      let h = makeHarness(
        signedIn: true,
        capabilities: ["drive_write_etag", "drive_mutation_preconditions"],
        simpleUploadThresholdBytes: 16
      )
      try h.service.clearState()
      h.stateStore.saveWriteETag("\"etag-a1\"", for: "itm_a", name: "a.txt", parentId: "fld_a")
      h.stateStore.saveWriteETag("\"etag-b1\"", for: "itm_b", name: "b.txt", parentId: "fld_b")

      h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
      h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }
      h.tus.handler = { _ in .offline("offline") }
      if scenario == "tus_offline" {
        let bigA = try writeTempFile("big-a-\(scenario).bin", contents: Data(repeating: 0xAA, count: 64))
        _ = try h.service.modifyItem(
          itemIdentifier: "itm_a",
          parentIdentifier: "fld_a",
          filename: "a.txt",
          parentChanged: false,
          filenameChanged: false,
          contentsChanged: true,
          baseWriteETag: "\"etag-a1\"",
          contentsURL: bigA,
          temporaryDirectoryURL: tempDir
        )
      } else {
        _ = try h.service.modifyItem(
          itemIdentifier: "itm_a",
          parentIdentifier: "fld_a",
          filename: "a-new.txt",
          parentChanged: false,
          filenameChanged: true,
          contentsChanged: false,
          baseWriteETag: "\"etag-a1\"",
          contentsURL: nil,
          temporaryDirectoryURL: tempDir
        )
      }
      _ = try h.service.modifyItem(
        itemIdentifier: "itm_b",
        parentIdentifier: "fld_b",
        filename: "b-new.txt",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: "\"etag-b1\"",
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )

      let attemptedPaths = LockedBox<[String]>([])
      h.tus.handler = { _ in
        attemptedPaths.withValue { $0.append("tus:itm_a") }
        return .offline("network drop")
      }
      h.http.onSend = { request in
        attemptedPaths.withValue { $0.append(request.url.path) }
        switch scenario {
        case "429":
          return FileProviderHttpResponse(statusCode: 429, body: Data("{\"code\":\"rate_limited\"}".utf8))
        case "502":
          return FileProviderHttpResponse(statusCode: 502, body: Data("Bad Gateway".utf8))
        default:
          throw URLError(.notConnectedToInternet)
        }
      }

      let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      let expectedFirst = (scenario == "tus_offline") ? "tus:itm_a" : "/api/v1/drive/items/itm_a"
      XCTAssertEqual(attemptedPaths.get(), [expectedFirst], "Scenario \(scenario) must abort pass after first transient error")
      XCTAssertTrue(summary.succeededIds.isEmpty, "Scenario \(scenario) must not succeed any later items")
      XCTAssertEqual(summary.retainedOfflineIds.count, 2, "Scenario \(scenario) must retain all pending items")
      XCTAssertEqual(h.stateStore.listPendingMutations().count, 2)
    }

    // 2. 409 storage_job_conflict skips ONLY the busy item + dependents while independent subtree completes,
    //    preserving the exact same Idempotency-Key and staging zero conflicts.
    let h = makeHarness(
      signedIn: true,
      capabilities: ["drive_write_etag", "drive_mutation_preconditions"],
      simpleUploadThresholdBytes: 16
    )
    try h.service.clearState()
    h.stateStore.saveWriteETag("\"etag-busy-1\"", for: "itm_busy", name: "busy.txt", parentId: "fld_1")
    h.stateStore.saveWriteETag("\"etag-big-1\"", for: "itm_big", name: "big.bin", parentId: "fld_2")
    h.stateStore.saveWriteETag("\"etag-free-1\"", for: "itm_free", name: "free.txt", parentId: "fld_3")

    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }
    h.tus.handler = { _ in .offline("offline") }

    // Busy subtree 1: rename -> move on itm_busy
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_busy",
      parentIdentifier: "fld_1",
      filename: "busy-renamed.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-busy-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_busy",
      parentIdentifier: "fld_dest",
      filename: "busy-renamed.txt",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"etag-busy-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    // Busy subtree 2: large tus edit on itm_big
    let bigFile = try writeTempFile("big-busy.bin", contents: Data(repeating: 0xAB, count: 64))
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_big",
      parentIdentifier: "fld_2",
      filename: "big.bin",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-big-1\"",
      contentsURL: bigFile,
      temporaryDirectoryURL: tempDir
    )
    // Independent item: rename on itm_free
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_free",
      parentIdentifier: "fld_3",
      filename: "free-renamed.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-free-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )

    let busyRenameKeyBefore = try XCTUnwrap(h.stateStore.listPendingMutations().first(where: { $0.itemId == "itm_busy" && $0.kind == .itemRename })?.idempotencyKey)
    let busyKeysSeen = LockedBox<[String]>([])
    let moveCalled = LockedBox(false)

    h.tus.handler = { _ in .storageJobConflict("S3 job busy") }
    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_busy" {
        if let key = request.headers["Idempotency-Key"] {
          busyKeysSeen.withValue { $0.append(key) }
        }
        return FileProviderHttpResponse(
          statusCode: 409,
          body: Data("{\"status\":409,\"code\":\"storage_job_conflict\",\"detail\":\"Storage job running\"}".utf8)
        )
      }
      if request.url.path == "/api/v1/drive/items/transfer" {
        moveCalled.withValue { $0 = true }
        return FileProviderHttpResponse(statusCode: 500)
      }
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_free" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_free\",\"parent_id\":\"fld_3\",\"name\":\"free-renamed.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-free-2\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let pass1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass1.succeededIds.count, 1, "Independent itm_free must succeed while busy subtrees are skipped")
    XCTAssertEqual(pass1.retainedOfflineIds.count, 3, "Busy rename + dependent move + busy tus edit must stay queued")
    XCTAssertTrue(pass1.handedOffConflictIds.isEmpty, "storage_job_conflict must NEVER stage a Sync Conflict")
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)
    XCTAssertFalse(moveCalled.get(), "Dependent move must stay blocked behind busy rename")
    XCTAssertEqual(busyKeysSeen.get(), [busyRenameKeyBefore])

    // Verify Idempotency-Key stayed identical for the next retry
    let busyRenameKeyAfter = try XCTUnwrap(h.stateStore.listPendingMutations().first(where: { $0.itemId == "itm_busy" && $0.kind == .itemRename })?.idempotencyKey)
    XCTAssertEqual(busyRenameKeyAfter, busyRenameKeyBefore)

    // 3. 412 tus_version_unsupported must NEVER stage a Sync Conflict.
    h.http.onSend = { _ in
      FileProviderHttpResponse(
        statusCode: 412,
        body: Data("{\"status\":412,\"code\":\"tus_version_unsupported\",\"detail\":\"Unsupported tus version\"}".utf8)
      )
    }
    h.tus.handler = { _ in .storageJobConflict("still busy") }
    let pass2 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertTrue(pass2.handedOffConflictIds.isEmpty, "Non-version 412 must NOT stage a Sync Conflict")
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes().isEmpty)
  }

  func testTransitiveFolderTrashDependencyAndSlotVacatingOrdering() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETags(from: [
      FileProviderDriveItem(id: "fld_root", parentId: nil, name: "RootDir", kind: "folder", sizeBytes: 0),
      FileProviderDriveItem(id: "fld_sub", parentId: "fld_root", name: "SubDir", kind: "folder", sizeBytes: 0),
      FileProviderDriveItem(id: "itm_grandchild", parentId: "fld_sub", name: "leaf.txt", kind: "file", sizeBytes: 5, writeETag: "\"etag-leaf-1\""),
      FileProviderDriveItem(id: "fld_slot", parentId: nil, name: "SlotDir", kind: "folder", sizeBytes: 0),
      FileProviderDriveItem(id: "itm_old", parentId: "fld_slot", name: "Report.md", kind: "file", sizeBytes: 5, writeETag: "\"etag-old-1\""),
      FileProviderDriveItem(id: "itm_mover", parentId: "fld_slot", name: "Budget.csv", kind: "file", sizeBytes: 5, writeETag: "\"etag-mov-1\""),
      FileProviderDriveItem(id: "itm_other", parentId: "fld_slot", name: "Draft.csv", kind: "file", sizeBytes: 5, writeETag: "\"etag-oth-1\""),
    ])

    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }

    // A. Transitive descendant: edit grandchild inside fld_sub inside fld_root, then Trash fld_root!
    let leafEditURL = try writeTempFile("leaf-edit.txt", contents: Data("updated leaf".utf8))
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_grandchild",
      parentIdentifier: "fld_sub",
      filename: "leaf.txt",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-leaf-1\"",
      contentsURL: leafEditURL,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.deleteItem(itemIdentifier: "fld_root")

    // B. Slot-vacating via rename: rename Report.md -> Report-old.md, then create report.md (case-insensitive) in fld_slot!
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_old",
      parentIdentifier: "fld_slot",
      filename: "Report-old.md",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-old-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    let newReportURL = try writeTempFile("report-new.md", contents: Data("new report".utf8))
    _ = try h.service.createItem(
      parentIdentifier: "fld_slot",
      filename: "report.md",
      isFolder: false,
      contentsURL: newReportURL
    )

    // C. Slot-vacating via move: move Budget.csv out of fld_slot -> fld_archive, then rename Draft.csv -> Budget.csv in fld_slot!
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_mover",
      parentIdentifier: "fld_archive",
      filename: "Budget.csv",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"etag-mov-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_other",
      parentIdentifier: "fld_slot",
      filename: "Budget.csv",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-oth-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )

    let queued = h.stateStore.listPendingMutations()
    let leafMut = try XCTUnwrap(queued.first(where: { $0.itemId == "itm_grandchild" }))
    let rootTrashMut = try XCTUnwrap(queued.first(where: { $0.itemId == "fld_root" && $0.kind == .itemTrash }))
    let renameOldMut = try XCTUnwrap(queued.first(where: { $0.itemId == "itm_old" && $0.kind == .itemRename }))
    let createReportMut = try XCTUnwrap(queued.first(where: { $0.kind == .fileCreate && $0.name == "report.md" }))
    let moveOutMut = try XCTUnwrap(queued.first(where: { $0.itemId == "itm_mover" && $0.kind == .itemMove }))
    let claimBudgetMut = try XCTUnwrap(queued.first(where: { $0.itemId == "itm_other" && $0.kind == .itemRename }))

    XCTAssertTrue(rootTrashMut.dependsOnIds.contains(leafMut.id), "Folder trash must transitively depend on grandchild edit")
    XCTAssertTrue(createReportMut.dependsOnIds.contains(renameOldMut.id), "Create claiming vacated slot must depend on slot-vacating rename")
    XCTAssertTrue(claimBudgetMut.dependsOnIds.contains(moveOutMut.id), "Rename claiming vacated slot must depend on slot-vacating move")

    // Pass 1: block leaf edit, renameOld, and moveOut with 409 storage_job_conflict -> NONE of their dependents may fire!
    let fired = LockedBox<[String]>([])
    h.http.onUpload = { request, _ in
      let name = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?
        .queryItems?.first(where: { $0.name == "name" })?.value ?? ""
      fired.withValue { $0.append("upload:\(name)") }
      return FileProviderHttpResponse(statusCode: 409, body: Data("{\"code\":\"storage_job_conflict\"}".utf8))
    }
    h.http.onSend = { request in
      fired.withValue { $0.append("\(request.method):\(request.url.path)") }
      return FileProviderHttpResponse(statusCode: 409, body: Data("{\"code\":\"storage_job_conflict\"}".utf8))
    }

    let pass1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass1.retainedOfflineIds.count, 6)
    XCTAssertFalse(fired.get().contains("POST:/api/v1/drive/trash/impact"), "Grandparent trash must NOT fire while grandchild edit is pending")
    XCTAssertFalse(fired.get().contains("upload:report.md"), "Slot-claiming create must NOT fire while slot-vacating rename is pending")
    XCTAssertFalse(fired.get().contains("PATCH:/api/v1/drive/items/itm_other"), "Slot-claiming rename must NOT fire while slot-vacating move is pending")

    // Pass 2: everything succeeds in strict causal order!
    fired.withValue { $0.removeAll() }
    h.http.onUpload = { request, _ in
      let name = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?
        .queryItems?.first(where: { $0.name == "name" })?.value ?? ""
      fired.withValue { $0.append("upload:\(name)") }
      if name == "leaf.txt" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_grandchild\",\"parent_id\":\"fld_sub\",\"name\":\"leaf.txt\",\"kind\":\"file\",\"size_bytes\":12,\"write_etag\":\"\\\"etag-leaf-2\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(
        statusCode: 201,
        body: Data("{\"id\":\"itm_report_new\",\"parent_id\":\"fld_slot\",\"name\":\"report.md\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-rep-1\\\"\"}".utf8)
      )
    }
    h.http.onSend = { request in
      fired.withValue { $0.append("\(request.method):\(request.url.path)") }
      if request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":0,\"affected_item_count\":1}".utf8))
      }
      if request.url.path == "/api/v1/drive/trash" {
        return FileProviderHttpResponse(statusCode: 204)
      }
      if request.url.path == "/api/v1/drive/items/itm_old" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_old\",\"parent_id\":\"fld_slot\",\"name\":\"Report-old.md\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-old-2\\\"\"}".utf8)
        )
      }
      if request.url.path == "/api/v1/drive/items/transfer" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"items\":[{\"id\":\"itm_mover\",\"parent_id\":\"fld_archive\",\"name\":\"Budget.csv\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-mov-2\\\"\"}]}".utf8)
        )
      }
      if request.url.path == "/api/v1/drive/items/itm_other" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_other\",\"parent_id\":\"fld_slot\",\"name\":\"Budget.csv\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-oth-2\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let pass2 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass2.succeededIds.count, 6)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
    let order = fired.get()
    let leafIdx = try XCTUnwrap(order.firstIndex(of: "upload:leaf.txt"))
    let trashIdx = try XCTUnwrap(order.firstIndex(of: "POST:/api/v1/drive/trash"))
    XCTAssertLessThan(leafIdx, trashIdx)
    let renameOldIdx = try XCTUnwrap(order.firstIndex(of: "PATCH:/api/v1/drive/items/itm_old"))
    let createRepIdx = try XCTUnwrap(order.firstIndex(of: "upload:report.md"))
    XCTAssertLessThan(renameOldIdx, createRepIdx)
    let moveOutIdx = try XCTUnwrap(order.firstIndex(of: "POST:/api/v1/drive/items/transfer"))
    let claimBudgetIdx = try XCTUnwrap(order.firstIndex(of: "PATCH:/api/v1/drive/items/itm_other"))
    XCTAssertLessThan(moveOutIdx, claimBudgetIdx)
  }

  func testLocalDiskPathEtagShiftRecoveryAndPersistedOneShotGuard() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    let baseBytes = Data("original file content before local disk parent move".utf8)
    let baseURL = try writeTempFile("base-local.md", contents: baseBytes)
    let baseSha = try FileProviderByteComparator.sha256Hex(ofFileAt: baseURL)

    let editedBytes = Data("updated file content written offline".utf8)
    let editedURL = try writeTempFile("edited-local.md", contents: editedBytes)

    // Cache file with base write_etag AND base content_sha256 (captured before offline edit).
    h.stateStore.saveWriteETags(from: [
      FileProviderDriveItem(
        id: "itm_shift",
        parentId: "fld_old",
        name: "notes.md",
        kind: "file",
        sizeBytes: Int64(baseBytes.count),
        writeETag: "\"etag-path-v1\"",
        contentSha256: baseSha
      ),
      FileProviderDriveItem(
        id: "itm_guard",
        parentId: "fld_old",
        name: "guard.md",
        kind: "file",
        sizeBytes: Int64(baseBytes.count),
        writeETag: "\"etag-guard-v1\"",
        contentSha256: baseSha
      ),
    ])

    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }

    _ = try h.service.modifyItem(
      itemIdentifier: "itm_shift",
      parentIdentifier: "fld_old",
      filename: "notes.md",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-path-v1\"",
      contentsURL: editedURL,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_guard",
      parentIdentifier: "fld_old",
      filename: "guard-renamed.md",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-guard-v1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )

    // 1. itm_shift: first upload gets 412; live GET shows shifted write_etag "\"etag-path-v2\"" in moved parent "fld_moved"
    //    with unchanged content_sha256 == baseSha -> recovers once with rotated Idempotency-Key and succeeds!
    // 2. itm_guard: first PATCH gets 412 -> recovers once (persisting pathEtagRecovered = true) -> second PATCH ALSO gets 412 ->
    //    MUST NOT loop and MUST hand off a genuine version_conflict!
    let uploadIfMatches = LockedBox<[String]>([])
    let uploadKeys = LockedBox<[String]>([])
    let uploadParents = LockedBox<[String?]>([])
    let guardPatchCount = LockedBox(0)

    h.http.onUpload = { request, _ in
      let ifMatch = request.headers["If-Match"] ?? ""
      let key = request.headers["Idempotency-Key"] ?? ""
      let parent = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?
        .queryItems?.first(where: { $0.name == "parent_id" })?.value
      uploadIfMatches.withValue { $0.append(ifMatch) }
      uploadKeys.withValue { $0.append(key) }
      uploadParents.withValue { $0.append(parent) }
      if ifMatch == "\"etag-path-v1\"" {
        return FileProviderHttpResponse(statusCode: 412, body: Data("{\"status\":412,\"code\":\"version_conflict\"}".utf8))
      }
      XCTAssertEqual(ifMatch, "\"etag-path-v2\"")
      return FileProviderHttpResponse(
        statusCode: 200,
        body: Data("{\"id\":\"itm_shift\",\"parent_id\":\"fld_moved\",\"name\":\"notes.md\",\"kind\":\"file\",\"size_bytes\":\(editedBytes.count),\"write_etag\":\"\\\"etag-path-v3\\\"\"}".utf8)
      )
    }
    h.http.onSend = { request in
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_shift" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_shift\",\"parent_id\":\"fld_moved\",\"name\":\"notes.md\",\"kind\":\"file\",\"size_bytes\":\(baseBytes.count),\"write_etag\":\"\\\"etag-path-v2\\\"\",\"content_sha256\":\"\(baseSha)\"}".utf8)
        )
      }
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_guard" {
        guardPatchCount.withValue { $0 += 1 }
        return FileProviderHttpResponse(statusCode: 412, body: Data("{\"status\":412,\"code\":\"version_conflict\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_guard" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_guard\",\"parent_id\":\"fld_moved\",\"name\":\"guard.md\",\"kind\":\"file\",\"size_bytes\":\(baseBytes.count),\"write_etag\":\"\\\"etag-guard-v2\\\"\",\"content_sha256\":\"\(baseSha)\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(summary.succeededIds.count, 1)
    XCTAssertEqual(summary.handedOffConflictIds.count, 1)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)

    XCTAssertEqual(uploadIfMatches.get(), ["\"etag-path-v1\"", "\"etag-path-v2\""])
    XCTAssertEqual(uploadParents.get(), ["fld_old", "fld_moved"])
    XCTAssertEqual(uploadKeys.get().count, 2)
    if uploadKeys.get().count == 2 {
      XCTAssertNotEqual(uploadKeys.get()[0], uploadKeys.get()[1], "Path-ETag recovery must rotate Idempotency-Key")
    }
    XCTAssertEqual(guardPatchCount.get(), 2, "One-shot pathEtagRecovered guard must allow exactly one recovery retry")
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().first?.conflictKind, .versionConflict)

    // 3. Legacy PendingDriveMutation JSON without `pathEtagRecovered` or `jobMissingRetries` decodes cleanly with defaults.
    let legacyJSON = """
    {
      "id": "mut_legacy_1",
      "sequence": 1,
      "kind": "file_edit",
      "itemId": "itm_leg",
      "isFolder": false,
      "name": "leg.md",
      "idempotencyKey": "idem_leg",
      "instanceUrl": "https://outpost.example.com",
      "userId": "usr_alice",
      "createdAt": "2026-12-23T10:00:00Z",
      "heldForActiveShareLinks": false,
      "observedActiveShareCount": 0,
      "confirmedActiveShareCount": 0,
      "dependsOnIds": []
    }
    """
    let decodedLegacy = try JSONDecoder().decode(PendingDriveMutation.self, from: Data(legacyJSON.utf8))
    XCTAssertFalse(decodedLegacy.pathEtagRecovered)
    XCTAssertEqual(decodedLegacy.jobMissingRetries, 0)
  }

  func testS3JobFailureClearsJobIdRotatesKeyInspectsLiveStateWithoutSubstringMatching() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-div-1\"", for: "itm_div", name: "div.txt", parentId: "fld_1")
    h.stateStore.saveWriteETag("\"etag-col-1\"", for: "itm_col", name: "col.txt", parentId: "fld_2")
    h.stateStore.saveWriteETag("\"etag-non-1\"", for: "itm_non", name: "non.txt", parentId: "fld_3")

    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_div",
      parentIdentifier: "fld_1",
      filename: "div-new.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-div-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_col",
      parentIdentifier: "fld_dest",
      filename: "col.txt",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"etag-col-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_non",
      parentIdentifier: "fld_3",
      filename: "non-new.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-non-1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )

    let nonOriginalKey = try XCTUnwrap(h.stateStore.listPendingMutations().first(where: { $0.itemId == "itm_non" })?.idempotencyKey)
    let nonPatchKeys = LockedBox<[String]>([])
    let deadJobPolls = LockedBox(0)

    // Pass 1: all three return 202 and their S3 jobs fail with opaque non-English error strings!
    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_div" {
        return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_div\"}".utf8))
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/transfer" {
        return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_col\"}".utf8))
      }
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_non" {
        if let key = request.headers["Idempotency-Key"] {
          nonPatchKeys.withValue { $0.append(key) }
        }
        return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_non_dead\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_div" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_div\",\"status\":\"failed\",\"last_error\":\"opaque_code_1\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_col" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_col\",\"status\":\"failed\",\"last_error\":\"opaque_code_2\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_non_dead" {
        deadJobPolls.withValue { $0 += 1 }
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_non_dead\",\"status\":\"failed\",\"last_error\":\"s3 backend timeout\"}".utf8))
      }
      // Live state inspection:
      // itm_div has shifted write_etag -> version_conflict!
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_div" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_div\",\"parent_id\":\"fld_1\",\"name\":\"div.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-div-remote\\\"\",\"last_modified_device_name\":\"MacBook\",\"last_modified_source\":\"drive\"}".utf8)
        )
      }
      // itm_col has unchanged write_etag, but destination fld_dest has colliding sibling itm_other_col!
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_col" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_col\",\"parent_id\":\"fld_2\",\"name\":\"col.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-col-1\\\"\"}".utf8)
        )
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items" {
        let parent = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?
          .queryItems?.first(where: { $0.name == "parent_id" })?.value
        if parent == "fld_dest" {
          return FileProviderHttpResponse(
            statusCode: 200,
            body: Data("{\"items\":[{\"id\":\"itm_other_col\",\"parent_id\":\"fld_dest\",\"name\":\"col.txt\",\"kind\":\"file\",\"size_bytes\":99,\"write_etag\":\"\\\"etag-other\\\"\"}],\"next_cursor\":null,\"has_more\":false}".utf8)
          )
        }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"items\":[],\"next_cursor\":null,\"has_more\":false}".utf8)
        )
      }
      // itm_non has unchanged write_etag and no collision -> non-conflict retryable!
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_non" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_non\",\"parent_id\":\"fld_3\",\"name\":\"non.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-non-1\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let pass1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass1.handedOffConflictIds.count, 2)
    XCTAssertEqual(pass1.retainedOfflineIds.count, 1)

    let envelopes = h.conflictStore.listConflictEnvelopes()
    XCTAssertEqual(envelopes.first(where: { $0.itemId == "itm_div" })?.conflictKind, .versionConflict)
    XCTAssertEqual(envelopes.first(where: { $0.itemId == "itm_col" })?.conflictKind, .nameCollision)

    // Non-conflict itm_non MUST have dead job_id cleared and Idempotency-Key rotated!
    let retainedNon = try XCTUnwrap(h.stateStore.listPendingMutations().first(where: { $0.itemId == "itm_non" }))
    XCTAssertNil(retainedNon.pendingJobId, "Dead job_id must be cleared after S3 job failure")
    XCTAssertNotEqual(retainedNon.idempotencyKey, nonOriginalKey, "Idempotency-Key must rotate after S3 job failure")

    // Pass 2: itm_non submits fresh PATCH with rotated key and NEVER re-polls job_non_dead!
    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_non" {
        if let key = request.headers["Idempotency-Key"] {
          nonPatchKeys.withValue { $0.append(key) }
        }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_non\",\"parent_id\":\"fld_3\",\"name\":\"non-new.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-non-2\\\"\"}".utf8)
        )
      }
      if request.url.path == "/api/v1/jobs/job_non_dead" {
        deadJobPolls.withValue { $0 += 1 }
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let pass2 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass2.succeededIds.count, 1)
    XCTAssertEqual(deadJobPolls.get(), 1, "Must NEVER poll dead job_id again on retry")
    XCTAssertEqual(nonPatchKeys.get().count, 2)
    XCTAssertNotEqual(nonPatchKeys.get()[0], nonPatchKeys.get()[1])
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
  }

  func testS3MissingJob404And410PreservesJobIdAcrossThreeRetriesThenReconcilesLiveState() throws {
    // Sub-case A: File rename job returns 404/410 x3, live GET proves rename applied -> completes & chains write_etag into dependent move!
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-m1\"", for: "itm_m", name: "orig.txt", parentId: "fld_1")
    h.stateStore.saveWriteETags(from: [
      FileProviderDriveItem(id: "fld_dir", parentId: "fld_src", name: "Team", kind: "folder", sizeBytes: 0),
    ])

    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_m",
      parentIdentifier: "fld_1",
      filename: "applied.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-m1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_m",
      parentIdentifier: "fld_2",
      filename: "applied.txt",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"etag-m1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    // Sub-case B: Folder move job returns 410 x3, live GET shows folder itself is STILL in fld_src (not applied!) ->
    // MUST clear job_id, rotate Idempotency-Key, retain retryable, and succeed on retry!
    _ = try h.service.modifyItem(
      itemIdentifier: "fld_dir",
      parentIdentifier: "fld_dst",
      filename: "Team",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: nil,
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )

    let folderOrigKey = try XCTUnwrap(h.stateStore.listPendingMutations().first(where: { $0.itemId == "fld_dir" })?.idempotencyKey)
    let jobFilePolls = LockedBox(0)
    let jobFolderPolls = LockedBox(0)
    let filePatchCount = LockedBox(0)
    let folderTransferKeys = LockedBox<[String]>([])
    let dependentMoveETag = LockedBox<String?>(nil)

    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_m" {
        filePatchCount.withValue { $0 += 1 }
        return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_missing_file\"}".utf8))
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/transfer" {
        let json = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        let ids = json?["item_ids"] as? [String] ?? []
        if ids == ["itm_m"] {
          let etags = json?["expected_write_etag"] as? [String: String]
          dependentMoveETag.withValue { $0 = etags?["itm_m"] }
          return FileProviderHttpResponse(
            statusCode: 200,
            body: Data("{\"items\":[{\"id\":\"itm_m\",\"parent_id\":\"fld_2\",\"name\":\"applied.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-m3\\\"\"}]}".utf8)
          )
        }
        if let key = request.headers["Idempotency-Key"] {
          folderTransferKeys.withValue { $0.append(key) }
        }
        if folderTransferKeys.get().count == 1 {
          return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_missing_folder\"}".utf8))
        }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"items\":[{\"id\":\"fld_dir\",\"parent_id\":\"fld_dst\",\"name\":\"Team\",\"kind\":\"folder\",\"size_bytes\":0}]}".utf8)
        )
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_missing_file" {
        jobFilePolls.withValue { $0 += 1 }
        return FileProviderHttpResponse(statusCode: 404, body: Data("{\"code\":\"not_found\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_missing_folder" {
        jobFolderPolls.withValue { $0 += 1 }
        return FileProviderHttpResponse(statusCode: 410, body: Data("{\"code\":\"gone\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_m" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_m\",\"parent_id\":\"fld_1\",\"name\":\"applied.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-m2\\\"\"}".utf8)
        )
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/fld_dir" {
        // Folder itself is still in fld_src (not yet in fld_dst) -> NOT applied!
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"fld_dir\",\"parent_id\":\"fld_src\",\"name\":\"Team\",\"kind\":\"folder\",\"size_bytes\":0}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    // Pass 1 (miss #1): both jobs preserve pendingJobId and do NOT reconcile yet!
    let pass1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertTrue(pass1.succeededIds.isEmpty)
    XCTAssertEqual(h.stateStore.listPendingMutations().first(where: { $0.itemId == "itm_m" && $0.kind == .itemRename })?.pendingJobId, "job_missing_file")
    XCTAssertEqual(h.stateStore.listPendingMutations().first(where: { $0.itemId == "fld_dir" })?.pendingJobId, "job_missing_folder")

    // Pass 2 (miss #2): still preserves pendingJobId without re-POSTing!
    let pass2 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertTrue(pass2.succeededIds.isEmpty)
    XCTAssertEqual(filePatchCount.get(), 1)
    XCTAssertEqual(folderTransferKeys.get().count, 1)
    XCTAssertEqual(h.stateStore.listPendingMutations().first(where: { $0.itemId == "itm_m" && $0.kind == .itemRename })?.pendingJobId, "job_missing_file")
    XCTAssertEqual(h.stateStore.listPendingMutations().first(where: { $0.itemId == "fld_dir" })?.pendingJobId, "job_missing_folder")

    // Pass 3 (miss #3): reconciles against live server state!
    // - itm_m rename is confirmed applied -> completes, chains "\"etag-m2\"" into dependent move, which also succeeds!
    // - fld_dir move is NOT applied -> clears pendingJobId, rotates Idempotency-Key, retains retryable!
    let pass3 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass3.succeededIds.count, 2, "itm_m rename (reconciled) and dependent move must both complete")
    XCTAssertEqual(dependentMoveETag.get(), "\"etag-m2\"")
    XCTAssertEqual(jobFilePolls.get(), 3)
    XCTAssertEqual(jobFolderPolls.get(), 3)

    let retainedFolder = try XCTUnwrap(h.stateStore.listPendingMutations().first(where: { $0.itemId == "fld_dir" }))
    XCTAssertNil(retainedFolder.pendingJobId)
    XCTAssertNotEqual(retainedFolder.idempotencyKey, folderOrigKey)

    // Pass 4: fld_dir replays with rotated Idempotency-Key and succeeds!
    let pass4 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass4.succeededIds, [retainedFolder.id])
    XCTAssertEqual(folderTransferKeys.get().count, 2)
    XCTAssertNotEqual(folderTransferKeys.get()[0], folderTransferKeys.get()[1])
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
  }

  func testSharedFailClosedTrashImpactHelperCoversQueuedAndOnlineMobileDeletesAndNonRevoked401() throws {
    // 1. Queued replay fail-closed subtree-skip cases: 403, 405, 410, 501, malformed 200, missing active_share_count,
    //    negative active_share_count, and 404 when live GET proves item still exists ->
    //    NEVER sends Trash, NEVER discards queued Trash, AND allows unrelated subtree to succeed!
    let subtreeSkipCases: [(name: String, impactResponse: FileProviderHttpResponse, liveGetStatus: Int?)] = [
      ("403_sharing_paused", FileProviderHttpResponse(statusCode: 403, body: Data("{\"code\":\"sharing_paused\"}".utf8)), nil),
      ("405", FileProviderHttpResponse(statusCode: 405), nil),
      ("410", FileProviderHttpResponse(statusCode: 410), nil),
      ("501", FileProviderHttpResponse(statusCode: 501), nil),
      ("200_malformed", FileProviderHttpResponse(statusCode: 200, body: Data("{not-json".utf8)), nil),
      ("200_missing_count", FileProviderHttpResponse(statusCode: 200, body: Data("{\"affected_item_count\":1}".utf8)), nil),
      ("200_negative_count", FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":-1}".utf8)), nil),
      ("404_item_still_exists", FileProviderHttpResponse(statusCode: 404, body: Data("{\"code\":\"not_found\"}".utf8)), 200),
    ]

    for testCase in subtreeSkipCases {
      let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
      try h.service.clearState()
      h.stateStore.saveWriteETag("\"etag-tr\"", for: "itm_tr", name: "shared.pdf", parentId: "fld_1")
      h.stateStore.saveWriteETag("\"etag-ind\"", for: "itm_ind", name: "other.txt", parentId: "fld_2")

      h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
      _ = try h.service.deleteItem(itemIdentifier: "itm_tr", baseWriteETag: "\"etag-tr\"")
      _ = try h.service.modifyItem(
        itemIdentifier: "itm_ind",
        parentIdentifier: "fld_2",
        filename: "other-renamed.txt",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: "\"etag-ind\"",
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )

      let trashCalled = LockedBox(false)
      let liveGetCalled = LockedBox(false)
      h.http.onSend = { request in
        if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
          return testCase.impactResponse
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_tr" {
          liveGetCalled.withValue { $0 = true }
          let status = testCase.liveGetStatus ?? 500
          return FileProviderHttpResponse(
            statusCode: status,
            body: Data("{\"id\":\"itm_tr\",\"parent_id\":\"fld_1\",\"name\":\"shared.pdf\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-tr\\\"\"}".utf8)
          )
        }
        if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
          trashCalled.withValue { $0 = true }
          return FileProviderHttpResponse(statusCode: 204)
        }
        if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_ind" {
          return FileProviderHttpResponse(
            statusCode: 200,
            body: Data("{\"id\":\"itm_ind\",\"parent_id\":\"fld_2\",\"name\":\"other-renamed.txt\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-ind-2\\\"\"}".utf8)
          )
        }
        return FileProviderHttpResponse(statusCode: 500)
      }

      let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertFalse(trashCalled.get(), "Case \(testCase.name): must NEVER send Trash")
      XCTAssertEqual(summary.retainedOfflineIds.count, 1, "Case \(testCase.name): must retain queued Trash")
      XCTAssertEqual(summary.succeededIds.count, 1, "Case \(testCase.name): unrelated subtree must continue and succeed")
      XCTAssertEqual(h.stateStore.listPendingMutations().map(\.itemId), ["itm_tr"], "Case \(testCase.name): must never discard queued Trash")
      if testCase.liveGetStatus != nil {
        XCTAssertTrue(liveGetCalled.get(), "Case \(testCase.name): 404 on trash/impact must confirm via live GET")
      }
    }

    // 2. Queued replay transient-stop cases on trash/impact: 429, 500, network error ->
    //    NEVER sends Trash, NEVER discards queued Trash, AND aborts the drain pass!
    for transientCase in ["429", "500", "network"] {
      let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
      try h.service.clearState()
      h.stateStore.saveWriteETag("\"etag-tr\"", for: "itm_tr", name: "shared.pdf", parentId: "fld_1")
      h.stateStore.saveWriteETag("\"etag-ind\"", for: "itm_ind", name: "other.txt", parentId: "fld_2")

      h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
      _ = try h.service.deleteItem(itemIdentifier: "itm_tr", baseWriteETag: "\"etag-tr\"")
      _ = try h.service.modifyItem(
        itemIdentifier: "itm_ind",
        parentIdentifier: "fld_2",
        filename: "other-renamed.txt",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: "\"etag-ind\"",
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )

      let indCalled = LockedBox(false)
      let trashCalled = LockedBox(false)
      h.http.onSend = { request in
        if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
          switch transientCase {
          case "429":
            return FileProviderHttpResponse(statusCode: 429, body: Data("{\"code\":\"rate_limited\"}".utf8))
          case "500":
            return FileProviderHttpResponse(statusCode: 500)
          default:
            throw URLError(.notConnectedToInternet)
          }
        }
        if request.url.path == "/api/v1/drive/trash" {
          trashCalled.withValue { $0 = true }
        }
        if request.url.path == "/api/v1/drive/items/itm_ind" {
          indCalled.withValue { $0 = true }
        }
        return FileProviderHttpResponse(statusCode: 200)
      }

      let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertFalse(trashCalled.get(), "Transient \(transientCase): must NEVER send Trash")
      XCTAssertFalse(indCalled.get(), "Transient \(transientCase): must abort drain pass before independent items")
      XCTAssertTrue(summary.succeededIds.isEmpty)
      XCTAssertEqual(summary.retainedOfflineIds.count, 2)
      XCTAssertEqual(h.stateStore.listPendingMutations().count, 2)
    }

    // 3. Queued 404 on trash/impact + live GET returns 404 -> self-heals cleanly without calling Trash!
    do {
      let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
      try h.service.clearState()
      h.stateStore.saveWriteETag("\"etag-gone\"", for: "itm_gone", name: "gone.txt", parentId: "fld_1")
      h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
      _ = try h.service.deleteItem(itemIdentifier: "itm_gone", baseWriteETag: "\"etag-gone\"")

      let trashCalled = LockedBox(false)
      let liveGetCalled = LockedBox(false)
      h.http.onSend = { request in
        if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
          return FileProviderHttpResponse(statusCode: 404, body: Data("{\"code\":\"not_found\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_gone" {
          liveGetCalled.withValue { $0 = true }
          return FileProviderHttpResponse(statusCode: 404, body: Data("{\"code\":\"not_found\"}".utf8))
        }
        if request.url.path == "/api/v1/drive/trash" {
          trashCalled.withValue { $0 = true }
        }
        return FileProviderHttpResponse(statusCode: 500)
      }

      let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertTrue(liveGetCalled.get())
      XCTAssertFalse(trashCalled.get())
      XCTAssertEqual(summary.succeededIds.count, 1)
      XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
    }

    // 4. Online .mobile deleteItem uses the SAME fail-closed trash/impact helper:
    //    never sends Trash on 405/501/410/missing-count/404-while-item-exists; confirms 404 when GET returns 404!
    do {
      let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
      try h.service.clearState()
      h.stateStore.saveWriteETag("\"etag-on\"", for: "itm_on", name: "online.pdf", parentId: "fld_1")

      for onlineFailCase in [
        FileProviderHttpResponse(statusCode: 405),
        FileProviderHttpResponse(statusCode: 501),
        FileProviderHttpResponse(statusCode: 410),
        FileProviderHttpResponse(statusCode: 200, body: Data("{}".utf8)),
        FileProviderHttpResponse(statusCode: 404, body: Data("{\"code\":\"not_found\"}".utf8)),
      ] {
        let trashCalled = LockedBox(false)
        h.http.onSend = { request in
          if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
            return onlineFailCase
          }
          if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_on" {
            return FileProviderHttpResponse(
              statusCode: 200,
              body: Data("{\"id\":\"itm_on\",\"parent_id\":\"fld_1\",\"name\":\"online.pdf\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-on\\\"\"}".utf8)
            )
          }
          if request.url.path == "/api/v1/drive/trash" {
            trashCalled.withValue { $0 = true }
            return FileProviderHttpResponse(statusCode: 204)
          }
          return FileProviderHttpResponse(statusCode: 500)
        }
        XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_on", baseWriteETag: "\"etag-on\""))
        XCTAssertFalse(trashCalled.get(), "Online delete must fail closed for status \(onlineFailCase.statusCode)")
      }
    }

    // 5. Non-revoked post-refresh 401 on trash/impact: refresh succeeds, second request still returns 401 ->
    //    MUST retain the queue and stop the pass WITHOUT wiping stateStore or sign-in marker!
    do {
      let h = makeHarness(
        signedIn: true,
        capabilities: ["drive_write_etag", "drive_mutation_preconditions"],
        authHttpHandler: { _, _, _ in
          AuthHttpResponse(
            statusCode: 200,
            body: Data("{\"access_token\":\"tok_refreshed\",\"refresh_token\":\"rt_2\",\"expires_in\":3600}".utf8)
          )
        }
      )
      try h.service.clearState()
      h.stateStore.saveWriteETag("\"etag-401\"", for: "itm_401", name: "keep.pdf", parentId: "fld_1")
      h.stateStore.saveWriteETag("\"etag-next\"", for: "itm_next", name: "next.txt", parentId: "fld_2")

      h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
      _ = try h.service.deleteItem(itemIdentifier: "itm_401", baseWriteETag: "\"etag-401\"")
      _ = try h.service.modifyItem(
        itemIdentifier: "itm_next",
        parentIdentifier: "fld_2",
        filename: "next-new.txt",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: "\"etag-next\"",
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )

      let nextCalled = LockedBox(false)
      h.http.onSend = { request in
        if request.url.path == "/api/v1/drive/trash/impact" {
          return FileProviderHttpResponse(statusCode: 401, body: Data("{\"code\":\"unauthenticated\"}".utf8))
        }
        if request.url.path == "/api/v1/drive/items/itm_next" {
          nextCalled.withValue { $0 = true }
        }
        return FileProviderHttpResponse(statusCode: 200)
      }

      let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertFalse(nextCalled.get(), "Post-refresh 401 must stop the drain pass")
      XCTAssertTrue(summary.succeededIds.isEmpty)
      XCTAssertEqual(summary.retainedOfflineIds.count, 2)
      XCTAssertEqual(h.stateStore.listPendingMutations().count, 2, "Non-revoked post-refresh 401 must NOT wipe queued mutations")
      XCTAssertEqual(h.stateStore.writeETag(for: "itm_401"), "\"etag-401\"", "Non-revoked post-refresh 401 must NOT wipe stateStore")
      XCTAssertTrue(h.authStore.getSignInMarker().signedIn)
    }

    // 6. Online .mobile deleteItem against 403, 429, 500, and network error (enqueues offline Trash) — never calls /drive/trash!
    do {
      let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
      try h.service.clearState()
      h.stateStore.saveWriteETag("\"etag-err\"", for: "itm_err", name: "doc.pdf", parentId: "fld_1")

      for status in [403, 429, 500] {
        let trashCalled = LockedBox(false)
        h.http.onSend = { request in
          if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
            return FileProviderHttpResponse(statusCode: status, body: Data("{\"code\":\"err_\(status)\"}".utf8))
          }
          if request.url.path == "/api/v1/drive/trash" {
            trashCalled.withValue { $0 = true }
          }
          return FileProviderHttpResponse(statusCode: 204)
        }
        XCTAssertThrowsError(try h.service.deleteItem(itemIdentifier: "itm_err", baseWriteETag: "\"etag-err\""))
        XCTAssertFalse(trashCalled.get(), "Online delete must fail closed on HTTP \(status)")
      }

      // Network error on online trash/impact queues offline Trash without calling /drive/trash.
      let trashCalledNet = LockedBox(false)
      h.http.onSend = { request in
        if request.url.path == "/api/v1/drive/trash" {
          trashCalledNet.withValue { $0 = true }
        }
        throw URLError(.notConnectedToInternet)
      }
      let netOutcome = try h.service.deleteItem(itemIdentifier: "itm_err", baseWriteETag: "\"etag-err\"")
      XCTAssertTrue(netOutcome.queuedOffline)
      XCTAssertFalse(trashCalledNet.get())
    }

    // 7. Rejected refresh 401 (`invalid_grant`) during .mobile replay preserves ADR-0036 terminal wipe!
    do {
      let h = makeHarness(
        signedIn: true,
        capabilities: ["drive_write_etag", "drive_mutation_preconditions"],
        authHttpHandler: { _, _, _ in
          AuthHttpResponse(statusCode: 400, body: Data("{\"error\":\"invalid_grant\"}".utf8))
        }
      )
      try h.service.clearState()
      h.stateStore.saveWriteETag("\"etag-rev\"", for: "itm_rev", name: "rev.pdf", parentId: "fld_1")
      h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
      _ = try h.service.deleteItem(itemIdentifier: "itm_rev", baseWriteETag: "\"etag-rev\"")

      h.http.onSend = { _ in
        FileProviderHttpResponse(statusCode: 401, body: Data("{\"code\":\"unauthenticated\"}".utf8))
      }
      _ = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertFalse(h.authStore.getSignInMarker().signedIn, "Rejected refresh must clear sign-in marker (ADR-0036)")
      XCTAssertNil(h.stateStore.writeETag(for: "itm_rev"), "Rejected refresh must wipe stateStore (ADR-0036)")
      XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty, "Rejected refresh must wipe pending queue (ADR-0036)")
    }
  }

  func testCritic1612RegressionsStaleBaseShaMismatchPermanent409OnlineFolderDeleteAndS3EdgeCases() throws {
    // 1. Finding 1 (HIGH): Stale caller ETag v1 with cache already at v2 must NOT capture v2's content_sha256,
    //    so replay stages a genuine Sync Conflict instead of overwriting or trashing v2!
    do {
      let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
      try h.service.clearState()
      let v2Bytes = Data("remote version 2 from another device".utf8)
      let v2URL = try writeTempFile("stale-v2.md", contents: v2Bytes)
      let v2Sha = try FileProviderByteComparator.sha256Hex(ofFileAt: v2URL)
      let localEditURL = try writeTempFile("stale-local-edit.md", contents: Data("stale edit based on v1".utf8))

      // Cache has v2 (from a background refresh) while caller holds v1's ETag.
      h.stateStore.saveWriteETags(from: [
        FileProviderDriveItem(
          id: "itm_stale_edit",
          parentId: "fld_1",
          name: "doc.md",
          kind: "file",
          sizeBytes: Int64(v2Bytes.count),
          writeETag: "\"etag-v2\"",
          contentSha256: v2Sha
        ),
        FileProviderDriveItem(
          id: "itm_stale_trash",
          parentId: "fld_1",
          name: "trash.md",
          kind: "file",
          sizeBytes: Int64(v2Bytes.count),
          writeETag: "\"etag-v2\"",
          contentSha256: v2Sha
        ),
      ])
      // Also verify saveWriteETag drops stale contentSha256 when ETag changes without supplying a new hash!
      h.stateStore.saveWriteETag("\"etag-v3\"", for: "itm_stale_trash", name: "trash.md", parentId: "fld_1")
      XCTAssertNil(h.stateStore.cachedItem(for: "itm_stale_trash")?.contentSha256)

      // Restore v2 hash on itm_stale_trash to test mismatch between caller's v1 and cache's v2.
      h.stateStore.saveWriteETag("\"etag-v2\"", for: "itm_stale_trash", name: "trash.md", parentId: "fld_1", contentSha256: v2Sha)

      h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
      h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }

      _ = try h.service.modifyItem(
        itemIdentifier: "itm_stale_edit",
        parentIdentifier: "fld_1",
        filename: "doc.md",
        parentChanged: false,
        filenameChanged: false,
        contentsChanged: true,
        baseWriteETag: "\"etag-v1\"",
        contentsURL: localEditURL,
        temporaryDirectoryURL: tempDir
      )
      _ = try h.service.deleteItem(itemIdentifier: "itm_stale_trash", baseWriteETag: "\"etag-v1\"")

      let queued = h.stateStore.listPendingMutations()
      XCTAssertNil(queued.first(where: { $0.itemId == "itm_stale_edit" })?.baseContentSha256)
      XCTAssertNil(queued.first(where: { $0.itemId == "itm_stale_trash" })?.baseContentSha256)

      let uploadAttempts = LockedBox(0)
      let trashAttempts = LockedBox(0)
      h.http.onUpload = { _, _ in
        uploadAttempts.withValue { $0 += 1 }
        return FileProviderHttpResponse(statusCode: 412, body: Data("{\"status\":412,\"code\":\"version_conflict\"}".utf8))
      }
      h.http.onDownload = { _, destURL in
        try v2Bytes.write(to: destURL)
        return FileProviderDownloadResponse(statusCode: 200, headers: ["X-Outpost-Write-ETag": "\"etag-v2\""], fileURL: destURL)
      }
      h.http.onSend = { request in
        if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":0,\"affected_item_count\":1}".utf8))
        }
        if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
          trashAttempts.withValue { $0 += 1 }
          return FileProviderHttpResponse(statusCode: 412, body: Data("{\"status\":412,\"code\":\"version_conflict\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_stale_edit" {
          return FileProviderHttpResponse(
            statusCode: 200,
            body: Data("{\"id\":\"itm_stale_edit\",\"parent_id\":\"fld_1\",\"name\":\"doc.md\",\"kind\":\"file\",\"size_bytes\":\(v2Bytes.count),\"write_etag\":\"\\\"etag-v2\\\"\",\"content_sha256\":\"\(v2Sha)\"}".utf8)
          )
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_stale_trash" {
          return FileProviderHttpResponse(
            statusCode: 200,
            body: Data("{\"id\":\"itm_stale_trash\",\"parent_id\":\"fld_1\",\"name\":\"trash.md\",\"kind\":\"file\",\"size_bytes\":\(v2Bytes.count),\"write_etag\":\"\\\"etag-v2\\\"\",\"content_sha256\":\"\(v2Sha)\"}".utf8)
          )
        }
        return FileProviderHttpResponse(statusCode: 500)
      }

      let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertEqual(summary.handedOffConflictIds.count, 2, "Both stale v1 edit and trash must stage conflicts, NEVER overwrite v2")
      XCTAssertTrue(summary.succeededIds.isEmpty)
      XCTAssertEqual(uploadAttempts.get(), 1)
      XCTAssertEqual(trashAttempts.get(), 1)
    }

    // 2. Finding 2: Permanent 409 codes (`protected_notes`, `invalid_destination`) hand off conflicts instead of looping forever.
    do {
      let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
      try h.service.clearState()
      h.stateStore.saveWriteETag("\"etag-p1\"", for: "itm_prot", name: "Notes", parentId: nil)
      h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
      _ = try h.service.modifyItem(
        itemIdentifier: "itm_prot",
        parentIdentifier: nil,
        filename: "MyNotes",
        parentChanged: false,
        filenameChanged: true,
        contentsChanged: false,
        baseWriteETag: "\"etag-p1\"",
        contentsURL: nil,
        temporaryDirectoryURL: tempDir
      )

      h.http.onSend = { request in
        if request.method == "PATCH" {
          return FileProviderHttpResponse(statusCode: 409, body: Data("{\"status\":409,\"code\":\"protected_notes\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_prot" {
          return FileProviderHttpResponse(
            statusCode: 200,
            body: Data("{\"id\":\"itm_prot\",\"name\":\"Notes\",\"kind\":\"file\",\"size_bytes\":5,\"write_etag\":\"\\\"etag-p1\\\"\"}".utf8)
          )
        }
        return FileProviderHttpResponse(statusCode: 500)
      }

      let summary = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertEqual(summary.handedOffConflictIds.count, 1)
      XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
    }

    // 3. Finding 3: Online folder delete while a descendant has queued mutations MUST queue behind it rather than overtaking!
    do {
      let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
      try h.service.clearState()
      h.stateStore.saveWriteETags(from: [
        FileProviderDriveItem(id: "fld_parent", parentId: nil, name: "Parent", kind: "folder", sizeBytes: 0),
        FileProviderDriveItem(id: "fld_child", parentId: "fld_parent", name: "Child", kind: "folder", sizeBytes: 0),
        FileProviderDriveItem(id: "itm_leaf", parentId: "fld_child", name: "leaf.txt", kind: "file", sizeBytes: 5, writeETag: "\"etag-l1\""),
      ])

      h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }
      let leafURL = try writeTempFile("online-del-leaf.txt", contents: Data("pending leaf edit".utf8))
      _ = try h.service.modifyItem(
        itemIdentifier: "itm_leaf",
        parentIdentifier: "fld_child",
        filename: "leaf.txt",
        parentChanged: false,
        filenameChanged: false,
        contentsChanged: true,
        baseWriteETag: "\"etag-l1\"",
        contentsURL: leafURL,
        temporaryDirectoryURL: tempDir
      )

      // Now back online: delete fld_parent -> MUST queue behind queued descendant edit instead of sending Trash immediately!
      let trashSent = LockedBox(false)
      h.http.onSend = { request in
        if request.url.path == "/api/v1/drive/trash" || request.url.path == "/api/v1/drive/trash/impact" {
          trashSent.withValue { $0 = true }
        }
        return FileProviderHttpResponse(statusCode: 204)
      }
      let delOutcome = try h.service.deleteItem(itemIdentifier: "fld_parent")
      XCTAssertTrue(delOutcome.queuedOffline, "Online folder delete must queue behind queued descendant mutation")
      XCTAssertFalse(trashSent.get())
      XCTAssertEqual(h.stateStore.listPendingMutations().count, 2)
    }

    // 4. Finding 6, 7 & 9:
    //    - Path-ETag recovery on rename, move, AND trash (including download-fallback when content_sha256 is absent)
    //    - S3 job failure where target state was ALREADY applied completes cleanly instead of raising a false conflict
    //    - Failed S3 Trash job (remote edit -> trash_conflict, remote 404 -> self-heal, non-conflict -> clear job & rotate key)
    //    - Online mobile delete 202 job failure where item is confirmed 404 self-heals cleanly
    //    - Missing S3 folder job confirmed applied (folder itself moved) completes cleanly
    do {
      let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
      try h.service.clearState()
      let content = Data("shared immutable bytes for move and trash recovery".utf8)
      let contentURL = try writeTempFile("recover-struct.txt", contents: content)
      let contentSha = try FileProviderByteComparator.sha256Hex(ofFileAt: contentURL)

      h.stateStore.saveWriteETags(from: [
        FileProviderDriveItem(id: "itm_rec_move", parentId: "fld_1", name: "m.txt", kind: "file", sizeBytes: Int64(content.count), writeETag: "\"em1\"", contentSha256: contentSha),
        FileProviderDriveItem(id: "itm_rec_trash", parentId: "fld_1", name: "t.txt", kind: "file", sizeBytes: Int64(content.count), writeETag: "\"et1\"", contentSha256: contentSha),
        FileProviderDriveItem(id: "itm_s3_applied", parentId: "fld_1", name: "before.txt", kind: "file", sizeBytes: Int64(content.count), writeETag: "\"ea1\"", contentSha256: contentSha),
        FileProviderDriveItem(id: "itm_s3_tr_gone", parentId: "fld_1", name: "gone.txt", kind: "file", sizeBytes: 5, writeETag: "\"eg1\""),
        FileProviderDriveItem(id: "fld_miss_ok", parentId: "fld_src", name: "MovedDir", kind: "folder", sizeBytes: 0),
      ])

      h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
      _ = try h.service.modifyItem(itemIdentifier: "itm_rec_move", parentIdentifier: "fld_2", filename: "m.txt", parentChanged: true, filenameChanged: false, contentsChanged: false, baseWriteETag: "\"em1\"", contentsURL: nil, temporaryDirectoryURL: tempDir)
      _ = try h.service.deleteItem(itemIdentifier: "itm_rec_trash", baseWriteETag: "\"et1\"")
      _ = try h.service.modifyItem(itemIdentifier: "itm_s3_applied", parentIdentifier: "fld_1", filename: "after.txt", parentChanged: false, filenameChanged: true, contentsChanged: false, baseWriteETag: "\"ea1\"", contentsURL: nil, temporaryDirectoryURL: tempDir)
      _ = try h.service.deleteItem(itemIdentifier: "itm_s3_tr_gone", baseWriteETag: "\"eg1\"")
      _ = try h.service.modifyItem(itemIdentifier: "fld_miss_ok", parentIdentifier: "fld_dst", filename: "MovedDir", parentChanged: true, filenameChanged: false, contentsChanged: false, baseWriteETag: nil, contentsURL: nil, temporaryDirectoryURL: tempDir)

      h.http.onDownload = { _, destURL in
        try content.write(to: destURL)
        return FileProviderDownloadResponse(statusCode: 200, headers: ["X-Outpost-Write-ETag": "\"et2\""], fileURL: destURL)
      }
      h.http.onSend = { request in
        if request.method == "POST" && request.url.path == "/api/v1/drive/trash/impact" {
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":0,\"affected_item_count\":1}".utf8))
        }
        if request.method == "POST" && request.url.path == "/api/v1/drive/items/transfer" {
          let json = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
          let ids = json?["item_ids"] as? [String] ?? []
          if ids == ["itm_rec_move"] {
            let etag = (json?["expected_write_etag"] as? [String: String])?["itm_rec_move"]
            if etag == "\"em1\"" {
              return FileProviderHttpResponse(statusCode: 412, body: Data("{\"status\":412,\"code\":\"version_conflict\"}".utf8))
            }
            XCTAssertEqual(etag, "\"em2\"")
            return FileProviderHttpResponse(statusCode: 200, body: Data("{\"items\":[{\"id\":\"itm_rec_move\",\"parent_id\":\"fld_2\",\"name\":\"m.txt\",\"kind\":\"file\",\"size_bytes\":\(content.count),\"write_etag\":\"\\\"em3\\\"\"}]}".utf8))
          }
          return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_fld_applied\"}".utf8))
        }
        if request.method == "POST" && request.url.path == "/api/v1/drive/trash" {
          let json = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
          let ids = json?["item_ids"] as? [String] ?? []
          if ids == ["itm_rec_trash"] {
            let etag = (json?["expected_write_etag"] as? [String: String])?["itm_rec_trash"]
            if etag == "\"et1\"" {
              return FileProviderHttpResponse(statusCode: 412, body: Data("{\"status\":412,\"code\":\"version_conflict\"}".utf8))
            }
            XCTAssertEqual(etag, "\"et2\"")
            return FileProviderHttpResponse(statusCode: 204)
          }
          return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_tr_gone\"}".utf8))
        }
        if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_s3_applied" {
          return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_ren_applied\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/jobs/job_ren_applied" {
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_ren_applied\",\"status\":\"failed\",\"last_error\":\"post_commit_err\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/jobs/job_tr_gone" {
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_tr_gone\",\"status\":\"failed\",\"last_error\":\"already_gone\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/jobs/job_fld_applied" {
          return FileProviderHttpResponse(statusCode: 404, body: Data("{\"code\":\"not_found\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_rec_move" {
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"itm_rec_move\",\"parent_id\":\"fld_1\",\"name\":\"m.txt\",\"kind\":\"file\",\"size_bytes\":\(content.count),\"write_etag\":\"\\\"em2\\\"\",\"content_sha256\":\"\(contentSha)\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_rec_trash" {
          // Omit content_sha256 to exercise download-fallback path-ETag recovery on Trash!
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"itm_rec_trash\",\"parent_id\":\"fld_1\",\"name\":\"t.txt\",\"kind\":\"file\",\"size_bytes\":\(content.count),\"write_etag\":\"\\\"et2\\\"\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_s3_applied" {
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"itm_s3_applied\",\"parent_id\":\"fld_1\",\"name\":\"after.txt\",\"kind\":\"file\",\"size_bytes\":\(content.count),\"write_etag\":\"\\\"ea2\\\"\",\"content_sha256\":\"\(contentSha)\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_s3_tr_gone" {
          return FileProviderHttpResponse(statusCode: 404, body: Data("{\"code\":\"not_found\"}".utf8))
        }
        if request.method == "GET" && request.url.path == "/api/v1/drive/items/fld_miss_ok" {
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"fld_miss_ok\",\"parent_id\":\"fld_dst\",\"name\":\"MovedDir\",\"kind\":\"folder\",\"size_bytes\":0}".utf8))
        }
        return FileProviderHttpResponse(statusCode: 500)
      }

      // Pass 1: move recovery, trash download-fallback recovery, already-applied S3 rename, and 404 S3 trash all succeed!
      // fld_miss_ok hits missing job miss #1.
      let p1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertEqual(p1.succeededIds.count, 4)
      XCTAssertTrue(p1.handedOffConflictIds.isEmpty)
      XCTAssertEqual(h.stateStore.listPendingMutations().map(\.itemId), ["fld_miss_ok"])

      // Pass 2 (miss #2) -> still retained; Pass 3 (miss #3) -> folder move confirmed applied -> succeeds!
      _ = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertEqual(h.stateStore.listPendingMutations().count, 1)
      let p3 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
      XCTAssertEqual(p3.succeededIds.count, 1)
      XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)

      // Online mobile delete 202 job failure where live GET confirms 404 -> succeeds cleanly!
      h.stateStore.saveWriteETag("\"eon1\"", for: "itm_on_gone", name: "gone-on.txt", parentId: "fld_1")
      h.http.onSend = { request in
        if request.url.path == "/api/v1/drive/trash/impact" {
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":0,\"affected_item_count\":1}".utf8))
        }
        if request.url.path == "/api/v1/drive/trash" {
          return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_on_gone\"}".utf8))
        }
        if request.url.path == "/api/v1/jobs/job_on_gone" {
          return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_on_gone\",\"status\":\"failed\",\"last_error\":\"gone\"}".utf8))
        }
        if request.url.path == "/api/v1/drive/items/itm_on_gone" {
          return FileProviderHttpResponse(statusCode: 404, body: Data("{\"code\":\"not_found\"}".utf8))
        }
        return FileProviderHttpResponse(statusCode: 500)
      }
      let onGoneOutcome = try h.service.deleteItem(itemIdentifier: "itm_on_gone", baseWriteETag: "\"eon1\"")
      XCTAssertFalse(onGoneOutcome.queuedOffline)
      XCTAssertFalse(onGoneOutcome.jobStillRunning)
      XCTAssertNil(h.stateStore.writeETag(for: "itm_on_gone"))
    }
  }

  func testAncestorFolderTrashStaysHeldAcrossReplayPassesWhileTransitiveDescendantHasConflictEnvelope() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    let baseData = Data("base content".utf8)
    let localData = Data("local edit".utf8)
    let remoteData = Data("remote edit".utf8)
    let baseURL = tempDir.appendingPathComponent("base-deep.txt")
    let remoteURL = tempDir.appendingPathComponent("remote-deep.txt")
    try baseData.write(to: baseURL)
    try remoteData.write(to: remoteURL)
    let baseSha = try FileProviderByteComparator.sha256Hex(ofFileAt: baseURL)
    let remoteSha = try FileProviderByteComparator.sha256Hex(ofFileAt: remoteURL)

    h.stateStore.saveWriteETags(from: [
      FileProviderDriveItem(id: "fld_a", parentId: nil, name: "A", kind: "folder", sizeBytes: 0),
      FileProviderDriveItem(id: "fld_b", parentId: "fld_a", name: "B", kind: "folder", sizeBytes: 0),
      FileProviderDriveItem(
        id: "itm_deep",
        parentId: "fld_b",
        name: "file.txt",
        kind: "file",
        sizeBytes: Int64(baseData.count),
        writeETag: "\"etag-1\"",
        contentSha256: baseSha
      ),
    ])

    let editURL = tempDir.appendingPathComponent("deep-edit.txt")
    try localData.write(to: editURL)

    // Offline: queue edit A/B/file.txt, Trash ancestor folder A, and an unrelated root folder create.
    h.http.onSend = { _ in throw URLError(.notConnectedToInternet) }
    h.http.onUpload = { _, _ in throw URLError(.notConnectedToInternet) }
    _ = try h.service.modifyItem(
      itemIdentifier: "itm_deep",
      parentIdentifier: "fld_b",
      filename: "file.txt",
      parentChanged: false,
      filenameChanged: false,
      contentsChanged: true,
      baseWriteETag: "\"etag-1\"",
      contentsURL: editURL,
      temporaryDirectoryURL: tempDir
    )
    let trashQueued = try h.service.deleteItem(itemIdentifier: "fld_a", baseWriteETag: nil)
    XCTAssertTrue(trashQueued.queuedOffline)
    _ = try h.service.createItem(
      parentIdentifier: FileProviderConstants.rootIdentifier,
      filename: "Independent",
      isFolder: true,
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )

    let trashRequests = LockedBox(0)

    // Pass 1: edit A/B/file.txt hits 412 version_conflict -> handed off; Independent succeeds; Trash A stays held!
    h.http.onUpload = { _, _ in
      FileProviderHttpResponse(statusCode: 412, body: Data("{\"code\":\"version_conflict\",\"etag\":\"\\\"etag-2\\\"\"}".utf8))
    }
    h.http.onSend = { request in
      if request.url.path == "/api/v1/drive/trash" || request.url.path == "/api/v1/drive/trash/impact" {
        trashRequests.withValue { $0 += 1 }
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_deep" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_deep\",\"parent_id\":\"fld_b\",\"name\":\"file.txt\",\"kind\":\"file\",\"size_bytes\":\(remoteData.count),\"write_etag\":\"\\\"etag-2\\\"\",\"content_sha256\":\"\(remoteSha)\"}".utf8)
        )
      }
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/folders" {
        return FileProviderHttpResponse(
          statusCode: 201,
          body: Data("{\"id\":\"fld_ind\",\"parent_id\":null,\"name\":\"Independent\",\"kind\":\"folder\",\"size_bytes\":0}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }
    h.http.onDownload = { _, dest in
      try remoteData.write(to: dest)
      return FileProviderDownloadResponse(statusCode: 200, fileURL: dest)
    }

    let pass1 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass1.handedOffConflictIds.count, 1)
    XCTAssertEqual(pass1.succeededIds.count, 1)
    XCTAssertEqual(pass1.retainedOfflineIds.count, 1)
    XCTAssertEqual(trashRequests.get(), 0)
    let envelopes = h.conflictStore.listConflictEnvelopes()
    XCTAssertEqual(envelopes.count, 1)
    XCTAssertEqual(envelopes[0].itemId, "itm_deep")

    // Pass 2: edit is gone from queue, only conflict envelope remains -> Trash A MUST stay held across passes!
    let pass2 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertTrue(pass2.succeededIds.isEmpty)
    XCTAssertEqual(pass2.retainedOfflineIds.count, 1)
    XCTAssertEqual(trashRequests.get(), 0)

    // Pass 3: once conflict envelope is cleared, Trash A unblocks and completes cleanly!
    try h.conflictStore.removeConflict(conflictId: envelopes[0].conflictId)
    h.http.onSend = { request in
      if request.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"active_share_count\":0,\"affected_item_count\":3}".utf8))
      }
      if request.url.path == "/api/v1/drive/trash" {
        trashRequests.withValue { $0 += 1 }
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let pass3 = h.service.replayPendingMutations(temporaryDirectoryURL: tempDir)
    XCTAssertEqual(pass3.succeededIds.count, 1)
    XCTAssertTrue(pass3.retainedOfflineIds.isEmpty)
    XCTAssertEqual(trashRequests.get(), 1)
    XCTAssertTrue(h.stateStore.listPendingMutations().isEmpty)
  }

  func testOnlineS3JobFailureDetectsDivergenceAndCollisionViaLiveStateWithOpaqueError() throws {
    let h = makeHarness(signedIn: true, capabilities: ["drive_write_etag", "drive_mutation_preconditions"])
    h.stateStore.saveWriteETag("\"etag-r1\"", for: "itm_r", name: "orig.txt", parentId: "fld_1")
    h.stateStore.saveWriteETag("\"etag-m1\"", for: "itm_m", name: "move.txt", parentId: "fld_1")

    // 1. Online rename S3 job fails with opaque non-English text; live GET shows shifted write_etag -> version_conflict!
    h.http.onSend = { request in
      if request.method == "PATCH" && request.url.path == "/api/v1/drive/items/itm_r" {
        return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_on_r1\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_on_r1" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_on_r1\",\"status\":\"failed\",\"last_error\":\"erreur_interne_42\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_r" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_r\",\"parent_id\":\"fld_1\",\"name\":\"orig.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-r2\\\"\"}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let renameDivOutcome = try h.service.modifyItem(
      itemIdentifier: "itm_r",
      parentIdentifier: "fld_1",
      filename: "renamed.txt",
      parentChanged: false,
      filenameChanged: true,
      contentsChanged: false,
      baseWriteETag: "\"etag-r1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    guard case .handedOffConflict = renameDivOutcome.conflictResolution else {
      XCTFail("Expected .handedOffConflict for online rename S3 job version divergence")
      return
    }
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().first(where: { $0.itemId == "itm_r" })?.conflictKind, .versionConflict)

    // 2. Online move S3 job fails with opaque non-English text; live GET shows unchanged ETag,
    //    destination listing contains colliding sibling -> name_collision!
    h.http.onSend = { request in
      if request.method == "POST" && request.url.path == "/api/v1/drive/items/transfer" {
        return FileProviderHttpResponse(statusCode: 202, body: Data("{\"job_id\":\"job_on_m1\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/jobs/job_on_m1" {
        return FileProviderHttpResponse(statusCode: 200, body: Data("{\"id\":\"job_on_m1\",\"status\":\"failed\",\"last_error\":\"fehler_ziel_99\"}".utf8))
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items/itm_m" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"id\":\"itm_m\",\"parent_id\":\"fld_1\",\"name\":\"move.txt\",\"kind\":\"file\",\"size_bytes\":10,\"write_etag\":\"\\\"etag-m1\\\"\"}".utf8)
        )
      }
      if request.method == "GET" && request.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Data("{\"items\":[{\"id\":\"itm_other\",\"parent_id\":\"fld_dst\",\"name\":\"move.txt\",\"kind\":\"file\",\"size_bytes\":12,\"write_etag\":\"\\\"etag-other\\\"\"}],\"next_cursor\":null,\"has_more\":false}".utf8)
        )
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let moveColOutcome = try h.service.modifyItem(
      itemIdentifier: "itm_m",
      parentIdentifier: "fld_dst",
      filename: "move.txt",
      parentChanged: true,
      filenameChanged: false,
      contentsChanged: false,
      baseWriteETag: "\"etag-m1\"",
      contentsURL: nil,
      temporaryDirectoryURL: tempDir
    )
    guard case .handedOffConflict = moveColOutcome.conflictResolution else {
      XCTFail("Expected .handedOffConflict for online move S3 job name collision")
      return
    }
    XCTAssertEqual(h.conflictStore.listConflictEnvelopes().first(where: { $0.itemId == "itm_m" })?.conflictKind, .nameCollision)
  }

  // MARK: - 8. ADR-0035 / ADR-0036 Source Hygiene Scan (Zero SQLite / RN / Hermes / ExpoModulesCore in Extension)

  func testExtensionAndCoreSourcesContainZeroSQLiteReactNativeOrExpoModulesImports() throws {
    let testsDir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    let iosDir = testsDir.deletingLastPathComponent().deletingLastPathComponent()
    let dirsToScan = [
      iosDir.appendingPathComponent("Core", isDirectory: true),
      iosDir.appendingPathComponent("FileProviderExtension", isDirectory: true),
    ]

    let forbiddenPatterns = [
      "import SQLite",
      "import sqlite3",
      "sqlite3_open",
      "import React",
      "import ExpoModulesCore",
      "import Hermes",
      ": NSFileProviderExtension",
    ]

    var scannedFiles = 0
    for dir in dirsToScan {
      guard FileManager.default.fileExists(atPath: dir.path) else { continue }
      let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
        .filter { $0.pathExtension == "swift" }
      for file in files {
        scannedFiles += 1
        let source = try String(contentsOf: file, encoding: .utf8)
        for forbidden in forbiddenPatterns {
          XCTAssertFalse(
            source.contains(forbidden),
            "\(file.lastPathComponent) must not contain forbidden pattern \"\(forbidden)\" (ADR-0035 / ADR-0036)"
          )
        }
      }
    }
    XCTAssertGreaterThanOrEqual(scannedFiles, 5)
  }
}
