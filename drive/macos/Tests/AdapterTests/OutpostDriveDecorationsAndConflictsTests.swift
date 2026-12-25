import CryptoKit
import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import UniformTypeIdentifiers
import XCTest
@testable import OutpostDriveFileProviderAdapter

// MARK: - Shared Deterministic Test Doubles (Zero Sleep)

private final class SyncBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: T

  init(_ value: T) {
    self.value = value
  }

  func get() -> T { lock.withLock { value } }
  func set(_ next: T) { lock.withLock { value = next } }
  func mutate(_ body: (inout T) -> Void) { lock.withLock { body(&value) } }
}

private final class TestItemTemplate: NSObject, NSFileProviderItem, @unchecked Sendable {
  let itemIdentifier: NSFileProviderItemIdentifier
  let parentItemIdentifier: NSFileProviderItemIdentifier
  let filename: String
  let contentType: UTType
  let documentSize: NSNumber?
  let contentModificationDate: Date?
  let itemVersion: NSFileProviderItemVersion

  init(
    identifier: String,
    parentIdentifier: NSFileProviderItemIdentifier = .rootContainer,
    filename: String,
    contentType: UTType = .plainText,
    documentSize: Int64? = nil,
    contentVersion: Data = Data("etag:\"w1\"".utf8),
    metadataVersion: Data = Data("m1".utf8)
  ) {
    self.itemIdentifier = identifier == FileProviderConstants.rootIdentifier
      ? .rootContainer
      : NSFileProviderItemIdentifier(identifier)
    self.parentItemIdentifier = parentIdentifier
    self.filename = filename
    self.contentType = contentType
    self.documentSize = documentSize.map(NSNumber.init(value:))
    self.contentModificationDate = Date()
    self.itemVersion = NSFileProviderItemVersion(
      contentVersion: contentVersion,
      metadataVersion: metadataVersion
    )
    super.init()
  }
}

private final class RecordingChangeObserver: NSObject, NSFileProviderChangeObserver, @unchecked Sendable {
  private let lock = NSLock()
  private let semaphore = DispatchSemaphore(value: 0)
  private(set) var updatedItems: [NSFileProviderItem] = []
  private(set) var deletedIdentifiers: [NSFileProviderItemIdentifier] = []
  private(set) var nextAnchor: NSFileProviderSyncAnchor?
  private(set) var error: Error?

  func didUpdate(_ updatedItems: [NSFileProviderItemProtocol]) {
    lock.withLock { self.updatedItems.append(contentsOf: updatedItems) }
  }

  func didDeleteItems(withIdentifiers deletedItemIdentifiers: [NSFileProviderItemIdentifier]) {
    lock.withLock { self.deletedIdentifiers.append(contentsOf: deletedItemIdentifiers) }
  }

  func finishEnumeratingChanges(upTo anchor: NSFileProviderSyncAnchor, moreComing: Bool) {
    lock.withLock { self.nextAnchor = anchor }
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

private final class ConflictTestHTTPClient: FileProviderHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var sentRequests: [FileProviderHttpRequest] = []
  private(set) var uploadRequests: [FileProviderHttpRequest] = []
  private(set) var downloadRequests: [FileProviderHttpRequest] = []

  var onSend: (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)?
  var onUpload: (@Sendable (FileProviderHttpRequest, URL, Progress?) throws -> FileProviderHttpResponse)?
  var onDownload: (@Sendable (FileProviderHttpRequest, URL, Progress?) throws -> FileProviderDownloadResponse)?

  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    let handler = lock.withLock { () -> (@Sendable (FileProviderHttpRequest) throws -> FileProviderHttpResponse)? in
      sentRequests.append(request)
      return onSend
    }
    guard let handler else { return FileProviderHttpResponse(statusCode: 404) }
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
    guard let handler else { return FileProviderDownloadResponse(statusCode: 404) }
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
    guard let handler else { return FileProviderHttpResponse(statusCode: 500) }
    return try handler(request, fileURL, progress)
  }

  func snapshotSent() -> [FileProviderHttpRequest] { lock.withLock { sentRequests } }
  func snapshotUploads() -> [FileProviderHttpRequest] { lock.withLock { uploadRequests } }
}

private final class ConflictTestTusUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    .completed(itemId: "tus-1", etag: "\"w-tus\"")
  }
  func uploadViaTus(_ request: FileProviderTusUploadRequest, progress: Progress?) throws -> FileProviderTusUploadOutcome {
    .completed(itemId: "tus-1", etag: "\"w-tus\"")
  }
}

private final class RecordingCompanionWaker: OutpostDriveCompanionWaking, @unchecked Sendable {
  private let lock = NSLock()
  private let semaphore = DispatchSemaphore(value: 0)
  private(set) var openedURLs: [URL] = []
  var result: Result<Void, Error> = .success(())
  var onOpen: (@Sendable (URL) -> Void)?

  func wakeCompanionApp(url: URL) async -> Result<Void, Error> {
    let (res, cb) = lock.withLock { () -> (Result<Void, Error>, (@Sendable (URL) -> Void)?) in
      openedURLs.append(url)
      return (result, onOpen)
    }
    cb?(url)
    semaphore.signal()
    return res
  }

  func waitForWake(timeout: TimeInterval = 5.0) -> Bool {
    semaphore.wait(timeout: .now() + timeout) == .success
  }

  func snapshotURLs() -> [URL] { lock.withLock { openedURLs } }
}

// MARK: - Decorations, Conflicts, shouldFetchContent & Trash-Hold Adapter Tests

final class OutpostDriveDecorationsAndConflictsTests: XCTestCase {
  private var tempDir: URL!
  private var tempDownloadDir: URL!
  private var userDefaultsSuiteName: String!
  private var userDefaults: UserDefaults!

  override func setUpWithError() throws {
    try super.setUpWithError()
    let id = UUID().uuidString.lowercased()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-dec-tests-\(id)", isDirectory: true)
    tempDownloadDir = tempDir.appendingPathComponent("fp-temp", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDownloadDir, withIntermediateDirectories: true)
    userDefaultsSuiteName = "com.tumbleweedlabs.outpost.dec-tests.\(id)"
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
    let authStore: OutpostAuthStoreCore
    let httpClient: ConflictTestHTTPClient
    let conflictStore: FileProviderConflictHandoffStore
    let intentStore: ConflictResolutionIntentStore
    let trashHoldStore: TrashHoldStore
    let openUIRequestStore: OpenUIRequestStore
    let waker: RecordingCompanionWaker
    let workingSetSignals: SyncBox<Int>
    let clockDate: SyncBox<Date>
    let adapter: OutpostDriveReplicatedExtensionAdapter
  }

  private func makeHarness(
    initialDate: Date = OutpostISO8601.parse("2026-12-24T12:00:00Z")!
  ) throws -> Harness {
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
    let userId = "usr-1354"
    try authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: instanceUrl,
        clientId: "outpost-drive",
        familyId: "fam-1354",
        refreshToken: "ref-1354",
        accessToken: "acc-1354",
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
        serverVersion: "1.6.0",
        updatedAt: OutpostAuthStoreCore.formatISO8601(Date())
      )
    )

    let httpClient = ConflictTestHTTPClient()
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    let trashCoordinator = FileProviderTrashHoldStore(rootDirectoryURL: layout.rootDirectoryURL)
    let clockDate = SyncBox(initialDate)
    let workingSetSignals = SyncBox(0)

    let service = FileProviderService(
      authStore: authStore,
      httpClient: httpClient,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      trashHoldCoordinator: trashCoordinator,
      backgroundUploader: ConflictTestTusUploader(),
      profile: .drive,
      clock: { clockDate.get() },
      sleep: { _ in },
      onParentRefreshNeeded: { _ in workingSetSignals.mutate { $0 += 1 } }
    )

    let intentStore = ConflictResolutionIntentStore(layout: layout)
    let trashHoldStore = TrashHoldStore(layout: layout)
    let openUIStore = OpenUIRequestStore(layout: layout)
    let waker = RecordingCompanionWaker()
    let dlDir = self.tempDownloadDir!

    let adapter = try OutpostDriveReplicatedExtensionAdapter(
      domain: domain,
      config: config,
      layout: layout,
      service: service,
      conflictResolutionIntentStore: intentStore,
      trashHoldStore: trashHoldStore,
      openUIRequestStore: openUIStore,
      companionWaker: waker,
      userDefaults: userDefaults,
      temporaryDirectoryProvider: { dlDir },
      workingSetSignaler: { workingSetSignals.mutate { $0 += 1 } },
      clock: { clockDate.get() }
    )

    return Harness(
      layout: layout,
      config: config,
      domain: domain,
      account: OutpostDriveAccountKey(instanceUrl: instanceUrl, userId: userId),
      authStore: authStore,
      httpClient: httpClient,
      conflictStore: conflictStore,
      intentStore: intentStore,
      trashHoldStore: trashHoldStore,
      openUIRequestStore: openUIStore,
      waker: waker,
      workingSetSignals: workingSetSignals,
      clockDate: clockDate,
      adapter: adapter
    )
  }

  private static func jsonData(_ object: Any) -> Data {
    (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
  }

  private static func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  // MARK: - AC 4: Decoration Priority & NSFileProviderItemDecorating

  func testDecorationPriorityConflictBeatsSyncErrorAndSharingNeverCollides() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let config = OutpostDriveMacConfig(teamID: "TEAM123456", appBundleID: "com.tumbleweedlabs.outpost.drive")
    let account = OutpostDriveAccountKey(instanceUrl: "https://drive.example.com", userId: "usr-1")

    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    let trashHoldStore = TrashHoldStore(layout: layout)
    let syncErrorTracker = OutpostDriveSyncErrorTracker()
    let activeShareTracker = OutpostDriveActiveShareTracker(trashHoldStore: trashHoldStore)

    let resolver = OutpostDriveDecorationResolver(
      config: config,
      conflictHandoffStore: conflictStore,
      trashHoldStore: trashHoldStore,
      syncErrorTracker: syncErrorTracker,
      activeShareTracker: activeShareTracker
    )

    let conflictID = NSFileProviderItemDecorationIdentifier(config.conflictDecorationIdentifier)
    let syncErrorID = NSFileProviderItemDecorationIdentifier(config.syncErrorDecorationIdentifier)
    let shareLinkID = NSFileProviderItemDecorationIdentifier(config.shareLinkDecorationIdentifier)

    let localFile = tempDir.appendingPathComponent("local.md")
    try Data("local edit".utf8).write(to: localFile)
    _ = try conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cf-1",
        instanceUrl: account.instanceUrl,
        userId: account.userId,
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "item-1",
        itemKind: .file,
        itemName: "Spec.md",
        idempotencyKey: "idem-1",
        createdAt: "2026-12-24T12:00:00Z",
        localSourceURL: localFile,
        localModifiedAt: "2026-12-24T12:00:00Z"
      )
    )
    syncErrorTracker.recordError(forItemId: "item-1")
    syncErrorTracker.recordError(forItemId: "item-2")
    activeShareTracker.markItemShared("item-1")
    activeShareTracker.markItemShared("item-2")
    activeShareTracker.markItemShared("item-3")

    let snap = resolver.snapshot(forAccount: account)
    XCTAssertEqual(resolver.decorations(forItemIdentifier: FileProviderConstants.rootIdentifier, snapshot: snap), [])
    XCTAssertEqual(resolver.decorations(forItemIdentifier: "item-1", snapshot: snap), [conflictID, shareLinkID])
    XCTAssertEqual(resolver.decorations(forItemIdentifier: "item-2", snapshot: snap), [syncErrorID, shareLinkID])
    XCTAssertEqual(resolver.decorations(forItemIdentifier: "item-3", snapshot: snap), [shareLinkID])
    XCTAssertEqual(resolver.decorations(forItemIdentifier: "item-4", snapshot: snap), [])

    let meta = FileProviderItemMetadata.fromDriveItem(
      FileProviderDriveItem(
        id: "item-1",
        parentId: nil,
        name: "Spec.md",
        kind: "file",
        sizeBytes: 10,
        writeETag: "\"w1\""
      ),
      writeEnabled: true
    )
    let plainItem = OutpostDriveFileProviderItem(metadata: meta, contentPolicy: .inherited)
    let conflictedSharedItem = OutpostDriveFileProviderItem(
      metadata: meta,
      contentPolicy: .inherited,
      decorations: [conflictID, shareLinkID]
    )
    let sharedOnlyItem = OutpostDriveFileProviderItem(
      metadata: meta,
      contentPolicy: .inherited,
      decorations: [shareLinkID]
    )

    XCTAssertNil(plainItem.decorations)
    XCTAssertEqual(conflictedSharedItem.decorations, [conflictID, shareLinkID])
    XCTAssertEqual(sharedOnlyItem.decorations, [shareLinkID])
    XCTAssertEqual(plainItem.itemVersion.contentVersion, conflictedSharedItem.itemVersion.contentVersion)
    XCTAssertNotEqual(plainItem.itemVersion.metadataVersion, conflictedSharedItem.itemVersion.metadataVersion)
    XCTAssertNotEqual(conflictedSharedItem.itemVersion.metadataVersion, sharedOnlyItem.itemVersion.metadataVersion)
  }

  func testTrashHoldAlsoAppliesConflictBadgeAndActiveShareLinkDecoration() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let config = OutpostDriveMacConfig(teamID: "TEAM123456", appBundleID: "com.tumbleweedlabs.outpost.drive")
    let account = OutpostDriveAccountKey(instanceUrl: "https://drive.example.com", userId: "usr-1")

    let conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)
    let trashHoldStore = TrashHoldStore(layout: layout)
    let syncErrorTracker = OutpostDriveSyncErrorTracker()
    let activeShareTracker = OutpostDriveActiveShareTracker(trashHoldStore: trashHoldStore)
    let resolver = OutpostDriveDecorationResolver(
      config: config,
      conflictHandoffStore: conflictStore,
      trashHoldStore: trashHoldStore,
      syncErrorTracker: syncErrorTracker,
      activeShareTracker: activeShareTracker
    )

    try trashHoldStore.upsertHold(
      TrashImpactHoldRecord(
        holdId: "hold-shared-1",
        itemId: "item-held",
        itemKind: .file,
        itemName: "Deck.pdf",
        expectedWriteEtag: "\"w1\"",
        activeShareLinks: [
          TrashImpactShareLinkSummary(shareId: "sh-1", label: "Public", itemId: "item-held"),
        ],
        affectedShareCount: 1,
        createdAt: "2026-12-24T12:00:00Z",
        updatedAt: "2026-12-24T12:00:00Z"
      ),
      account: account
    )

    let snap = resolver.snapshot(forAccount: account)
    XCTAssertEqual(
      resolver.decorations(forItemIdentifier: "item-held", snapshot: snap),
      [
        NSFileProviderItemDecorationIdentifier(config.conflictDecorationIdentifier),
        NSFileProviderItemDecorationIdentifier(config.shareLinkDecorationIdentifier),
      ]
    )
  }

  // MARK: - AC 1: Genuine 412 Conflicts -> cannotSynchronize (-2005), Re-Edits & Self-Heal

  func testGenuine412ConflictReturnsCannotSynchronizeUpdatesOnReEditAndSelfHealsOnMatchingSHA256() throws {
    let h = try makeHarness()
    let serverBytes = Data("Server authoritative v2 content\n".utf8)
    let serverSha = Self.sha256Hex(serverBytes)
    let localEdit1 = tempDir.appendingPathComponent("edit1.md")
    let localEdit2 = tempDir.appendingPathComponent("edit2.md")
    let localEditMatchesServer = tempDir.appendingPathComponent("edit3.md")
    let siblingFile = tempDir.appendingPathComponent("sibling.md")
    try Data("Local draft one\n".utf8).write(to: localEdit1)
    try Data("Local draft two (updated)\n".utf8).write(to: localEdit2)
    try serverBytes.write(to: localEditMatchesServer)
    try Data("Sibling unaffected\n".utf8).write(to: siblingFile)

    h.httpClient.onUpload = { req, _, _ in
      if req.url.absoluteString.contains("sibling.md") {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "item-sibling",
            "name": "sibling.md",
            "kind": "file",
            "size_bytes": 19,
            "write_etag": "\"w-sib-2\"",
          ])
        )
      }
      // Report hits 412 precondition failed because server advanced to "w2".
      return FileProviderHttpResponse(
        statusCode: 412,
        body: Self.jsonData(["code": "version_conflict", "current_etag": "\"w2\""])
      )
    }

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/item-report" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "item-report",
            "name": "report.md",
            "kind": "file",
            "size_bytes": serverBytes.count,
            "write_etag": "\"w2\"",
            "content_sha256": serverSha,
            "modified_at": "2026-12-24T11:55:00Z",
            "last_modified_device_name": "MacBook Air",
            "last_modified_source": "drive",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    h.httpClient.onDownload = { _, destURL, _ in
      try serverBytes.write(to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"w2\""],
        fileURL: destURL
      )
    }

    // 1. First divergent edit -> NSFileProviderError.cannotSynchronize (-2005) & staged conflict!
    let exp1 = expectation(description: "first 412 conflict")
    let err1 = SyncBox<Error?>(nil)
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-report", filename: "report.md"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: localEdit1,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      XCTAssertNil(item)
      err1.set(err)
      exp1.fulfill()
    }
    wait(for: [exp1], timeout: 5.0)

    let nsErr1 = try XCTUnwrap(err1.get() as NSError?)
    XCTAssertEqual(nsErr1.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsErr1.code, NSFileProviderError.cannotSynchronize.rawValue)
    XCTAssertEqual(nsErr1.code, -2005)

    let staged1 = h.conflictStore.listConflictEnvelopes(forItemId: "item-report")
    XCTAssertEqual(staged1.count, 1)
    let firstConflictId = try XCTUnwrap(staged1.first?.conflictId)
    let firstCreatedAt = try XCTUnwrap(staged1.first?.createdAt)
    XCTAssertEqual(staged1.first?.localVersion.contentSha256, Self.sha256Hex(Data("Local draft one\n".utf8)))
    XCTAssertEqual(staged1.first?.serverVersion?.writeEtag, "\"w2\"")
    XCTAssertEqual(staged1.first?.serverVersion?.lastModifiedDeviceName, "MacBook Air")

    // Item now carries the Conflict Badge decoration.
    let itemExp = expectation(description: "conflicted item has Conflict badge")
    let decoratedItem = SyncBox<NSFileProviderItem?>(nil)
    _ = h.adapter.item(for: NSFileProviderItemIdentifier("item-report"), request: NSFileProviderRequest()) { item, err in
      XCTAssertNil(err)
      decoratedItem.set(item)
      itemExp.fulfill()
    }
    wait(for: [itemExp], timeout: 5.0)
    let decItem = try XCTUnwrap(decoratedItem.get() as? OutpostDriveFileProviderItem)
    XCTAssertEqual(
      decItem.decorations,
      [NSFileProviderItemDecorationIdentifier(h.config.conflictDecorationIdentifier)]
    )

    // Sibling item is NOT paused or affected by item-report's conflict.
    let sibExp = expectation(description: "sibling item syncs normally")
    let sibErr = SyncBox<Error?>(nil)
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-sibling", filename: "sibling.md"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w-sib-1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: siblingFile,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, _, err in
      XCTAssertEqual(item?.itemIdentifier.rawValue, "item-sibling")
      sibErr.set(err)
      sibExp.fulfill()
    }
    wait(for: [sibExp], timeout: 5.0)
    XCTAssertNil(sibErr.get())

    // 2. Subsequent local edit #2 (still divergent) updates staged local copy & timestamp on the SAME conflictId.
    h.clockDate.set(OutpostISO8601.parse("2026-12-24T12:05:00Z")!)
    let exp2 = expectation(description: "second divergent edit updates staged conflict")
    let err2 = SyncBox<Error?>(nil)
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-report", filename: "report.md"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: localEdit2,
      options: [],
      request: NSFileProviderRequest()
    ) { _, _, _, err in
      err2.set(err)
      exp2.fulfill()
    }
    wait(for: [exp2], timeout: 5.0)
    XCTAssertEqual((err2.get() as NSError?)?.code, NSFileProviderError.cannotSynchronize.rawValue)

    let staged2 = h.conflictStore.listConflictEnvelopes(forItemId: "item-report")
    XCTAssertEqual(staged2.count, 1, "Re-editing a conflicted file must update the single conflict envelope, not spawn duplicates")
    XCTAssertEqual(staged2.first?.conflictId, firstConflictId)
    XCTAssertEqual(staged2.first?.createdAt, firstCreatedAt)
    XCTAssertEqual(staged2.first?.localVersion.contentSha256, Self.sha256Hex(Data("Local draft two (updated)\n".utf8)))
    XCTAssertNotEqual(staged2.first?.localVersion.modifiedAt, staged1.first?.localVersion.modifiedAt)

    // 3. Subsequent local edit #3 matches server `content_sha256` -> self-heals & clears Conflict badge!
    h.clockDate.set(OutpostISO8601.parse("2026-12-24T12:10:00Z")!)
    let exp3 = expectation(description: "matching edit self-heals conflict")
    let healedItem = SyncBox<NSFileProviderItem?>(nil)
    let healedErr = SyncBox<Error?>(nil)
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-report", filename: "report.md"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: localEditMatchesServer,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, shouldFetch, err in
      XCTAssertFalse(shouldFetch)
      healedItem.set(item)
      healedErr.set(err)
      exp3.fulfill()
    }
    wait(for: [exp3], timeout: 5.0)
    XCTAssertNil(healedErr.get())
    XCTAssertTrue(h.conflictStore.listConflictEnvelopes(forItemId: "item-report").isEmpty)
    let resolvedFPItem = try XCTUnwrap(healedItem.get() as? OutpostDriveFileProviderItem)
    XCTAssertNil(resolvedFPItem.decorations, "Self-healed item must clear its Conflict badge")
    XCTAssertEqual(
      FileProviderItemMetadata.extractWriteETag(fromContentVersion: resolvedFPItem.itemVersion.contentVersion),
      "\"w2\""
    )
  }

  // MARK: - AC 2: Keep the Server's (`shouldFetchContent = true`) & Badge Clearing

  func testKeepServerConflictResolutionIntentReturnsShouldFetchContentTrueAndCompletesOnFetchContents() throws {
    let h = try makeHarness()
    let serverBytes = Data("Authoritative server bytes\n".utf8)
    let localStaleFile = tempDir.appendingPathComponent("stale-local.md")
    try Data("Stale local edit to discard\n".utf8).write(to: localStaleFile)

    let simulateOffline = SyncBox(false)
    let serverDeleted = SyncBox(false)

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/item-doc" {
        if simulateOffline.get() {
          throw URLError(.notConnectedToInternet)
        }
        if serverDeleted.get() {
          return FileProviderHttpResponse(statusCode: 404)
        }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "item-doc",
            "name": "doc.md",
            "kind": "file",
            "size_bytes": serverBytes.count,
            "write_etag": "\"w-server-9\"",
            "content_sha256": Self.sha256Hex(serverBytes),
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    h.httpClient.onDownload = { _, destURL, _ in
      try serverBytes.write(to: destURL)
      return FileProviderDownloadResponse(
        statusCode: 200,
        headers: ["X-Outpost-Write-ETag": "\"w-server-9\""],
        fileURL: destURL
      )
    }

    // Write the frozen Keep the server's intent (`shouldFetchContent = true`), matching
    // `DriveConflictResolutionService.resolveKeepServer`.
    let intent = ConflictResolutionIntent(
      intentId: "intent-ks-1",
      conflictId: "cf-ks-1",
      itemId: "item-doc",
      strategy: .keepServer,
      shouldFetchContent: true,
      targetServerWriteEtag: "\"w-server-9\"",
      state: .pending,
      requestedAt: "2026-12-24T12:00:00Z",
      requestedBy: .app
    )
    try h.intentStore.upsertIntent(intent, account: h.account, now: "2026-12-24T12:00:00Z")

    // 1. If offline during modifyItem retry, intent MUST remain `.pending` and return `.serverUnreachable`.
    simulateOffline.set(true)
    let offlineExp = expectation(description: "offline retry preserves pending intent")
    let offlineErr = SyncBox<Error?>(nil)
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-doc", filename: "doc.md"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: localStaleFile,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, shouldFetch, err in
      XCTAssertNil(item)
      XCTAssertFalse(shouldFetch)
      offlineErr.set(err)
      offlineExp.fulfill()
    }
    wait(for: [offlineExp], timeout: 5.0)
    XCTAssertEqual((offlineErr.get() as NSError?)?.code, NSFileProviderError.serverUnreachable.rawValue)
    XCTAssertEqual(h.intentStore.intent(forItemId: "item-doc", forAccount: h.account)?.state, .pending)

    // 2. Online retry honors Keep the server's WITHOUT uploading local bytes, returns updated
    //    server item with `shouldFetchContent = true` and cleared Conflict badge, and marks `.appliedByExtension`.
    simulateOffline.set(false)
    let resolveExp = expectation(description: "keepServer returns shouldFetchContent = true")
    let resolvedOut = SyncBox<(NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?)>((nil, [], false, nil))
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-doc", filename: "doc.md"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: localStaleFile,
      options: [],
      request: NSFileProviderRequest()
    ) { item, pending, shouldFetch, err in
      resolvedOut.set((item, pending, shouldFetch, err))
      resolveExp.fulfill()
    }
    wait(for: [resolveExp], timeout: 5.0)

    XCTAssertTrue(h.httpClient.snapshotUploads().isEmpty, "Keep the server's must NEVER upload stale local contents")
    XCTAssertNil(resolvedOut.get().3)
    XCTAssertTrue(resolvedOut.get().2, "Expected shouldFetchContent = true")
    XCTAssertEqual(resolvedOut.get().1, [])
    let updatedItem = try XCTUnwrap(resolvedOut.get().0 as? OutpostDriveFileProviderItem)
    XCTAssertNil(updatedItem.decorations, "Conflict badge must be cleared on updated server item")
    XCTAssertEqual(
      FileProviderItemMetadata.extractWriteETag(fromContentVersion: updatedItem.itemVersion.contentVersion),
      "\"w-server-9\""
    )
    XCTAssertEqual(
      h.intentStore.intent(forItemId: "item-doc", forAccount: h.account)?.state,
      .appliedByExtension
    )

    // 3. `fileproviderd` follows up with `fetchContents` to replace local bytes -> marks intent `.completed`.
    let fetchExp = expectation(description: "fetchContents downloads server copy and completes intent")
    let fetchedURL = SyncBox<URL?>(nil)
    _ = h.adapter.fetchContents(
      for: NSFileProviderItemIdentifier("item-doc"),
      version: updatedItem.itemVersion,
      request: NSFileProviderRequest()
    ) { url, _, err in
      XCTAssertNil(err)
      fetchedURL.set(url)
      fetchExp.fulfill()
    }
    wait(for: [fetchExp], timeout: 5.0)
    let dlURL = try XCTUnwrap(fetchedURL.get())
    XCTAssertEqual(try Data(contentsOf: dlURL), serverBytes)
    XCTAssertEqual(
      h.intentStore.intent(forItemId: "item-doc", forAccount: h.account)?.state,
      .completed
    )

    // 4. `edit_vs_remote_delete` + Keep the server's (server returns 404) -> returns `(nil, [], false, nil)` and marks `.completed`.
    let deleteIntent = ConflictResolutionIntent(
      intentId: "intent-ks-del",
      conflictId: "cf-ks-del",
      itemId: "item-doc",
      strategy: .keepServer,
      shouldFetchContent: true,
      state: .pending,
      requestedAt: "2026-12-24T12:15:00Z",
      requestedBy: .app
    )
    try h.intentStore.upsertIntent(deleteIntent, account: h.account, now: "2026-12-24T12:15:00Z")
    serverDeleted.set(true)

    let delResolveExp = expectation(description: "edit_vs_remote_delete keepServer returns nil item with nil error")
    let delOut = SyncBox<(NSFileProviderItem?, Bool, Error?)>((nil, true, nil))
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-doc", filename: "doc.md"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: localStaleFile,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, shouldFetch, err in
      delOut.set((item, shouldFetch, err))
      delResolveExp.fulfill()
    }
    wait(for: [delResolveExp], timeout: 5.0)
    XCTAssertNil(delOut.get().0)
    XCTAssertFalse(delOut.get().1)
    XCTAssertNil(delOut.get().2)
    XCTAssertEqual(
      h.intentStore.intent(forItemId: "item-doc", forAccount: h.account)?.state,
      .completed
    )
  }

  // MARK: - AC 3: deleteItem Share-Link Trash-Impact Hold Rejection & Confirmed Deletion

  func testDeleteItemRejectsUnconfirmedShareLinkHoldWakesAppAndCompletesAfterConfirmation() throws {
    let h = try makeHarness()
    let activeShareIds = SyncBox<[String]>(["sh-1"])
    let trashCalledCount = SyncBox<Int>(0)

    h.httpClient.onSend = { req in
      if req.method == "GET" && req.url.path == "/api/v1/drive/items/shared-file" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "shared-file",
            "name": "Roadmap.pdf",
            "kind": "file",
            "size_bytes": 2048,
            "write_etag": "\"w-road-1\"",
          ])
        )
      }
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash/impact" {
        let count = activeShareIds.get().count
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["affected_item_count": 1, "active_share_count": count])
        )
      }
      if req.method == "GET" && req.url.path == "/api/v1/shares" {
        let items = activeShareIds.get().map { sid in
          ["id": sid, "item_id": "shared-file", "label": "Link \(sid)", "status": "active"] as [String: Any]
        }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["items": items, "has_more": false])
        )
      }
      if req.method == "POST" && req.url.path == "/api/v1/drive/trash" {
        trashCalledCount.mutate { $0 += 1 }
        return FileProviderHttpResponse(statusCode: 204)
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let baseVersion = NSFileProviderItemVersion(
      contentVersion: Data("etag:\"w-road-1\"".utf8),
      metadataVersion: Data("m1".utf8)
    )

    // 1. Unconfirmed delete -> NSError.fileProviderErrorForRejectedDeletion(of: existingItem), ZERO Trash calls!
    let exp1 = expectation(description: "unconfirmed trash rejected")
    let err1 = SyncBox<Error?>(nil)
    _ = h.adapter.deleteItem(
      identifier: NSFileProviderItemIdentifier("shared-file"),
      baseVersion: baseVersion,
      options: [],
      request: NSFileProviderRequest()
    ) { err in
      err1.set(err)
      exp1.fulfill()
    }
    wait(for: [exp1], timeout: 5.0)

    let nsErr1 = try XCTUnwrap(err1.get() as NSError?)
    XCTAssertEqual(nsErr1.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(nsErr1.code, NSFileProviderError.deletionRejected.rawValue)
    let rejectedItem = try XCTUnwrap(nsErr1.userInfo[NSFileProviderErrorItemKey] as? OutpostDriveFileProviderItem)
    XCTAssertEqual(rejectedItem.itemIdentifier.rawValue, "shared-file")
    XCTAssertEqual(rejectedItem.filename, "Roadmap.pdf")
    XCTAssertEqual(trashCalledCount.get(), 0)

    // Hold persisted in TrashHoldStore & companion wake opened Conflicts tab.
    let hold = try XCTUnwrap(h.trashHoldStore.hold(forItemId: "shared-file", forAccount: h.account))
    XCTAssertEqual(hold.affectedShareCount, 1)
    XCTAssertTrue(h.waker.waitForWake())
    let wakeURL = try XCTUnwrap(h.waker.snapshotURLs().first)
    if case .openUI(let tab, _, let itemId) = OutpostDriveCustomURL.parse(wakeURL, expectedScheme: h.config.urlScheme) {
      XCTAssertEqual(tab, .conflicts)
      XCTAssertEqual(itemId, "shared-file")
    } else {
      XCTFail("Expected open-ui conflicts wake URL, got \(wakeURL)")
    }
    XCTAssertEqual(h.openUIRequestStore.load()?.tab, .conflicts)
    XCTAssertEqual(h.openUIRequestStore.load()?.itemId, "shared-file")

    // 2. User confirms Move to Trash & revoke Share Links for ["sh-1"], but a NEW Share Link "sh-2"
    //    was created concurrently -> MUST reject again instead of silently revoking "sh-2"!
    try h.trashHoldStore.setConfirmationIntent(
      TrashHoldConfirmationIntent(
        intentId: UUID().uuidString.lowercased(),
        holdId: hold.holdId,
        itemId: "shared-file",
        action: .confirmTrashAndRevokeShares,
        expectedWriteEtag: "\"w-road-1\"",
        confirmedShareIds: ["sh-1"],
        requestedAt: "2026-12-24T12:01:00Z",
        requestedBy: .app
      ),
      account: h.account
    )
    activeShareIds.set(["sh-1", "sh-2"])

    let exp2 = expectation(description: "new unconfirmed share link re-rejects deletion")
    let err2 = SyncBox<Error?>(nil)
    _ = h.adapter.deleteItem(
      identifier: NSFileProviderItemIdentifier("shared-file"),
      baseVersion: baseVersion,
      options: [],
      request: NSFileProviderRequest()
    ) { err in
      err2.set(err)
      exp2.fulfill()
    }
    wait(for: [exp2], timeout: 5.0)
    XCTAssertEqual((err2.get() as NSError?)?.code, NSFileProviderError.deletionRejected.rawValue)
    XCTAssertEqual(trashCalledCount.get(), 0)

    // 3. User confirms BOTH ["sh-1", "sh-2"] -> `deleteItem` completes via POST /api/v1/drive/trash
    //    and consumes hold + confirmation cleanly!
    let refreshedHold = try XCTUnwrap(h.trashHoldStore.hold(forItemId: "shared-file", forAccount: h.account))
    XCTAssertEqual(refreshedHold.affectedShareCount, 2)
    try h.trashHoldStore.setConfirmationIntent(
      TrashHoldConfirmationIntent(
        intentId: UUID().uuidString.lowercased(),
        holdId: refreshedHold.holdId,
        itemId: "shared-file",
        action: .confirmTrashAndRevokeShares,
        expectedWriteEtag: "\"w-road-1\"",
        confirmedShareIds: ["sh-1", "sh-2"],
        requestedAt: "2026-12-24T12:02:00Z",
        requestedBy: .app
      ),
      account: h.account
    )

    let exp3 = expectation(description: "confirmed delete succeeds via POST /api/v1/drive/trash")
    let err3 = SyncBox<Error?>(nil)
    _ = h.adapter.deleteItem(
      identifier: NSFileProviderItemIdentifier("shared-file"),
      baseVersion: baseVersion,
      options: [],
      request: NSFileProviderRequest()
    ) { err in
      err3.set(err)
      exp3.fulfill()
    }
    wait(for: [exp3], timeout: 5.0)
    XCTAssertNil(err3.get())
    XCTAssertEqual(trashCalledCount.get(), 1)
    XCTAssertNil(h.trashHoldStore.hold(forItemId: "shared-file", forAccount: h.account))
  }

  // MARK: - AC 4 (Live Adapter): Sync Error Badge, Active Share Refresh & enumerateChanges Emission

  func testEnumerateChangesEmitsDecorationOnlyUpdatesForSyncErrorsAndActiveShareLinks() throws {
    let h = try makeHarness()
    let quotaBody = tempDir.appendingPathComponent("over-quota.bin")
    try Data("too big".utf8).write(to: quotaBody)

    let sharedActive = SyncBox(true)
    h.httpClient.onUpload = { _, _, _ in
      FileProviderHttpResponse(
        statusCode: 507,
        body: Self.jsonData(["code": "insufficient_storage", "detail": "Quota exceeded"])
      )
    }
    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          headers: ["X-Outpost-Latest-Seq": "50"],
          body: Self.jsonData(["items": [], "has_more": false])
        )
      }
      if req.url.path == "/api/v1/sync/changes" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["items": [], "latest_seq": 50, "has_more": false])
        )
      }
      if req.url.path == "/api/v1/shares" {
        let items: [[String: Any]] = sharedActive.get()
          ? [["id": "sh-live-1", "item_id": "item-err", "status": "active"]]
          : []
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["items": items, "has_more": false])
        )
      }
      if req.url.path == "/api/v1/drive/items/item-err" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "item-err",
            "name": "budget.xlsx",
            "kind": "file",
            "size_bytes": 128,
            "write_etag": "\"w-b1\"",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let enumerator = try h.adapter.enumerator(for: .workingSet, request: NSFileProviderRequest())
    let anchorExp = expectation(description: "initial anchor")
    let anchor0Box = SyncBox<NSFileProviderSyncAnchor?>(nil)
    enumerator.currentSyncAnchor? { anchor in
      anchor0Box.set(anchor)
      anchorExp.fulfill()
    }
    wait(for: [anchorExp], timeout: 5.0)
    let anchor0 = try XCTUnwrap(anchor0Box.get())

    // Trigger a non-conflict Sync Error (507 insufficientQuota) on item-err.
    let errExp = expectation(description: "quota error recorded")
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-err", filename: "budget.xlsx"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w-b1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: quotaBody,
      options: [],
      request: NSFileProviderRequest()
    ) { _, _, _, err in
      XCTAssertEqual((err as NSError?)?.code, NSFileProviderError.insufficientQuota.rawValue)
      errExp.fulfill()
    }
    wait(for: [errExp], timeout: 5.0)

    // With ZERO server delta events, enumerateChanges emits item-err with BOTH Sync Error Badge + Sharing label!
    let obs1 = RecordingChangeObserver()
    enumerator.enumerateChanges?(for: obs1, from: anchor0)
    XCTAssertTrue(obs1.wait())
    XCTAssertNil(obs1.error)
    let emitted = try XCTUnwrap(obs1.updatedItems.first as? OutpostDriveFileProviderItem)
    XCTAssertEqual(emitted.itemIdentifier.rawValue, "item-err")
    XCTAssertEqual(
      emitted.decorations,
      [
        NSFileProviderItemDecorationIdentifier(h.config.syncErrorDecorationIdentifier),
        NSFileProviderItemDecorationIdentifier(h.config.shareLinkDecorationIdentifier),
      ]
    )

    // Now revoke Share Link and clear error -> enumerateChanges emits cleared decorations!
    sharedActive.set(false)
    h.adapter.syncErrorTracker.clearError(forItemId: "item-err")
    h.adapter.activeShareTracker.invalidateCache()

    let obs2 = RecordingChangeObserver()
    enumerator.enumerateChanges?(for: obs2, from: try XCTUnwrap(obs1.nextAnchor))
    XCTAssertTrue(obs2.wait())
    XCTAssertNil(obs2.error)
    let cleared = try XCTUnwrap(obs2.updatedItems.first as? OutpostDriveFileProviderItem)
    XCTAssertEqual(cleared.itemIdentifier.rawValue, "item-err")
    XCTAssertNil(cleared.decorations)
    XCTAssertNotEqual(emitted.itemVersion.metadataVersion, cleared.itemVersion.metadataVersion)
  }

  // MARK: - Critic Regression Tests (Findings 1, 2, 3, 7, 9, 10)

  func testSyncAnchorStaysWellBelow500BytesWith150DecoratedAndMarkedItems() throws {
    let h = try makeHarness()
    let marksStore = AvailableOfflineMarksStore(layout: h.layout)

    // Populate 150 Available Offline marks AND 150 active Share Links + Sync Errors!
    for idx in 0..<150 {
      let itemId = "item-\(UUID().uuidString.lowercased())"
      try marksStore.setMark(
        AvailableOfflineMark(
          itemId: itemId,
          itemKind: .file,
          itemName: "file-\(idx).md",
          relativePath: "file-\(idx).md",
          markedAt: "2026-12-24T12:00:00Z"
        ),
        account: h.account
      )
      h.adapter.activeShareTracker.markItemShared(itemId)
      if idx % 2 == 0 {
        h.adapter.syncErrorTracker.recordError(forItemId: itemId)
      }
    }

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          headers: ["X-Outpost-Latest-Seq": "999999"],
          body: Self.jsonData(["items": [], "has_more": false])
        )
      }
      if req.url.path == "/api/v1/sync/changes" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["items": [], "latest_seq": 999999, "has_more": false])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let enumerator = try h.adapter.enumerator(for: .workingSet, request: NSFileProviderRequest())
    let anchorExp = expectation(description: "anchor size under 500 bytes")
    let anchorBox = SyncBox<NSFileProviderSyncAnchor?>(nil)
    enumerator.currentSyncAnchor? { anchor in
      anchorBox.set(anchor)
      anchorExp.fulfill()
    }
    wait(for: [anchorExp], timeout: 5.0)
    let anchor0 = try XCTUnwrap(anchorBox.get())
    XCTAssertLessThanOrEqual(
      anchor0.rawValue.count,
      500,
      "NSFileProviderSyncAnchor must NEVER exceed Apple's 500-byte limit (got \(anchor0.rawValue.count) bytes)"
    )

    let obs = RecordingChangeObserver()
    enumerator.enumerateChanges?(for: obs, from: anchor0)
    XCTAssertTrue(obs.wait())
    XCTAssertNil(obs.error)
    let anchor1 = try XCTUnwrap(obs.nextAnchor)
    XCTAssertLessThanOrEqual(anchor1.rawValue.count, 500)
  }

  func testNewerLocalEditAfterKeepServerChoiceIsNeverOverwrittenAndFetchContentsDoesNotConsumePendingIntent() throws {
    let h = try makeHarness()
    let versionABytes = Data("Version A that user resolved\n".utf8)
    let versionBBytes = Data("Version B saved AFTER user clicked Keep Server!\n".utf8)
    let serverBytes = Data("Server copy v2\n".utf8)
    let fileB = tempDir.appendingPathComponent("version-b.md")
    try versionBBytes.write(to: fileB)

    let uploadedBodies = SyncBox<[Data]>([])
    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/item-race" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "item-race",
            "name": "race.md",
            "kind": "file",
            "size_bytes": serverBytes.count,
            "write_etag": "\"w2\"",
            "content_sha256": Self.sha256Hex(serverBytes),
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    h.httpClient.onDownload = { _, destURL, _ in
      try serverBytes.write(to: destURL)
      return FileProviderDownloadResponse(statusCode: 200, headers: ["X-Outpost-Write-ETag": "\"w2\""], fileURL: destURL)
    }
    h.httpClient.onUpload = { _, fileURL, _ in
      let data = (try? Data(contentsOf: fileURL)) ?? Data()
      uploadedBodies.mutate { $0.append(data) }
      return FileProviderHttpResponse(statusCode: 412, body: Self.jsonData(["code": "version_conflict", "current_etag": "\"w2\""]))
    }

    // Write Keep-server intent bound to Version A's SHA-256.
    let intent = ConflictResolutionIntent(
      intentId: "intent-ver-a",
      conflictId: "cf-ver-a",
      itemId: "item-race",
      strategy: .keepServer,
      shouldFetchContent: true,
      targetServerWriteEtag: "\"w2\"",
      expectedLocalContentSha256: Self.sha256Hex(versionABytes),
      state: .pending,
      requestedAt: "2026-12-24T12:00:00Z",
      requestedBy: .app
    )
    try h.intentStore.upsertIntent(intent, account: h.account)

    // 1. Finding 9: `fetchContents` while intent is still `.pending` MUST NOT consume it!
    let fetchExp = expectation(description: "fetchContents leaves pending intent intact")
    _ = h.adapter.fetchContents(for: NSFileProviderItemIdentifier("item-race"), version: nil, request: NSFileProviderRequest()) { _, _, err in
      XCTAssertNil(err)
      fetchExp.fulfill()
    }
    wait(for: [fetchExp], timeout: 5.0)
    XCTAssertEqual(h.intentStore.intent(forItemId: "item-race", forAccount: h.account)?.state, .pending)

    // 2. Finding 3: `modifyItem` arrives with NEWER Version B -> MUST NOT replace Version B with server copy;
    //    must discard the stale intent and run normal upload / 412 conflict flow to protect Version B!
    let modExp = expectation(description: "version B is not clobbered by version A intent")
    let modShouldFetch = SyncBox(true)
    let modErr = SyncBox<Error?>(nil)
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-race", filename: "race.md"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: fileB,
      options: [],
      request: NSFileProviderRequest()
    ) { _, _, shouldFetch, err in
      modShouldFetch.set(shouldFetch)
      modErr.set(err)
      modExp.fulfill()
    }
    wait(for: [modExp], timeout: 5.0)
    XCTAssertFalse(modShouldFetch.get(), "Version B must NEVER be overwritten with shouldFetchContent=true")
    XCTAssertEqual((modErr.get() as NSError?)?.code, NSFileProviderError.cannotSynchronize.rawValue)
    XCTAssertEqual(uploadedBodies.get(), [versionBBytes])
    XCTAssertNil(h.intentStore.intent(forItemId: "item-race", forAccount: h.account))
    // Staged conflict envelope now holds Version B!
    XCTAssertEqual(
      h.conflictStore.listConflictEnvelopes(forItemId: "item-race").first?.localVersion.contentSha256,
      Self.sha256Hex(versionBBytes)
    )
  }

  func testStructuralKeepServerChoiceNeverSwallowsContentEditAndDeleteItemHonorsTrashChoice() throws {
    let h = try makeHarness()
    let editBytes = Data("Brand new content edit after rename choice\n".utf8)
    let editFile = tempDir.appendingPathComponent("after-rename-choice.md")
    try editBytes.write(to: editFile)
    let uploadCount = SyncBox(0)

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items/item-struct" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "id": "item-struct",
            "name": "server-name.md",
            "kind": "file",
            "size_bytes": 10,
            "write_etag": "\"w1\"",
          ])
        )
      }
      return FileProviderHttpResponse(statusCode: 404)
    }
    h.httpClient.onUpload = { _, _, _ in
      uploadCount.mutate { $0 += 1 }
      return FileProviderHttpResponse(
        statusCode: 200,
        body: Self.jsonData([
          "id": "item-struct",
          "name": "server-name.md",
          "kind": "file",
          "size_bytes": editBytes.count,
          "write_etag": "\"w2\"",
        ])
      )
    }

    // 1. Structural Keep-server (`shouldFetchContent = false`) followed by a `.contents` edit MUST upload the edit!
    try h.intentStore.upsertIntent(
      ConflictResolutionIntent(
        intentId: "intent-rename-ks",
        conflictId: "cf-rename-ks",
        itemId: "item-struct",
        strategy: .keepServer,
        shouldFetchContent: false,
        state: .pending,
        requestedAt: "2026-12-24T12:00:00Z",
        requestedBy: .app
      ),
      account: h.account
    )

    let modExp = expectation(description: "content edit uploads instead of being swallowed")
    _ = h.adapter.modifyItem(
      TestItemTemplate(identifier: "item-struct", filename: "server-name.md"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      changedFields: [.contents],
      contents: editFile,
      options: [],
      request: NSFileProviderRequest()
    ) { item, _, shouldFetch, err in
      XCTAssertNil(err)
      XCTAssertFalse(shouldFetch)
      XCTAssertEqual(item?.itemIdentifier.rawValue, "item-struct")
      modExp.fulfill()
    }
    wait(for: [modExp], timeout: 5.0)
    XCTAssertEqual(uploadCount.get(), 1, "Content edit must be uploaded, never swallowed by structural Keep-server intent")

    // 2. Trash-conflict Keep-server intent is honored & completed by `deleteItem` (rejects deletion cleanly).
    try h.intentStore.upsertIntent(
      ConflictResolutionIntent(
        intentId: "intent-trash-ks",
        conflictId: "cf-trash-ks",
        itemId: "item-struct",
        strategy: .keepServer,
        shouldFetchContent: false,
        state: .pending,
        requestedAt: "2026-12-24T12:05:00Z",
        requestedBy: .app
      ),
      account: h.account
    )
    let delExp = expectation(description: "deleteItem honors trash Keep-server intent")
    let delErr = SyncBox<Error?>(nil)
    _ = h.adapter.deleteItem(
      identifier: NSFileProviderItemIdentifier("item-struct"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("etag:\"w1\"".utf8), metadataVersion: Data("m1".utf8)),
      options: [],
      request: NSFileProviderRequest()
    ) { err in
      delErr.set(err)
      delExp.fulfill()
    }
    wait(for: [delExp], timeout: 5.0)
    XCTAssertEqual((delErr.get() as NSError?)?.code, NSFileProviderError.deletionRejected.rawValue)
    XCTAssertEqual(h.intentStore.intent(forItemId: "item-struct", forAccount: h.account)?.state, .completed)
  }

  func testEnumerateChangesSurvivesSingleFailedDecorationLookupAndDoesNotDeleteConflictedMissingItem() throws {
    let h = try makeHarness()
    let failFlakyLookup = SyncBox(true)

    h.httpClient.onSend = { req in
      if req.url.path == "/api/v1/drive/items" {
        return FileProviderHttpResponse(
          statusCode: 200,
          headers: ["X-Outpost-Latest-Seq": "10"],
          body: Self.jsonData(["items": [], "has_more": false])
        )
      }
      if req.url.path == "/api/v1/sync/changes" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData([
            "items": [
              ["seq": 11, "pillar": "drive", "resource_type": "item", "resource_id": "item-healthy", "op": "upsert"],
            ],
            "latest_seq": 11,
            "has_more": false,
          ])
        )
      }
      if req.url.path == "/api/v1/drive/items/item-healthy" {
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["id": "item-healthy", "name": "ok.md", "kind": "file", "size_bytes": 4, "write_etag": "\"w11\""])
        )
      }
      if req.url.path == "/api/v1/drive/items/item-flaky" {
        if failFlakyLookup.get() {
          return FileProviderHttpResponse(statusCode: 500, body: Data("boom".utf8))
        }
        return FileProviderHttpResponse(
          statusCode: 200,
          body: Self.jsonData(["id": "item-flaky", "name": "flaky.md", "kind": "file", "size_bytes": 4, "write_etag": "\"w1\""])
        )
      }
      if req.url.path == "/api/v1/drive/items/item-remote-deleted" {
        return FileProviderHttpResponse(statusCode: 404)
      }
      return FileProviderHttpResponse(statusCode: 404)
    }

    let enumerator = try h.adapter.enumerator(for: .workingSet, request: NSFileProviderRequest())
    let anchorExp = expectation(description: "initial anchor")
    let anchor0Box = SyncBox<NSFileProviderSyncAnchor?>(nil)
    enumerator.currentSyncAnchor? { anchor in
      anchor0Box.set(anchor)
      anchorExp.fulfill()
    }
    wait(for: [anchorExp], timeout: 5.0)
    let anchor0 = try XCTUnwrap(anchor0Box.get())

    // Trigger decoration changes on BOTH `item-flaky` (500 on fetch) and `item-remote-deleted` (404 + active conflict).
    h.adapter.syncErrorTracker.recordError(forItemId: "item-flaky")
    _ = try h.conflictStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cf-remdel",
        instanceUrl: h.account.instanceUrl,
        userId: h.account.userId,
        conflictKind: .editVsRemoteDelete,
        mutationKind: .fileEdit,
        itemId: "item-remote-deleted",
        itemKind: .file,
        itemName: "deleted-remotely.md",
        idempotencyKey: "idem-remdel",
        createdAt: "2026-12-24T12:00:00Z",
        localModifiedAt: "2026-12-24T12:00:00Z"
      )
    )

    // Pass 1: server item `item-healthy` STILL delivers despite `item-flaky` returning 500,
    // and `item-remote-deleted` is NOT reported deleted while its conflict is active!
    let obs1 = RecordingChangeObserver()
    enumerator.enumerateChanges?(for: obs1, from: anchor0)
    XCTAssertTrue(obs1.wait())
    XCTAssertNil(obs1.error)
    XCTAssertEqual(obs1.updatedItems.map(\.itemIdentifier.rawValue), ["item-healthy"])
    XCTAssertTrue(obs1.deletedIdentifiers.isEmpty, "Must never delete an item with an active edit_vs_remote_delete conflict")

    // Pass 2: `item-flaky` recovers -> retries and delivers its Sync Error badge!
    failFlakyLookup.set(false)
    let obs2 = RecordingChangeObserver()
    enumerator.enumerateChanges?(for: obs2, from: try XCTUnwrap(obs1.nextAnchor))
    XCTAssertTrue(obs2.wait())
    XCTAssertNil(obs2.error)
    XCTAssertTrue(obs2.updatedItems.contains { $0.itemIdentifier.rawValue == "item-flaky" })
  }
}
