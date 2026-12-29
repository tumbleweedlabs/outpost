import CryptoKit
import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import UniformTypeIdentifiers
import XCTest
@testable import OutpostDriveFileProviderAdapter

// MARK: - Test Doubles (Zero Sleep, Deterministic)

private final class StubFileProviderItem: NSObject, NSFileProviderItem, @unchecked Sendable {
  let itemIdentifier: NSFileProviderItemIdentifier
  let parentItemIdentifier: NSFileProviderItemIdentifier
  let filename: String
  let contentType: UTType
  let documentSize: NSNumber?
  let contentModificationDate: Date?
  let itemVersion: NSFileProviderItemVersion
  let symlinkTargetPath: String?

  init(
    identifier: String = "tmp-item",
    parentIdentifier: NSFileProviderItemIdentifier = .rootContainer,
    filename: String,
    contentType: UTType = .plainText,
    documentSize: Int64? = nil,
    contentModificationDate: Date? = nil,
    contentVersion: Data = Data("etag:\"w1\"".utf8),
    metadataVersion: Data = Data("meta-1".utf8),
    symlinkTargetPath: String? = nil
  ) {
    self.itemIdentifier = identifier == FileProviderConstants.rootIdentifier
      ? .rootContainer
      : NSFileProviderItemIdentifier(identifier)
    self.parentItemIdentifier = parentIdentifier
    self.filename = filename
    self.contentType = contentType
    self.documentSize = documentSize.map(NSNumber.init(value:))
    self.contentModificationDate = contentModificationDate
    self.itemVersion = NSFileProviderItemVersion(
      contentVersion: contentVersion,
      metadataVersion: metadataVersion
    )
    self.symlinkTargetPath = symlinkTargetPath
    super.init()
  }
}

private final class StubEnumerationObserver: NSObject, NSFileProviderEnumerationObserver, @unchecked Sendable {
  private let lock = NSLock()
  private let semaphore = DispatchSemaphore(value: 0)
  private(set) var items: [NSFileProviderItem] = []
  private(set) var nextPage: NSFileProviderPage?
  private(set) var error: Error?

  func didEnumerate(_ updatedItems: [NSFileProviderItemProtocol]) {
    lock.withLock { items.append(contentsOf: updatedItems) }
  }

  func finishEnumerating(upTo nextPage: NSFileProviderPage?) {
    lock.withLock { self.nextPage = nextPage }
    semaphore.signal()
  }

  func finishEnumeratingWithError(_ error: Error) {
    lock.withLock { self.error = error }
    semaphore.signal()
  }

  func wait(timeout: TimeInterval = 5.0) -> Bool {
    semaphore.wait(timeout: .now() + timeout) == .success
  }
}

private final class StubChangeObserver: NSObject, NSFileProviderChangeObserver, @unchecked Sendable {
  private let lock = NSLock()
  private let semaphore = DispatchSemaphore(value: 0)
  private(set) var updatedItems: [NSFileProviderItem] = []
  private(set) var deletedIdentifiers: [NSFileProviderItemIdentifier] = []
  private(set) var nextAnchor: NSFileProviderSyncAnchor?
  private(set) var moreComing = false
  private(set) var error: Error?

  func didUpdate(_ updatedItems: [NSFileProviderItemProtocol]) {
    lock.withLock { self.updatedItems.append(contentsOf: updatedItems) }
  }

  func didDeleteItems(withIdentifiers deletedItemIdentifiers: [NSFileProviderItemIdentifier]) {
    lock.withLock { self.deletedIdentifiers.append(contentsOf: deletedItemIdentifiers) }
  }

  func finishEnumeratingChanges(upTo anchor: NSFileProviderSyncAnchor, moreComing: Bool) {
    lock.withLock {
      self.nextAnchor = anchor
      self.moreComing = moreComing
    }
    semaphore.signal()
  }

  func finishEnumeratingWithError(_ error: Error) {
    lock.withLock { self.error = error }
    semaphore.signal()
  }

  func wait(timeout: TimeInterval = 5.0) -> Bool {
    semaphore.wait(timeout: .now() + timeout) == .success
  }
}

private final class MockAdapterHTTPClient: FileProviderHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var sentRequests: [FileProviderHttpRequest] = []
  private(set) var downloadRequests: [FileProviderHttpRequest] = []
  private(set) var uploadRequests: [FileProviderHttpRequest] = []

  var onSend: (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)?
  var onDownload: (@Sendable (FileProviderHttpRequest, URL, Progress?) throws -> FileProviderDownloadResponse)?
  var onUpload: (@Sendable (FileProviderHttpRequest, URL, Progress?) throws -> FileProviderHttpResponse)?

  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    let handler = lock.withLock { () -> (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)? in
      sentRequests.append(request)
      return onSend
    }
    guard let handler else {
      return FileProviderHttpResponse(statusCode: 500, body: Data())
    }
    return try handler(request)
  }

  func downloadToFile(_ request: FileProviderHttpRequest, destinationURL: URL) throws -> FileProviderDownloadResponse {
    try downloadToFile(request, destinationURL: destinationURL, progress: nil)
  }

  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL,
    progress: Progress?
  ) throws -> FileProviderDownloadResponse {
    let handler = lock.withLock { () -> (@Sendable (FileProviderHttpRequest, URL, Progress?) throws -> FileProviderDownloadResponse)? in
      downloadRequests.append(request)
      return onDownload
    }
    guard let handler else {
      return FileProviderDownloadResponse(statusCode: 500, errorBody: Data())
    }
    return try handler(request, destinationURL, progress)
  }

  func uploadFile(_ request: FileProviderHttpRequest, fileURL: URL) throws -> FileProviderHttpResponse {
    try uploadFile(request, fileURL: fileURL, progress: nil)
  }

  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL,
    progress: Progress?
  ) throws -> FileProviderHttpResponse {
    let handler = lock.withLock { () -> (@Sendable (FileProviderHttpRequest, URL, Progress?) throws -> FileProviderHttpResponse)? in
      uploadRequests.append(request)
      return onUpload
    }
    guard let handler else {
      return FileProviderHttpResponse(statusCode: 500, body: Data())
    }
    return try handler(request, fileURL, progress)
  }

  func snapshotSentRequests() -> [FileProviderHttpRequest] { lock.withLock { sentRequests } }
  func snapshotDownloadRequests() -> [FileProviderHttpRequest] { lock.withLock { downloadRequests } }
  func snapshotUploadRequests() -> [FileProviderHttpRequest] { lock.withLock { uploadRequests } }
}

private final class MockAdapterTusUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var requests: [FileProviderTusUploadRequest] = []
  var onUpload: (@Sendable (FileProviderTusUploadRequest, Progress?) throws -> FileProviderTusUploadOutcome)?

  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    try uploadViaTus(request, progress: nil)
  }

  func uploadViaTus(
    _ request: FileProviderTusUploadRequest,
    progress: Progress?
  ) throws -> FileProviderTusUploadOutcome {
    let handler = lock.withLock { () -> (@Sendable (FileProviderTusUploadRequest, Progress?) throws -> FileProviderTusUploadOutcome)? in
      requests.append(request)
      return onUpload
    }
    guard let handler else {
      return .completed(itemId: "tus-item-1", etag: "\"tus-etag-1\"")
    }
    return try handler(request, progress)
  }

  func snapshotRequests() -> [FileProviderTusUploadRequest] { lock.withLock { requests } }
}

// MARK: - Adapter Integration Tests

final class OutpostDriveFileProviderAdapterTests: XCTestCase {
  private var tempDir: URL!
  private var tempDownloadDir: URL!
  private var userDefaultsSuiteName: String!
  private var userDefaults: UserDefaults!

  override func setUpWithError() throws {
    try super.setUpWithError()
    let id = UUID().uuidString.lowercased()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-fp-adapter-\(id)", isDirectory: true)
    tempDownloadDir = tempDir.appendingPathComponent("fp-temp", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDownloadDir, withIntermediateDirectories: true)
    userDefaultsSuiteName = "com.tumbleweedlabs.outpost.adapter-tests.\(id)"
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

  private struct TestHarness {
    let layout: OutpostDriveAppGroupLayout
    let config: OutpostDriveMacConfig
    let domain: NSFileProviderDomain
    let authStore: OutpostAuthStoreCore
    let httpClient: MockAdapterHTTPClient
    let tusUploader: MockAdapterTusUploader
    let stateStore: FileProviderStateStore
    let marksStore: AvailableOfflineMarksStore
    let controlStateStore: ControlStateStore
    let service: FileProviderService
    let adapter: OutpostDriveReplicatedExtensionAdapter
    let account: OutpostDriveAccountKey
  }

  private func makeHarness(
    simpleUploadThresholdBytes: Int64 = FileProviderConstants.simpleUploadThresholdBytes,
    hooks: OutpostDriveAdapterHooks = .init()
  ) throws -> TestHarness {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let config = OutpostDriveMacConfig(teamID: "TEAM123456", appBundleID: "com.tumbleweedlabs.outpost.drive")
    let domain = OutpostDriveDomainFactory.makeDomain(config: config)
    let authDir = layout.authStoreDirectoryURL
    let credStorage = AdapterTestCredentialStorage()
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
    let instanceUrl = "https://drive.example.com"
    let userId = "usr-adapter"
    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: instanceUrl,
        clientId: "outpost-drive",
        familyId: "fam-adapter",
        refreshToken: "ref-adapter",
        accessToken: "acc-adapter",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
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
          "drive_device_attribution",
        ],
        serverVersion: "1.5.0",
        updatedAt: OutpostAuthStoreCore.formatISO8601(Date())
      )
    )

    let httpClient = MockAdapterHTTPClient()
    let tusUploader = MockAdapterTusUploader()
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    let controlStateStore = ControlStateStore(layout: layout)

    let service = FileProviderService(
      authStore: authStore,
      httpClient: httpClient,
      stateStore: stateStore,
      conflictHandoffStore: FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL),
      trashHoldCoordinator: FileProviderTrashHoldStore(rootDirectoryURL: layout.rootDirectoryURL),
      backgroundUploader: tusUploader,
      profile: .drive,
      simpleUploadThresholdBytes: simpleUploadThresholdBytes,
      sleep: { _ in }
    )

    let dlDir = self.tempDownloadDir!
    let adapter = try OutpostDriveReplicatedExtensionAdapter(
      domain: domain,
      config: config,
      service: service,
      availableOfflineMarksStore: marksStore,
      controlStateStore: controlStateStore,
      companionWaker: FailingOutpostDriveCompanionWaker(),
      userDefaults: userDefaults,
      temporaryDirectoryProvider: { dlDir },
      hooks: hooks
    )

    return TestHarness(
      layout: layout,
      config: config,
      domain: domain,
      authStore: authStore,
      httpClient: httpClient,
      tusUploader: tusUploader,
      stateStore: stateStore,
      marksStore: marksStore,
      controlStateStore: controlStateStore,
      service: service,
      adapter: adapter,
      account: OutpostDriveAccountKey(instanceUrl: instanceUrl, userId: userId)
    )
  }

  private static func jsonData(_ object: Any) -> Data {
    (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
  }

  // MARK: - AC 1: Production .drive wiring, streaming tus uploader, live Progress & cancellation, never (nil, ..., nil)

  func testProductionAdapterUsesDriveModeStreamingTusUploaderAndConfiguresIndexerGuards() {
    let config = OutpostDriveMacConfig(teamID: "TEAM123456", appBundleID: "com.tumbleweedlabs.outpost.drive")
    let domain = OutpostDriveDomainFactory.makeDomain(config: config)
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)

    let adapter = OutpostDriveReplicatedExtensionAdapter.makeProductionAdapter(
      domain: domain,
      config: config,
      layoutOverride: layout,
      userDefaults: userDefaults
    )

    XCTAssertEqual(adapter.service.profile, .drive)
    XCTAssertTrue(adapter.service.backgroundUploader is StreamingTusFileProviderUploader)
    XCTAssertFalse(adapter.service.backgroundUploader is UnavailableFileProviderUploader)
    XCTAssertNoThrow(try OutpostDriveServiceValidator.validate(adapter.service))

    let nonMat = userDefaults.stringArray(forKey: OutpostDriveIndexerGuards.userDefaultsKey) ?? []
    XCTAssertTrue(nonMat.contains("mds"))
    XCTAssertTrue(nonMat.contains("QuickLookSatellite"))
  }

  func testCreateItemStreamsLargeFileViaTusForwardingProgressAndSupportsCancellation() throws {
    let h = try makeHarness(simpleUploadThresholdBytes: 16)
    let sourceURL = tempDir.appendingPathComponent("big-video.bin")
    let payload = Data(repeating: 0xAB, count: 64)
    try payload.write(to: sourceURL)

    let observedProgress = LockedBox<(Int64, Int64)>((0, 0))
    h.tusUploader.onUpload = { request, progress in
      XCTAssertEqual(request.fileName, "big-video.bin")
      XCTAssertEqual(request.byteSize, 64)
      progress?.totalUnitCount = 64
      progress?.completedUnitCount = 32
      observedProgress.set((progress?.completedUnitCount ?? 0, progress?.totalUnitCount ?? 0))
      progress?.completedUnitCount = 64
      return .completed(itemId: "srv-big-1", etag: "\"etag-big-1\"")
    }
    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/srv-big-1" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "srv-big-1",
            "name": "big-video.bin",
            "kind": "file",
            "size_bytes": 64,
            "write_etag": "\"etag-big-1\"",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let template = StubFileProviderItem(filename: "big-video.bin", contentType: .data, documentSize: 64)
    let done = expectation(description: "createItem completes")
    let createdBox = LockedBox<NSFileProviderItem?>(nil)
    let errBox = LockedBox<Error?>(nil)

    let progress = h.adapter.createItem(
      basedOn: template,
      fields: [.filename, .contents],
      contents: sourceURL,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, error in
      createdBox.set(item)
      errBox.set(error)
      done.fulfill()
    }

    wait(for: [done], timeout: 5.0)
    XCTAssertNil(errBox.get())
    XCTAssertEqual(createdBox.get()?.itemIdentifier.rawValue, "srv-big-1")
    XCTAssertEqual(h.tusUploader.snapshotRequests().count, 1)
    XCTAssertEqual(observedProgress.get().0, 32)
    XCTAssertEqual(observedProgress.get().1, 64)
    XCTAssertEqual(progress.completedUnitCount, progress.totalUnitCount)

    // Now test cancellation forwarding on createItem (zero sleep: gate via semaphore).
    let enteredUpload = DispatchSemaphore(value: 0)
    let releaseUpload = DispatchSemaphore(value: 0)
    h.tusUploader.onUpload = { _, progress in
      enteredUpload.signal()
      let previous = progress?.cancellationHandler
      progress?.cancellationHandler = {
        releaseUpload.signal()
        previous?()
      }
      if progress?.isCancelled == true {
        throw URLError(.cancelled)
      }
      XCTAssertEqual(releaseUpload.wait(timeout: .now() + 5.0), .success)
      throw URLError(.cancelled)
    }

    let cancelDone = expectation(description: "cancelled createItem completes")
    let cancelErr = LockedBox<Error?>(nil)
    let cancelItem = LockedBox<NSFileProviderItem?>(nil)
    let cancelProgress = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "cancel-me.bin", contentType: .data, documentSize: 64),
      fields: [.filename, .contents],
      contents: sourceURL,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, error in
      cancelItem.set(item)
      cancelErr.set(error)
      cancelDone.fulfill()
    }

    XCTAssertEqual(enteredUpload.wait(timeout: .now() + 5.0), .success)
    cancelProgress.cancel()
    wait(for: [cancelDone], timeout: 5.0)
    XCTAssertNil(cancelItem.get())
    let nsCancel = cancelErr.get() as NSError?
    XCTAssertEqual(nsCancel?.domain, NSCocoaErrorDomain)
    XCTAssertEqual(nsCancel?.code, NSUserCancelledError)
  }

  func testLargeTusCreateRoutesNameCollisionToResolveDriveCreateCollisionAndBusyToServerUnreachable() throws {
    let h = try makeHarness(simpleUploadThresholdBytes: 16)
    let sourceURL = tempDir.appendingPathComponent("big-dup.bin")
    try Data(repeating: 0xCD, count: 64).write(to: sourceURL)

    // 1. Large tus create hitting .nameCollision reaches resolveDriveCreateCollision and returns filenameCollision with existing item.
    h.tusUploader.onUpload = { _, _ in .nameCollision }
    h.httpClient.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "items": [
              [
                "id": "existing-tus-dup-1",
                "name": "big-dup.bin",
                "kind": "file",
                "size_bytes": 128,
                "write_etag": "\"etag-tus-dup-1\"",
                "content_sha256": String(repeating: "b", count: 64),
              ]
            ],
            "has_more": false,
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let colDone = expectation(description: "tus nameCollision resolves through resolveDriveCreateCollision")
    let colErr = LockedBox<Error?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "big-dup.bin", contentType: .data, documentSize: 64),
      fields: [.filename, .contents],
      contents: sourceURL,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      XCTAssertNil(item)
      colErr.set(err)
      colDone.fulfill()
    }
    wait(for: [colDone], timeout: 5.0)
    let nsCol = try XCTUnwrap(colErr.get() as NSError?)
    XCTAssertEqual(nsCol.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsCol.code, NSFileProviderError.filenameCollision.rawValue)
    let colliding = try XCTUnwrap(nsCol.userInfo[NSFileProviderErrorItemKey] as? NSFileProviderItem)
    XCTAssertEqual(colliding.itemIdentifier.rawValue, "existing-tus-dup-1")

    // 2. Large tus create hitting .storageJobConflict maps to retryable serverUnreachable (never filenameCollision).
    h.tusUploader.onUpload = { _, _ in .storageJobConflict("Storage operation in progress") }
    let busyDone = expectation(description: "tus storageJobConflict maps to serverUnreachable")
    let busyErr = LockedBox<Error?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "big-busy.bin", contentType: .data, documentSize: 64),
      fields: [.filename, .contents],
      contents: sourceURL,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      XCTAssertNil(item)
      busyErr.set(err)
      busyDone.fulfill()
    }
    wait(for: [busyDone], timeout: 5.0)
    let nsBusy = try XCTUnwrap(busyErr.get() as NSError?)
    XCTAssertEqual(nsBusy.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsBusy.code, NSFileProviderError.serverUnreachable.rawValue)
  }

  func testCreateItemNeverReturnsNilItemWithNilError() throws {
    let h = try makeHarness()
    // Missing contents URL for a regular file must return a non-nil error (NEVER (nil, ..., nil)).
    let done = expectation(description: "createItem fails with non-nil error")
    let gotItem = LockedBox<NSFileProviderItem?>(nil)
    let gotError = LockedBox<Error?>(nil)

    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "missing-body.txt", contentType: .plainText),
      fields: [.filename],
      contents: nil,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, error in
      gotItem.set(item)
      gotError.set(error)
      done.fulfill()
    }

    wait(for: [done], timeout: 5.0)
    XCTAssertNil(gotItem.get())
    XCTAssertNotNil(gotError.get(), "createItem must NEVER return (nil, ..., nil)")
  }

  // MARK: - AC 2: NSFileProviderPartialContentFetching (Range + If-Range, 206 + 200, aligned offsets, strictVersioning)

  func testFetchPartialContentsHandles206AlignedOffsetCachedIfRange200FallbackAndStrictVersioningMismatch() throws {
    let h = try makeHarness()
    let totalBytes = Data((0..<12288).map { UInt8($0 % 251) }) // 3 x 4096-byte pages

    let currentWriteETag = LockedBox<String>("\"wtag-v1\"")
    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/big-doc" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "big-doc",
            "name": "movie.bin",
            "kind": "file",
            "size_bytes": totalBytes.count,
            "write_etag": currentWriteETag.get(),
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    // 1. First partial read (requesting unaligned bytes 4100..4200 with alignment 4096 -> aligned 4096..8191):
    //    No If-Range on first read; server responds 206 with ETag "ctag-v1" and X-Outpost-Write-ETag "wtag-v1".
    h.httpClient.onDownload = { req, destURL, progress in
      XCTAssertEqual(req.url.path, "/api/v1/drive/items/big-doc/download")
      XCTAssertEqual(req.headers["Range"], "bytes=4096-8191")
      XCTAssertNil(req.headers["If-Range"], "First read without known content ETag must not send write ETag as If-Range")
      let slice = totalBytes.subdata(in: 4096..<8192)
      try slice.write(to: destURL)
      progress?.totalUnitCount = Int64(slice.count)
      progress?.completedUnitCount = Int64(slice.count)
      return FileProviderDownloadResponse(
        statusCode: 206,
        headers: [
          "Content-Range": "bytes 4096-8191/\(totalBytes.count)",
          "ETag": "\"ctag-v1\"",
          "X-Outpost-Write-ETag": "\"wtag-v1\"",
        ],
        fileURL: destURL
      )
    }

    let versionV1 = NSFileProviderItemVersion(
      contentVersion: Data("etag:\"wtag-v1\"".utf8),
      metadataVersion: Data("m1".utf8)
    )

    let exp1 = expectation(description: "first 206 partial fetch")
    let out1 = LockedBox<(URL?, NSFileProviderItem?, NSRange, Error?)>((nil, nil, NSRange(), nil))
    _ = h.adapter.fetchPartialContents(
      for: NSFileProviderItemIdentifier("big-doc"),
      version: versionV1,
      request: NSFileProviderRequest(),
      minimalRange: NSRange(location: 4100, length: 100),
      aligningTo: 4096,
      options: [.strictVersioning]
    ) { url, item, range, _, err in
      out1.set((url, item, range, err))
      exp1.fulfill()
    }
    wait(for: [exp1], timeout: 5.0)
    let r1 = out1.get()
    XCTAssertNil(r1.3)
    XCTAssertEqual(r1.2, NSRange(location: 4096, length: 4096))
    XCTAssertEqual(r1.1?.itemIdentifier.rawValue, "big-doc")
    let file1URL = try XCTUnwrap(r1.0)
    XCTAssertTrue(file1URL.path.hasPrefix(tempDownloadDir.path), "Partial file must be created in temporaryDirectoryURL")
    let handle1 = try FileHandle(forReadingFrom: file1URL)
    try handle1.seek(toOffset: 4096)
    let bytesAtOffset = try handle1.read(upToCount: 4096)
    try handle1.close()
    XCTAssertEqual(bytesAtOffset, totalBytes.subdata(in: 4096..<8192))

    // 2. Second partial read for same (item, wtag-v1): sends cached If-Range "ctag-v1";
    //    server falls back to 200 OK full body while X-Outpost-Write-ETag remains "wtag-v1".
    h.httpClient.onDownload = { req, destURL, _ in
      XCTAssertEqual(req.headers["Range"], "bytes=8192-12287")
      XCTAssertEqual(req.headers["If-Range"], "\"ctag-v1\"")
      try totalBytes.write(to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: [
          "ETag": "\"ctag-v1\"",
          "X-Outpost-Write-ETag": "\"wtag-v1\"",
        ],
        fileURL: destURL
      )
    }

    let exp2 = expectation(description: "200 OK full fallback")
    let out2 = LockedBox<(URL?, NSFileProviderItem?, NSRange, Error?)>((nil, nil, NSRange(), nil))
    _ = h.adapter.fetchPartialContents(
      for: NSFileProviderItemIdentifier("big-doc"),
      version: versionV1,
      request: NSFileProviderRequest(),
      minimalRange: NSRange(location: 8192, length: 512),
      aligningTo: 4096,
      options: [.strictVersioning]
    ) { url, item, range, _, err in
      out2.set((url, item, range, err))
      exp2.fulfill()
    }
    wait(for: [exp2], timeout: 5.0)
    let r2 = out2.get()
    XCTAssertNil(r2.3)
    XCTAssertEqual(r2.2, NSRange(location: 0, length: totalBytes.count))
    let file2URL = try XCTUnwrap(r2.0)
    XCTAssertEqual(try Data(contentsOf: file2URL), totalBytes)

    // 3. Third partial read with strictVersioning when X-Outpost-Write-ETag changed mid-flight -> versionNoLongerAvailable!
    h.httpClient.onDownload = { _, destURL, _ in
      try totalBytes.subdata(in: 0..<4096).write(to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 206,
        headers: [
          "Content-Range": "bytes 0-4095/\(totalBytes.count)",
          "ETag": "\"ctag-v2\"",
          "X-Outpost-Write-ETag": "\"wtag-v2\"",
        ],
        fileURL: destURL
      )
    }

    let exp3 = expectation(description: "strictVersioning mismatch returns versionNoLongerAvailable")
    let out3 = LockedBox<Error?>(nil)
    _ = h.adapter.fetchPartialContents(
      for: NSFileProviderItemIdentifier("big-doc"),
      version: versionV1,
      request: NSFileProviderRequest(),
      minimalRange: NSRange(location: 0, length: 4096),
      aligningTo: 4096,
      options: [.strictVersioning]
    ) { _, _, _, _, err in
      out3.set(err)
      exp3.fulfill()
    }
    wait(for: [exp3], timeout: 5.0)
    let err3 = try XCTUnwrap(out3.get() as NSError?)
    XCTAssertEqual(err3.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(err3.code, NSFileProviderError.versionNoLongerAvailable.rawValue)
  }

  // MARK: - AC 3: NSFileProviderThumbnailing (best-effort, instant (nil, nil) fallback, never hydrates)

  func testFetchThumbnailsReturnsServerBytesAndInstantNilFallbackWithoutHydrating() throws {
    let h = try makeHarness()
    let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/img-1/thumbnail" {
        return FileProviderHttpResponse(statusCode: 200, body: pngBytes)
      }
      if req.url.path == "/api/v1/drive/items/doc-no-thumb/thumbnail" {
        return FileProviderHttpResponse(statusCode: 404)
      }
      return FileProviderHttpResponse(statusCode: 500)
    }

    let perItem = LockedBox<[String: (Data?, Error?)]>([:])
    let done = expectation(description: "fetchThumbnails completes")
    let globalErr = LockedBox<Error?>(nil)

    _ = h.adapter.fetchThumbnails(
      for: [
        NSFileProviderItemIdentifier("img-1"),
        NSFileProviderItemIdentifier("doc-no-thumb"),
        .rootContainer,
      ],
      requestedSize: CGSize(width: 256, height: 256),
      perThumbnailCompletionHandler: { id, data, err in
        perItem.mutate { $0[id.rawValue] = (data, err) }
      },
      completionHandler: { err in
        globalErr.set(err)
        done.fulfill()
      }
    )

    wait(for: [done], timeout: 5.0)
    XCTAssertNil(globalErr.get())
    let results = perItem.get()
    XCTAssertEqual(results["img-1"]?.0, pngBytes)
    XCTAssertNil(results["img-1"]?.1)
    // Instant (nil, nil) OS icon fallback on 404 and root.
    XCTAssertNil(results["doc-no-thumb"]?.0)
    XCTAssertNil(results["doc-no-thumb"]?.1)
    XCTAssertNil(results[NSFileProviderItemIdentifier.rootContainer.rawValue]?.0)
    XCTAssertNil(results[NSFileProviderItemIdentifier.rootContainer.rawValue]?.1)
    // Must NEVER trigger full file hydration (/download)!
    XCTAssertTrue(h.httpClient.snapshotDownloadRequests().isEmpty)
  }

  // MARK: - AC 4: NSFileProviderContentPolicy via enumerator & item(for:)

  func testEnumeratorAndItemForIdentifierApplyContentPolicyFromAvailableOfflineMarks() throws {
    let h = try makeHarness()
    try h.marksStore.setMark(
      AvailableOfflineMark(
        itemId: "folder-pinned",
        itemKind: .folder,
        itemName: "Pinned",
        relativePath: "Pinned",
        markedAt: "2026-12-24T12:00:00Z"
      ),
      account: h.account
    )

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          headers: ["X-Outpost-Latest-Seq": "7"],
          body: Self.jsonData([
            "items": [
              ["id": "folder-pinned", "name": "Pinned", "kind": "folder"],
              ["id": "file-child", "parent_id": "folder-pinned", "name": "note.md", "kind": "file", "size_bytes": 100, "write_etag": "\"w1\""],
            ],
            "has_more": false,
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    // Root item gets .downloadLazily.
    let rootDone = expectation(description: "root item")
    let rootBox = LockedBox<NSFileProviderItem?>(nil)
    _ = h.adapter.item(for: .rootContainer, request: NSFileProviderRequest()) { item, _ in
      rootBox.set(item)
      rootDone.fulfill()
    }
    wait(for: [rootDone], timeout: 5.0)
    XCTAssertEqual(rootBox.get()?.contentPolicy, .downloadLazily)

    // Enumerator resolves marked folder as .downloadEagerlyAndKeepDownloaded and child as .inherited.
    let enumerator = try h.adapter.enumerator(for: .rootContainer, request: NSFileProviderRequest())
    let observer = StubEnumerationObserver()
    enumerator.enumerateItems(for: observer, startingAt: NSFileProviderPage(NSFileProviderPage.initialPageSortedByName as Data))
    XCTAssertTrue(observer.wait())
    XCTAssertNil(observer.error)
    let byId = Dictionary(uniqueKeysWithValues: observer.items.map { ($0.itemIdentifier.rawValue, $0) })
    XCTAssertEqual(byId["folder-pinned"]?.contentPolicy, .downloadEagerlyAndKeepDownloaded)
    XCTAssertEqual(byId["file-child"]?.contentPolicy, .inherited)

    // .trashContainer enumerator MUST fail with NSFeatureUnsupportedError (supportsSyncingTrash = false).
    XCTAssertThrowsError(try h.adapter.enumerator(for: .trashContainer, request: NSFileProviderRequest())) { error in
      let nsErr = error as NSError
      XCTAssertEqual(nsErr.domain, NSCocoaErrorDomain)
      XCTAssertEqual(nsErr.code, NSFeatureUnsupportedError)
    }
  }

  // MARK: - AC 5: Create-only excludedFromSync & backup-by-rename survival in modifyItem

  func testCreateItemExcludesJunkWithExcludedFromSyncWhileModifyItemNeverExcludesBackupByRename() throws {
    let h = try makeHarness()
    let junkFile = tempDir.appendingPathComponent(".DS_Store")
    try Data("junk".utf8).write(to: junkFile)

    // 1. Brand-new `.DS_Store`, `._foo`, `.git`, `x.md~` in createItem -> NSFileProviderError.excludedFromSync (-2010), zero HTTP calls!
    for (name, utType, url) in [
      (".DS_Store", UTType.data, junkFile as URL?),
      ("._report.pdf", UTType.data, junkFile as URL?),
      (".git", UTType.folder, nil as URL?),
      ("x.md~", UTType.plainText, junkFile as URL?),
      (".~lock.sheet.ods#", UTType.data, junkFile as URL?),
      ("#autosave.md#", UTType.plainText, junkFile as URL?),
    ] {
      let exp = expectation(description: "exclude \(name)")
      let gotErr = LockedBox<Error?>(nil)
      _ = h.adapter.createItem(
        basedOn: StubFileProviderItem(filename: name, contentType: utType),
        fields: [.filename],
        contents: url,
        options: [],
        request: NSFileProviderRequest()
      ) { item, _, _, err in
        XCTAssertNil(item)
        gotErr.set(err)
        exp.fulfill()
      }
      wait(for: [exp], timeout: 5.0)
      let nsErr = try XCTUnwrap(gotErr.get() as NSError?)
      XCTAssertEqual(nsErr.domain, NSFileProviderErrorDomain, "Wrong domain for \(name)")
      XCTAssertEqual(nsErr.code, NSFileProviderError.excludedFromSync.rawValue, "Expected excludedFromSync for \(name)")
    }
    XCTAssertTrue(h.httpClient.snapshotSentRequests().isEmpty)
    XCTAssertTrue(h.httpClient.snapshotUploadRequests().isEmpty)

    // 2. Ordinary dotfolder `.obsidian` DOES sync on createItem!
    h.httpClient.onSend = { req in
      if req.method == "POST" && req.url.path == "/api/v1/drive/items/folders" {
        return FileProviderHttpResponse(
          statusCode: 201,
          body: Self.jsonData(["id": "obs-folder-1", "parent_id": "notes-1", "name": ".obsidian", "kind": "folder"])
        )
      }
      if req.method == "PATCH" && req.url.path == "/api/v1/drive/items/item-shared-1" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "item-shared-1",
            "name": "x.md~",
            "kind": "file",
            "size_bytes": 12,
            "write_etag": "\"wtag-2\"",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let obsExp = expectation(description: ".obsidian syncs")
    let obsItem = LockedBox<NSFileProviderItem?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(parentIdentifier: NSFileProviderItemIdentifier("notes-1"), filename: ".obsidian", contentType: .folder),
      fields: [.filename, .parentItemIdentifier],
      contents: nil,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      XCTAssertNil(err)
      obsItem.set(item)
      obsExp.fulfill()
    }
    wait(for: [obsExp], timeout: 5.0)
    XCTAssertEqual(obsItem.get()?.itemIdentifier.rawValue, "obs-folder-1")

    // 3. CRITICAL: modifyItem renaming an already-synced item `x.md` -> `x.md~` MUST NEVER return excludedFromSync!
    let renameExp = expectation(description: "backup-by-rename preserves item ID")
    let renamedItem = LockedBox<NSFileProviderItem?>(nil)
    let renameErr = LockedBox<Error?>(nil)
    _ = h.adapter.modifyItem(
      StubFileProviderItem(identifier: "item-shared-1", filename: "x.md~", contentType: .plainText),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"wtag-1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.filename],
      contents: nil,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      renamedItem.set(item)
      renameErr.set(err)
      renameExp.fulfill()
    }
    wait(for: [renameExp], timeout: 5.0)
    XCTAssertNil(renameErr.get(), "modifyItem must NEVER return excludedFromSync on already-synced items")
    XCTAssertEqual(renamedItem.get()?.itemIdentifier.rawValue, "item-shared-1")
    XCTAssertEqual(renamedItem.get()?.filename, "x.md~")
  }

  // MARK: - AC 6: Directory bundles, symlinks/hardlinks refused, local-only tags/xattrs/resource-fork no-ops

  func testFileTypeAndMetadataPolicyBundlesLinksAndNoOpResourceForkOrTags() throws {
    let h = try makeHarness()

    // 1. Directory bundle `.pages` creates a folder on server (`POST /api/v1/drive/items/folders`) and returns package UTType.
    h.httpClient.onSend = { req in
      if req.method == "POST" && req.url.path == "/api/v1/drive/items/folders" {
        return FileProviderHttpResponse(
          statusCode: 201,
          body: Self.jsonData(["id": "bundle-pages-1", "name": "Report.pages", "kind": "folder"])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let bundleExp = expectation(description: "directory bundle creates folder")
    let bundleItem = LockedBox<NSFileProviderItem?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(
        filename: "Report.pages",
        contentType: UTType(filenameExtension: "pages", conformingTo: .package) ?? .package
      ),
      fields: [.filename],
      contents: nil,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      XCTAssertNil(err)
      bundleItem.set(item)
      bundleExp.fulfill()
    }
    wait(for: [bundleExp], timeout: 5.0)
    XCTAssertEqual(bundleItem.get()?.itemIdentifier.rawValue, "bundle-pages-1")
    XCTAssertTrue(bundleItem.get()?.contentType?.conforms(to: .package) ?? false)

    // 2. Internal symlink and hardlink are refused with cannotSynchronize (zero HTTP requests).
    let linkExp = expectation(description: "symlink refused")
    let linkErr = LockedBox<Error?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "sym.md", contentType: .symbolicLink, symlinkTargetPath: "real.md"),
      fields: [.filename],
      contents: nil,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      XCTAssertNil(item)
      linkErr.set(err)
      linkExp.fulfill()
    }
    wait(for: [linkExp], timeout: 5.0)
    let nsLinkErr = try XCTUnwrap(linkErr.get() as NSError?)
    XCTAssertEqual(nsLinkErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsLinkErr.code, NSFileProviderError.cannotSynchronize.rawValue)

    let targetFile = tempDir.appendingPathComponent("real-target.txt")
    let contentBytes = Data("synced-data-fork-bytes".utf8)
    try contentBytes.write(to: targetFile)
    let hardlinkFile = tempDir.appendingPathComponent("hardlink-copy.txt")
    try FileManager.default.linkItem(at: targetFile, to: hardlinkFile)

    let hardlinkExp = expectation(description: "hardlink refused")
    let hardlinkErr = LockedBox<Error?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "hardlink-copy.txt", contentType: .plainText),
      fields: [.filename, .contents],
      contents: hardlinkFile,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      XCTAssertNil(item)
      hardlinkErr.set(err)
      hardlinkExp.fulfill()
    }
    wait(for: [hardlinkExp], timeout: 5.0)
    let nsHardErr = try XCTUnwrap(hardlinkErr.get() as NSError?)
    XCTAssertEqual(nsHardErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsHardErr.code, NSFileProviderError.cannotSynchronize.rawValue)

    // 3. Local-only Finder tags & xattrs succeed as metadata no-op with zero uploads/requests!
    let preSendCount = h.httpClient.snapshotSentRequests().count
    let preUploadCount = h.httpClient.snapshotUploadRequests().count
    let tagExp = expectation(description: "tag/xattr no-op")
    let tagResult = LockedBox<(NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?)>((nil, [], false, nil))
    _ = h.adapter.modifyItem(
      StubFileProviderItem(identifier: "file-meta-1", filename: "notes.md", contentType: .plainText),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.tagData, .extendedAttributes, .lastUsedDate],
      contents: nil,
      options: [],
      request: NSFileProviderRequest()
    ) { item, pending, shouldFetch, err in
      tagResult.set((item, pending, shouldFetch, err))
      tagExp.fulfill()
    }
    wait(for: [tagExp], timeout: 5.0)
    XCTAssertNil(tagResult.get().3)
    XCTAssertNotNil(tagResult.get().0)
    XCTAssertEqual(tagResult.get().1, [.tagData, .extendedAttributes, .lastUsedDate])
    XCTAssertFalse(tagResult.get().2)
    XCTAssertEqual(h.httpClient.snapshotSentRequests().count, preSendCount)
    XCTAssertEqual(h.httpClient.snapshotUploadRequests().count, preUploadCount)

    // 4. Resource-fork-only edit (`.contents` changed, data-fork bytes bit-for-bit identical to cached SHA-256)
    //    succeeds as a no-op with zero uploads!
    let sha256Hex = SHA256.hash(data: contentBytes).map { String(format: "%02x", $0) }.joined()
    h.stateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "file-rfork-1",
        name: "photo.jpg",
        parentId: nil,
        isFolder: false,
        writeETag: "\"wtag-rfork\"",
        contentSha256: sha256Hex,
        mimeType: "image/jpeg",
        updatedAt: "2026-12-24T12:00:00Z"
      )
    )
    h.httpClient.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items/file-rfork-1" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "file-rfork-1",
            "name": "photo.jpg",
            "kind": "file",
            "size_bytes": contentBytes.count,
            "write_etag": "\"wtag-rfork\"",
            "content_sha256": sha256Hex,
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    let rforkFile = tempDir.appendingPathComponent("rfork-only.jpg")
    try contentBytes.write(to: rforkFile)

    let rforkExp = expectation(description: "resource-fork-only no-op")
    let rforkErr = LockedBox<Error?>(nil)
    let rforkItem = LockedBox<NSFileProviderItem?>(nil)
    let rforkPending = LockedBox<NSFileProviderItemFields>([])
    _ = h.adapter.modifyItem(
      StubFileProviderItem(identifier: "file-rfork-1", filename: "photo.jpg", contentType: .jpeg),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"wtag-rfork\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents, .tagData],
      contents: rforkFile,
      options: [],
      request: NSFileProviderRequest()
    ) { item, pending, shouldFetch, err in
      rforkItem.set(item)
      rforkPending.set(pending)
      rforkErr.set(err)
      XCTAssertFalse(shouldFetch)
      rforkExp.fulfill()
    }
    wait(for: [rforkExp], timeout: 5.0)
    XCTAssertNil(rforkErr.get())
    XCTAssertEqual(rforkItem.get()?.itemIdentifier.rawValue, "file-rfork-1")
    XCTAssertEqual(rforkPending.get(), [.tagData])
    XCTAssertEqual(h.httpClient.snapshotUploadRequests().count, preUploadCount, "Resource-fork-only edit must not re-upload bytes")

    // 5. Stale cached SHA (server reports different SHA for same ETag) MUST NOT skip upload!
    h.httpClient.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items/file-rfork-1" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "file-rfork-1",
            "name": "photo.jpg",
            "kind": "file",
            "size_bytes": contentBytes.count,
            "write_etag": "\"wtag-rfork\"",
            "content_sha256": String(repeating: "f", count: 64),
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    h.httpClient.onUpload = { _, _, _ in
      FileProviderHttpResponse(
        statusCode: 200,
        body: Self.jsonData([
          "id": "file-rfork-1",
          "name": "photo.jpg",
          "kind": "file",
          "size_bytes": contentBytes.count,
          "write_etag": "\"wtag-rfork-2\"",
          "content_sha256": sha256Hex,
        ])
      )
    }
    let staleExp = expectation(description: "stale cached SHA still uploads real edit")
    let stalePending = LockedBox<NSFileProviderItemFields>([])
    _ = h.adapter.modifyItem(
      StubFileProviderItem(identifier: "file-rfork-1", filename: "photo.jpg", contentType: .jpeg),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"wtag-rfork\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents, .tagData, .extendedAttributes],
      contents: rforkFile,
      options: [],
      request: NSFileProviderRequest()
    ) { item, pending, _, err in
      XCTAssertNil(err)
      XCTAssertEqual(item?.itemIdentifier.rawValue, "file-rfork-1")
      stalePending.set(pending)
      staleExp.fulfill()
    }
    wait(for: [staleExp], timeout: 5.0)
    XCTAssertEqual(stalePending.get(), [.tagData, .extendedAttributes])
    XCTAssertEqual(h.httpClient.snapshotUploadRequests().count, preUploadCount + 1, "Stale cached SHA must upload instead of skipping")
  }

  // MARK: - AC 7: Collisions with full metadata, 426 paused state, 413/507 quota, permanent 4xx, soft-Trash deleteItem

  func testCollision426PausedStateQuotaAndSoftTrashDeleteRouting() throws {
    let h = try makeHarness()
    let bodyFile = tempDir.appendingPathComponent("dup.txt")
    try Data("brand-new-bytes".utf8).write(to: bodyFile)

    // 1. Filename collision on createItem returns fileProviderErrorForCollision(with: full existingItem).
    h.httpClient.onUpload = { _, _, _ in
      FileProviderHttpResponse(
        statusCode: 409,
        body: Self.jsonData(["code": "already_exists", "existing_name": "dup.txt", "message": "Already exists"])
      )
    }
    h.httpClient.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "items": [
              [
                "id": "existing-dup-99",
                "name": "dup.txt",
                "kind": "file",
                "size_bytes": 999,
                "write_etag": "\"etag-existing-99\"",
                "content_sha256": String(repeating: "a", count: 64),
              ]
            ],
            "has_more": false,
          ])
        )
      }
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["affected_item_count": 1, "active_share_count": 0])
        )
      }
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash" {
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let colExp = expectation(description: "filename collision returns full item")
    let colErr = LockedBox<Error?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "dup.txt", contentType: .plainText),
      fields: [.filename, .contents],
      contents: bodyFile,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      XCTAssertNil(item)
      colErr.set(err)
      colExp.fulfill()
    }
    wait(for: [colExp], timeout: 5.0)
    let nsCol = try XCTUnwrap(colErr.get() as NSError?)
    XCTAssertEqual(nsCol.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsCol.code, NSFileProviderError.filenameCollision.rawValue)
    let colliding = try XCTUnwrap(nsCol.userInfo[NSFileProviderErrorItemKey] as? NSFileProviderItem)
    XCTAssertEqual(colliding.itemIdentifier.rawValue, "existing-dup-99")
    XCTAssertEqual(colliding.documentSize??.int64Value, 999)

    // 2. deleteItem routes strictly to POST /api/v1/drive/trash/impact + POST /api/v1/drive/trash (never DELETE).
    let delExp = expectation(description: "soft-Trash delete succeeds")
    let delErr = LockedBox<Error?>(nil)
    _ = h.adapter.deleteItem(
      identifier: NSFileProviderItemIdentifier("existing-dup-99"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"etag-existing-99\"".utf8), metadataVersion: Data("m".utf8)),
      options: [],
      request: NSFileProviderRequest()
    ) { err in
      delErr.set(err)
      delExp.fulfill()
    }
    wait(for: [delExp], timeout: 5.0)
    XCTAssertNil(delErr.get())
    let sent = h.httpClient.snapshotSentRequests()
    XCTAssertTrue(sent.contains { $0.method == "POST" && $0.url.path == "/api/v1/drive/trash/impact" })
    XCTAssertTrue(sent.contains { $0.method == "POST" && $0.url.path == "/api/v1/drive/trash" })
    XCTAssertFalse(sent.contains { $0.method == "DELETE" }, "deleteItem must never permanently purge Trash")

    // 3. HTTP 507 -> insufficientQuota.
    h.httpClient.onUpload = { _, _, _ in
      FileProviderHttpResponse(
        statusCode: 507,
        body: Self.jsonData(["code": "insufficient_storage", "message": "Storage quota exceeded"])
      )
    }
    let quotaExp = expectation(description: "507 maps to insufficientQuota")
    let quotaErr = LockedBox<Error?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "quota.txt", contentType: .plainText),
      fields: [.filename, .contents],
      contents: bodyFile,
      options: [],
      request: NSFileProviderRequest()
    ) { _, _, _, err in
      quotaErr.set(err)
      quotaExp.fulfill()
    }
    wait(for: [quotaExp], timeout: 5.0)
    let nsQuota = try XCTUnwrap(quotaErr.get() as NSError?)
    XCTAssertEqual(nsQuota.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsQuota.code, NSFileProviderError.insufficientQuota.rawValue)

    // 4. HTTP 426 app_too_old -> persists compatibility + paused state in ControlStateStore & stops further network traffic!
    h.httpClient.onUpload = { _, _, _ in
      FileProviderHttpResponse(
        statusCode: 426,
        body: Self.jsonData([
          "code": "app_too_old",
          "min_drive_protocol_revision": 2,
          "message": "Update Outpost Drive to continue syncing.",
        ])
      )
    }
    let exp426 = expectation(description: "426 enters paused compatibility state")
    let err426 = LockedBox<Error?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "v2.txt", contentType: .plainText),
      fields: [.filename, .contents],
      contents: bodyFile,
      options: [],
      request: NSFileProviderRequest()
    ) { _, _, _, err in
      err426.set(err)
      exp426.fulfill()
    }
    wait(for: [exp426], timeout: 5.0)
    let ns426 = try XCTUnwrap(err426.get() as NSError?)
    XCTAssertEqual(ns426.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(ns426.code, NSFileProviderError.cannotSynchronize.rawValue)

    XCTAssertTrue(h.controlStateStore.isPaused())
    let controlDoc = try XCTUnwrap(h.controlStateStore.load())
    XCTAssertEqual(controlDoc.pauseState.pausedBy, .compatibility)
    XCTAssertEqual(controlDoc.compatibilityState?.status, .appTooOld)
    XCTAssertEqual(controlDoc.compatibilityState?.serverMinProtocolRevision, 2)

    // Subsequent upload while paused must NOT hit the server at all!
    let uploadsBeforePausedCall = h.httpClient.snapshotUploadRequests().count
    let pausedExp = expectation(description: "paused call short-circuits")
    let pausedErr = LockedBox<Error?>(nil)
    _ = h.adapter.createItem(
      basedOn: StubFileProviderItem(filename: "blocked-while-paused.txt", contentType: .plainText),
      fields: [.filename, .contents],
      contents: bodyFile,
      options: [],
      request: NSFileProviderRequest()
    ) { _, _, _, err in
      pausedErr.set(err)
      pausedExp.fulfill()
    }
    wait(for: [pausedExp], timeout: 5.0)
    XCTAssertEqual((pausedErr.get() as NSError?)?.code, NSFileProviderError.cannotSynchronize.rawValue)
    XCTAssertEqual(h.httpClient.snapshotUploadRequests().count, uploadsBeforePausedCall)
  }

  func testFetchContentsForwardsProgressAndCleansUpTempFileOnCancellation() throws {
    let h = try makeHarness()
    let payload = Data(repeating: 0x55, count: 1024)

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/doc-dl-1" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "doc-dl-1",
            "name": "guide.md",
            "kind": "file",
            "size_bytes": payload.count,
            "write_etag": "\"w-dl-1\"",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let seenUnits = LockedBox<(Int64, Int64)>((0, 0))
    h.httpClient.onDownload = { req, destURL, progress in
      XCTAssertEqual(req.url.path, "/api/v1/drive/items/doc-dl-1/download")
      try payload.write(to: destURL)
      progress?.totalUnitCount = Int64(payload.count)
      progress?.completedUnitCount = 512
      seenUnits.set((progress?.completedUnitCount ?? 0, progress?.totalUnitCount ?? 0))
      progress?.completedUnitCount = Int64(payload.count)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"w-dl-1\""],
        fileURL: destURL
      )
    }

    let dlDone = expectation(description: "fetchContents completes")
    let dlResult = LockedBox<(URL?, NSFileProviderItem?, Error?)>((nil, nil, nil))
    let dlProgress = h.adapter.fetchContents(
      for: NSFileProviderItemIdentifier("doc-dl-1"),
      version: nil,
      request: NSFileProviderRequest()
    ) { url, item, err in
      dlResult.set((url, item, err))
      dlDone.fulfill()
    }
    wait(for: [dlDone], timeout: 5.0)
    XCTAssertNil(dlResult.get().2)
    XCTAssertEqual(dlResult.get().1?.itemIdentifier.rawValue, "doc-dl-1")
    let downloadedURL = try XCTUnwrap(dlResult.get().0)
    XCTAssertEqual(try Data(contentsOf: downloadedURL), payload)
    XCTAssertEqual(seenUnits.get().0, 512)
    XCTAssertEqual(seenUnits.get().1, Int64(payload.count))
    XCTAssertEqual(dlProgress.completedUnitCount, dlProgress.totalUnitCount)

    // Cancellation removes temporary download file cleanly.
    let enteredDownload = DispatchSemaphore(value: 0)
    let releaseDownload = DispatchSemaphore(value: 0)
    let cancelledTempPath = LockedBox<URL?>(nil)
    h.httpClient.onDownload = { _, destURL, progress in
      cancelledTempPath.set(destURL)
      try Data("partial".utf8).write(to: destURL)
      enteredDownload.signal()
      let prev = progress?.cancellationHandler
      progress?.cancellationHandler = {
        releaseDownload.signal()
        prev?()
      }
      if progress?.isCancelled == true {
        throw URLError(.cancelled)
      }
      XCTAssertEqual(releaseDownload.wait(timeout: .now() + 5.0), .success)
      throw URLError(.cancelled)
    }

    let cancelDone = expectation(description: "fetchContents cancels cleanly")
    let cancelErr = LockedBox<Error?>(nil)
    let cancelProgress = h.adapter.fetchContents(
      for: NSFileProviderItemIdentifier("doc-dl-1"),
      version: nil,
      request: NSFileProviderRequest()
    ) { url, item, err in
      XCTAssertNil(url)
      XCTAssertNil(item)
      cancelErr.set(err)
      cancelDone.fulfill()
    }
    XCTAssertEqual(enteredDownload.wait(timeout: .now() + 5.0), .success)
    cancelProgress.cancel()
    wait(for: [cancelDone], timeout: 5.0)
    let nsCancel = try XCTUnwrap(cancelErr.get() as NSError?)
    XCTAssertEqual(nsCancel.domain, NSCocoaErrorDomain)
    XCTAssertEqual(nsCancel.code, NSUserCancelledError)
  }

  func testEnumerateChangesAppliesContentPolicyHandlesDeletionsAnd410AnchorExpiry() throws {
    let h = try makeHarness()
    try h.marksStore.setMark(
      AvailableOfflineMark(
        itemId: "item-updated",
        itemKind: .file,
        itemName: "updated.md",
        relativePath: "updated.md",
        markedAt: "2026-12-24T12:00:00Z"
      ),
      account: h.account
    )

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          headers: ["X-Outpost-Latest-Seq": "10"],
          body: Self.jsonData(["items": [], "has_more": false])
        )
      }
      if req.url.path == "/api/v1/sync/changes" {
        let query = URLComponents(url: req.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let since = query.first { $0.name == "since" }?.value
        if since == "1" {
          return FileProviderHttpResponse(
            statusCode: 410,
            body: Self.jsonData(["code": "sync_cursor_expired", "latest_seq": 15])
          )
        }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "items": [
              ["seq": 11, "pillar": "drive", "resource_type": "item", "resource_id": "item-updated", "op": "upsert"],
              ["seq": 12, "pillar": "drive", "resource_type": "item", "resource_id": "item-deleted", "op": "delete"],
            ],
            "latest_seq": 12,
            "has_more": false,
          ])
        )
      }
      if req.url.path == "/api/v1/drive/items/item-updated" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "item-updated",
            "name": "updated.md",
            "kind": "file",
            "size_bytes": 42,
            "write_etag": "\"w-upd-12\"",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let enumerator = try h.adapter.enumerator(for: .workingSet, request: NSFileProviderRequest())

    // 1. currentSyncAnchor returns seq 10.
    let anchorExp = expectation(description: "currentSyncAnchor")
    let anchorBox = LockedBox<NSFileProviderSyncAnchor?>(nil)
    enumerator.currentSyncAnchor? { anchor in
      anchorBox.set(anchor)
      anchorExp.fulfill()
    }
    wait(for: [anchorExp], timeout: 5.0)
    let initialAnchor = try XCTUnwrap(anchorBox.get())
    XCTAssertEqual(
      OutpostDriveSyncAnchorPayload.decode(initialAnchor.rawValue)?.seq,
      10
    )

    // 2. enumerateChanges delivers updated item with contentPolicy + deleted identifier.
    let changeObserver = StubChangeObserver()
    enumerator.enumerateChanges?(for: changeObserver, from: initialAnchor)
    XCTAssertTrue(changeObserver.wait())
    XCTAssertNil(changeObserver.error)
    XCTAssertEqual(changeObserver.updatedItems.count, 1)
    XCTAssertEqual(changeObserver.updatedItems.first?.itemIdentifier.rawValue, "item-updated")
    XCTAssertEqual(changeObserver.updatedItems.first?.contentPolicy, .downloadEagerlyAndKeepDownloaded)
    XCTAssertEqual(changeObserver.deletedIdentifiers.map(\.rawValue), ["item-deleted"])
    XCTAssertEqual(changeObserver.nextAnchor.flatMap { OutpostDriveSyncAnchorPayload.decode($0.rawValue)?.seq }, 12)

    // 3. 410 sync_cursor_expired maps to NSFileProviderError.syncAnchorExpired.
    let expiredObserver = StubChangeObserver()
    enumerator.enumerateChanges?(for: expiredObserver, from: NSFileProviderSyncAnchor(FileProviderSyncAnchor(seq: 1).encode()))
    XCTAssertTrue(expiredObserver.wait())
    let expiredErr = try XCTUnwrap(expiredObserver.error as NSError?)
    XCTAssertEqual(expiredErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(expiredErr.code, NSFileProviderError.syncAnchorExpired.rawValue)
  }

  func testHooksExposeCleanSeamsForTrashHoldAndShouldFetchContent() throws {
    let trashHookObserved = LockedBox<(String, Int)?>(nil)
    let hooks = OutpostDriveAdapterHooks(
      shouldFetchContentOnModify: { itemId in itemId == "file-resolve-server" },
      onTrashHoldStaged: { itemId, _, count in
        trashHookObserved.set((itemId, count))
      }
    )
    let h = try makeHarness(hooks: hooks)

    h.httpClient.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items/shared-1" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["id": "shared-1", "name": "Deck.pdf", "kind": "file", "size_bytes": 512, "write_etag": "\"w-s1\""])
        )
      }
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["affected_item_count": 1, "active_share_count": 2])
        )
      }
      if req.method == "GET" && req.url.path == "/api/v1/shares" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "items": [
              ["id": "sh-1", "item_id": "shared-1", "label": "Client link"],
              ["id": "sh-2", "item_id": "shared-1", "label": "Team link"],
            ]
          ])
        )
      }
      if req.method == "PATCH" && req.url.path == "/api/v1/drive/items/file-resolve-server" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["id": "file-resolve-server", "name": "renamed.md", "kind": "file", "size_bytes": 10, "write_etag": "\"w-2\""])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    // Active Share-Link Trash hold returns fileProviderErrorForRejectedDeletion(of:) and fires onTrashHoldStaged.
    let delExp = expectation(description: "trash hold rejects deletion")
    let delErr = LockedBox<Error?>(nil)
    _ = h.adapter.deleteItem(
      identifier: NSFileProviderItemIdentifier("shared-1"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w-s1\"".utf8), metadataVersion: Data("m".utf8)),
      options: [],
      request: NSFileProviderRequest()
    ) { err in
      delErr.set(err)
      delExp.fulfill()
    }
    wait(for: [delExp], timeout: 5.0)
    let nsDelErr = try XCTUnwrap(delErr.get() as NSError?)
    XCTAssertEqual(nsDelErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsDelErr.code, NSFileProviderError.deletionRejected.rawValue)
    XCTAssertEqual((nsDelErr.userInfo[NSFileProviderErrorItemKey] as? NSFileProviderItem)?.itemIdentifier.rawValue, "shared-1")
    XCTAssertEqual(trashHookObserved.get()?.0, "shared-1")
    XCTAssertEqual(trashHookObserved.get()?.1, 2)

    // shouldFetchContentOnModify hook propagates `shouldFetchContent = true` cleanly on modifyItem.
    let modExp = expectation(description: "modifyItem honors shouldFetchContent hook")
    let modShouldFetch = LockedBox<Bool>(false)
    _ = h.adapter.modifyItem(
      StubFileProviderItem(identifier: "file-resolve-server", filename: "renamed.md", contentType: .plainText),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w-1\"".utf8), metadataVersion: Data("m".utf8)),
      changedFields: [.filename],
      contents: nil,
      options: [],
      request: NSFileProviderRequest()
    ) { _, _, shouldFetch, err in
      XCTAssertNil(err)
      modShouldFetch.set(shouldFetch)
      modExp.fulfill()
    }
    wait(for: [modExp], timeout: 5.0)
    XCTAssertTrue(modShouldFetch.get())
  }

  func testAvailableOfflineToggleEmitsUpdatedContentPolicyEvenWithZeroServerChanges() throws {
    let h = try makeHarness()
    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          headers: ["X-Outpost-Latest-Seq": "20"],
          body: Self.jsonData(["items": [], "has_more": false])
        )
      }
      if req.url.path == "/api/v1/sync/changes" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["items": [], "latest_seq": 20, "has_more": false])
        )
      }
      if req.url.path == "/api/v1/drive/items/doc-toggle" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "doc-toggle",
            "name": "handbook.pdf",
            "kind": "file",
            "size_bytes": 4096,
            "write_etag": "\"w-hb-1\"",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let enumerator = try h.adapter.enumerator(for: .workingSet, request: NSFileProviderRequest())
    let anchorExp = expectation(description: "initial anchor")
    let anchorBox = LockedBox<NSFileProviderSyncAnchor?>(nil)
    enumerator.currentSyncAnchor? { anchor in
      anchorBox.set(anchor)
      anchorExp.fulfill()
    }
    wait(for: [anchorExp], timeout: 5.0)
    let anchor0 = try XCTUnwrap(anchorBox.get())

    // 1. Mark doc-toggle Available Offline locally (ZERO server changes).
    try h.marksStore.setMark(
      AvailableOfflineMark(
        itemId: "doc-toggle",
        itemKind: .file,
        itemName: "handbook.pdf",
        relativePath: "handbook.pdf",
        markedAt: "2026-12-24T12:00:00Z"
      ),
      account: h.account
    )

    let obs1 = StubChangeObserver()
    enumerator.enumerateChanges?(for: obs1, from: anchor0)
    XCTAssertTrue(obs1.wait())
    XCTAssertNil(obs1.error)
    XCTAssertEqual(obs1.updatedItems.count, 1)
    let markedItem = try XCTUnwrap(obs1.updatedItems.first)
    XCTAssertEqual(markedItem.itemIdentifier.rawValue, "doc-toggle")
    XCTAssertEqual(markedItem.contentPolicy, .downloadEagerlyAndKeepDownloaded)
    let anchor1 = try XCTUnwrap(obs1.nextAnchor)

    // 2. Remove Available Offline mark locally (ZERO server changes).
    try h.marksStore.removeMark(itemId: "doc-toggle", forAccount: h.account)

    let obs2 = StubChangeObserver()
    enumerator.enumerateChanges?(for: obs2, from: anchor1)
    XCTAssertTrue(obs2.wait())
    XCTAssertNil(obs2.error)
    XCTAssertEqual(obs2.updatedItems.count, 1)
    let unmarkedItem = try XCTUnwrap(obs2.updatedItems.first)
    XCTAssertEqual(unmarkedItem.itemIdentifier.rawValue, "doc-toggle")
    XCTAssertEqual(unmarkedItem.contentPolicy, .inherited)
    XCTAssertNotEqual(markedItem.itemVersion?.metadataVersion, unmarkedItem.itemVersion?.metadataVersion)
  }

  func testDeleteItemEnforcesDirectoryNotEmptyWhenNonRecursiveAndAllowsRecursiveTrash() throws {
    let h = try makeHarness()
    let folderHasChildren = LockedBox<Bool>(true)

    h.httpClient.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items/folder-1" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["id": "folder-1", "name": "Projects", "kind": "folder"])
        )
      }
      if req.method == "GET" && req.url.path == "/api/v1/drive/items" {
        let items: [[String: Any]] = folderHasChildren.get()
          ? [["id": "child-1", "parent_id": "folder-1", "name": "spec.md", "kind": "file", "size_bytes": 10]]
          : []
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["items": items, "has_more": false])
        )
      }
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash/impact" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["affected_item_count": 2, "active_share_count": 0])
        )
      }
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash" {
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    // 1. Non-recursive delete of non-empty folder -> NSFileProviderError.directoryNotEmpty, zero Trash calls!
    let expNonRec = expectation(description: "non-recursive non-empty fails")
    let errNonRec = LockedBox<Error?>(nil)
    _ = h.adapter.deleteItem(
      identifier: NSFileProviderItemIdentifier("folder-1"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("folder:0".utf8), metadataVersion: Data("m".utf8)),
      options: [],
      request: NSFileProviderRequest()
    ) { err in
      errNonRec.set(err)
      expNonRec.fulfill()
    }
    wait(for: [expNonRec], timeout: 5.0)
    let nsNonRec = try XCTUnwrap(errNonRec.get() as NSError?)
    XCTAssertEqual(nsNonRec.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsNonRec.code, NSFileProviderError.directoryNotEmpty.rawValue)
    XCTAssertFalse(h.httpClient.snapshotSentRequests().contains { $0.url.path == "/api/v1/drive/trash" })

    // 2. Recursive delete of non-empty folder -> succeeds via Trash!
    let expRec = expectation(description: "recursive delete succeeds")
    let errRec = LockedBox<Error?>(nil)
    _ = h.adapter.deleteItem(
      identifier: NSFileProviderItemIdentifier("folder-1"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("folder:0".utf8), metadataVersion: Data("m".utf8)),
      options: [.recursive],
      request: NSFileProviderRequest()
    ) { err in
      errRec.set(err)
      expRec.fulfill()
    }
    wait(for: [expRec], timeout: 5.0)
    XCTAssertNil(errRec.get())
    XCTAssertTrue(h.httpClient.snapshotSentRequests().contains { $0.url.path == "/api/v1/drive/trash" })

    // 3. Non-recursive delete of empty folder -> succeeds!
    folderHasChildren.set(false)
    let expEmpty = expectation(description: "non-recursive empty folder succeeds")
    let errEmpty = LockedBox<Error?>(nil)
    _ = h.adapter.deleteItem(
      identifier: NSFileProviderItemIdentifier("folder-1"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("folder:0".utf8), metadataVersion: Data("m".utf8)),
      options: [],
      request: NSFileProviderRequest()
    ) { err in
      errEmpty.set(err)
      expEmpty.fulfill()
    }
    wait(for: [expEmpty], timeout: 5.0)
    XCTAssertNil(errEmpty.get())
  }

  func testStrictVersioningWithoutWriteETagAndCompatibilityPauseUpgradeRecovery() throws {
    let h = try makeHarness()
    let payload = Data(repeating: 0x33, count: 4096)

    // 1. strictVersioning with fallback `file:size:mtime` (no write_etag) detects changed mtime -> versionNoLongerAvailable.
    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/no-etag-doc" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "no-etag-doc",
            "name": "legacy.bin",
            "kind": "file",
            "size_bytes": payload.count,
            "modified_at": "2026-12-24T01:00:00Z",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    h.httpClient.onDownload = { _, destURL, _ in
      try payload.write(to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 206,
        headers: ["Content-Range": "bytes 0-4095/\(payload.count)"],
        fileURL: destURL
      )
    }

    let staleFallbackVersion = NSFileProviderItemVersion(
      contentVersion: Data("file:\(payload.count):2026-12-24T00:00:00Z".utf8),
      metadataVersion: Data("m1".utf8)
    )
    let strictExp = expectation(description: "strictVersioning rejects changed fallback version")
    let strictErr = LockedBox<Error?>(nil)
    _ = h.adapter.fetchPartialContents(
      for: NSFileProviderItemIdentifier("no-etag-doc"),
      version: staleFallbackVersion,
      request: NSFileProviderRequest(),
      minimalRange: NSRange(location: 0, length: 4096),
      aligningTo: 4096,
      options: [.strictVersioning]
    ) { url, _, _, _, err in
      XCTAssertNil(url)
      strictErr.set(err)
      strictExp.fulfill()
    }
    wait(for: [strictExp], timeout: 5.0)
    let nsStrict = try XCTUnwrap(strictErr.get() as NSError?)
    XCTAssertEqual(nsStrict.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsStrict.code, NSFileProviderError.versionNoLongerAvailable.rawValue)

    // 2. Automatic `.compatibility` pause lifts cleanly when a newer protocol revision initializes.
    try h.controlStateStore.setCompatibility(
      DriveCompatibilityState(
        status: .appTooOld,
        clientProtocolRevision: 1,
        serverMinProtocolRevision: 2,
        message: "Update required",
        recordedAt: "2026-12-24T12:00:00Z"
      )
    )
    try h.controlStateStore.setPaused(true, by: .compatibility, reason: "Update required")
    XCTAssertTrue(h.controlStateStore.isPaused())

    let upgradedService = FileProviderService(
      authStore: h.authStore,
      httpClient: h.httpClient,
      stateStore: h.stateStore,
      conflictHandoffStore: FileProviderConflictHandoffStore(rootDirectoryURL: h.layout.fileProviderConflictsDirectoryURL),
      trashHoldCoordinator: FileProviderTrashHoldStore(rootDirectoryURL: h.layout.rootDirectoryURL),
      backgroundUploader: h.tusUploader,
      profile: .drive,
      protocolRevision: 2,
      sleep: { _ in }
    )
    let dlDir = self.tempDownloadDir!
    _ = try OutpostDriveReplicatedExtensionAdapter(
      domain: h.domain,
      config: h.config,
      service: upgradedService,
      availableOfflineMarksStore: h.marksStore,
      controlStateStore: h.controlStateStore,
      companionWaker: FailingOutpostDriveCompanionWaker(),
      userDefaults: userDefaults,
      temporaryDirectoryProvider: { dlDir }
    )
    XCTAssertFalse(h.controlStateStore.isPaused(), "Compatibility pause should lift automatically once protocol revision meets minimum")
    XCTAssertNil(h.controlStateStore.load()?.compatibilityState)

    // 3. Special sentinels `.trashContainer` / `.workingSet` rejected cleanly outside enumerator(for:).
    let trashItemExp = expectation(description: "item(for: .trashContainer) fails with featureUnsupported")
    let trashItemErr = LockedBox<Error?>(nil)
    _ = h.adapter.item(for: .trashContainer, request: NSFileProviderRequest()) { _, err in
      trashItemErr.set(err)
      trashItemExp.fulfill()
    }
    wait(for: [trashItemExp], timeout: 5.0)
    let nsTrashErr = try XCTUnwrap(trashItemErr.get() as NSError?)
    XCTAssertEqual(nsTrashErr.domain, NSCocoaErrorDomain)
    XCTAssertEqual(nsTrashErr.code, NSFeatureUnsupportedError)
  }

  func testCompatibilityPauseLiftsWhenSSEClearsAppTooOldBeforeExtensionRuns() async throws {
    let h = try makeHarness()
    let dlDir = self.tempDownloadDir!

    let workingSetCount = LockedBox<Int>(0)
    let errorResolvedCount = LockedBox<Int>(0)
    let adapter = try OutpostDriveReplicatedExtensionAdapter(
      domain: h.domain,
      config: h.config,
      service: h.service,
      availableOfflineMarksStore: h.marksStore,
      controlStateStore: h.controlStateStore,
      companionWaker: FailingOutpostDriveCompanionWaker(),
      userDefaults: userDefaults,
      temporaryDirectoryProvider: { dlDir },
      workingSetSignaler: { workingSetCount.set(workingSetCount.get() + 1) },
      errorResolvedSignaler: { errorResolvedCount.set(errorResolvedCount.get() + 1) }
    )

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/item-recovered" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "item-recovered",
            "name": "recovered.txt",
            "kind": "file",
            "size_bytes": 12,
            "write_etag": "\"w-rec\"",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    // 1. Simulate the exact race: extension paused with `.compatibility` on 426, then
    //    companion app's SSE/meta check transitioned `compatibilityState` to `.ok` (or `.updateSoon`)
    //    BEFORE the extension ran!
    try h.controlStateStore.setPaused(true, by: .compatibility, reason: "Update required")
    try h.controlStateStore.setCompatibility(
      DriveCompatibilityState(
        status: .updateSoon,
        clientProtocolRevision: 1,
        serverMinProtocolRevision: 1,
        serverWarnProtocolRevision: 2,
        recordedAt: "2026-12-24T12:00:00Z"
      )
    )

    // Preflight automatically lifts the orphaned `.compatibility` pause (preserving `.updateSoon`),
    // signals `signalErrorResolved(.cannotSynchronize)` + `.workingSet`, and lets the item load!
    let itemId: String? = await withCheckedContinuation { cont in
      _ = adapter.item(for: NSFileProviderItemIdentifier("item-recovered"), request: NSFileProviderRequest()) { item, err in
        XCTAssertNil(err)
        cont.resume(returning: item?.itemIdentifier.rawValue)
      }
    }
    XCTAssertEqual(itemId, "item-recovered")
    XCTAssertFalse(h.controlStateStore.isPaused())
    XCTAssertEqual(h.controlStateStore.load()?.compatibilityState?.status, .updateSoon)
    XCTAssertGreaterThanOrEqual(errorResolvedCount.get(), 1)
    XCTAssertGreaterThanOrEqual(workingSetCount.get(), 1)

    // 2. Manual user pause (`.app`) MUST NOT be lifted even when `compatibilityState` is `.ok`.
    try h.controlStateStore.setPaused(true, by: .app, reason: "User paused manually")
    try h.controlStateStore.setCompatibility(
      DriveCompatibilityState(status: .ok, clientProtocolRevision: 1, recordedAt: "2026-12-24T12:01:00Z")
    )
    adapter.clearCompatibilityPauseIfResolved()
    XCTAssertTrue(h.controlStateStore.isPaused())
    XCTAssertEqual(h.controlStateStore.load()?.pauseState.pausedBy, .app)
  }

  func testProductionAdapterUsesDynamicCustomCATrustAndSwitchesOnChangeAndClear() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    let domain = NSFileProviderDomain(
      identifier: NSFileProviderDomainIdentifier("com.tumbleweedlabs.outpost.drive.dynamic-ca-test"),
      displayName: "Outpost Drive Test"
    )
    let config = OutpostDriveMacConfig(
      teamID: "89YC3TME7T",
      appBundleID: "com.tumbleweedlabs.outpost.drive.dynamic-ca-test"
    )

    // Production adapter wires `DynamicCustomCASessionFactory` into its `URLSessionFileProviderHttpClient`
    // and `URLSessionAuthHttpClient` so CA updates take effect live without restarting `.appex`.
    let adapter = OutpostDriveReplicatedExtensionAdapter.makeProductionAdapter(
      domain: domain,
      config: config,
      layoutOverride: layout,
      userDefaults: userDefaults
    )
    let fpClient = try XCTUnwrap(adapter.service.httpClient as? URLSessionFileProviderHttpClient)
    let dynamicFactory = try XCTUnwrap(fpClient.sessionFactory as? DynamicCustomCASessionFactory)
    let authClient = try XCTUnwrap(adapter.service.authStore.httpClient as? URLSessionAuthHttpClient)
    XCTAssertTrue(authClient.sessionFactory is DynamicCustomCASessionFactory)

    // Initially no custom CA -> system default trust configuration.
    XCTAssertEqual(dynamicFactory.trustConfiguration, .systemDefault)

    // Generate two distinct self-signed root CA PEMs via openssl.
    let ca1PEM = try generateTestCAPEM(commonName: "OutpostDynamicCA1")
    let ca2PEM = try generateTestCAPEM(commonName: "OutpostDynamicCA2")

    // 1. Import CA1 -> running adapter's session factory reflects CA1 immediately and
    //    `URLSessionFileProviderHttpClient` reloads its pooled session on next access!
    _ = try customCAStore.importPEMString(ca1PEM, sourceFilename: "ca1.pem")
    let ca1Config = try OutpostTLSTrustConfiguration(pemString: ca1PEM)
    XCTAssertEqual(dynamicFactory.trustConfiguration, ca1Config)
    XCTAssertEqual(fpClient.sessionFactory.trustConfiguration, ca1Config)
    let sessionConfigAfterCA1 = fpClient.transferSessionConfiguration
    XCTAssertNotNil(sessionConfigAfterCA1)

    // 2. Replace with CA2 -> running adapter switches trust immediately to CA2.
    _ = try customCAStore.importPEMString(ca2PEM, sourceFilename: "ca2.pem")
    let ca2Config = try OutpostTLSTrustConfiguration(pemString: ca2PEM)
    XCTAssertEqual(dynamicFactory.trustConfiguration, ca2Config)
    XCTAssertNotEqual(ca1Config, ca2Config)
    _ = fpClient.transferSessionConfiguration

    // 3. Clear custom CA -> running adapter immediately reverts to `.systemDefault`.
    try customCAStore.clear()
    XCTAssertEqual(dynamicFactory.trustConfiguration, .systemDefault)
    XCTAssertEqual(fpClient.sessionFactory.trustConfiguration, .systemDefault)
    _ = fpClient.transferSessionConfiguration
  }

  func testSystemCompanionWakerSuppressesWakeDuringXCTestRuns() async throws {
    let url = try XCTUnwrap(URL(string: "outpost-drive://open-ui?tab=conflicts&item_id=test"))
    let result = await SystemOutpostDriveCompanionWaker().wakeCompanionApp(url: url)
    switch result {
    case .success:
      XCTFail("Expected SystemOutpostDriveCompanionWaker to suppress NSWorkspace.open during XCTest runs.")
    case .failure(let error):
      XCTAssertTrue(
        error.localizedDescription.contains("suppressed during XCTest"),
        "Unexpected error: \(error.localizedDescription)"
      )
    }
  }

  private func generateTestCAPEM(commonName: String) throws -> String {
    let keyPath = tempDir.appendingPathComponent("\(commonName).key").path
    let certPath = tempDir.appendingPathComponent("\(commonName).pem").path
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
    proc.arguments = [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-subj", "/CN=\(commonName)",
    ]
    proc.standardOutput = Pipe()
    proc.standardError = Pipe()
    try proc.run()
    proc.waitUntilExit()
    XCTAssertEqual(proc.terminationStatus, 0)
    return try String(contentsOfFile: certPath, encoding: .utf8)
  }
}

private final class LockedBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: T

  init(_ value: T) {
    self.value = value
  }

  func get() -> T {
    lock.withLock { value }
  }

  func set(_ next: T) {
    lock.withLock { value = next }
  }

  func mutate(_ body: (inout T) -> Void) {
    lock.withLock { body(&value) }
  }
}
