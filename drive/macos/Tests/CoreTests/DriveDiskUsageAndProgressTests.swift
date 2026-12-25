import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest

final class MockFileProviderMaterializedAndEvictionClient: FileProviderMaterializedAndEvictionClient, @unchecked Sendable {
  private let lock = NSLock()
  var materializedItems: [MaterializedItemSummary] = []
  var enumerateMaterializedError: Error?
  private(set) var enumerateMaterializedCallCount = 0
  var pendingResult = PendingItemsEnumerationResult()
  var uploadProgress: Progress?
  var downloadProgress: Progress?
  var evictErrorsByItemId: [String: Error] = [:]
  private(set) var evictedItemIds: [String] = []
  var onEvict: (@Sendable (String) -> Void)?

  func setMaterializedItems(_ items: [MaterializedItemSummary]) {
    lock.withLock { materializedItems = items }
  }

  func setPendingResult(_ result: PendingItemsEnumerationResult) {
    lock.withLock { pendingResult = result }
  }

  func snapshotEvictedItemIds() -> [String] {
    lock.withLock { evictedItemIds }
  }

  func enumerateMaterializedItems(domain: NSFileProviderDomain) async throws -> [MaterializedItemSummary] {
    XCTAssertFalse(domain.supportsSyncingTrash)
    return try lock.withLock {
      enumerateMaterializedCallCount += 1
      if let err = enumerateMaterializedError { throw err }
      return materializedItems
    }
  }

  func snapshotEnumerateMaterializedCallCount() -> Int {
    lock.withLock { enumerateMaterializedCallCount }
  }

  func enumeratePendingItems(domain: NSFileProviderDomain) async throws -> PendingItemsEnumerationResult {
    XCTAssertFalse(domain.supportsSyncingTrash)
    return lock.withLock { pendingResult }
  }

  func globalProgress(
    for kind: Progress.FileOperationKind,
    domain: NSFileProviderDomain
  ) throws -> Progress? {
    XCTAssertFalse(domain.supportsSyncingTrash)
    return lock.withLock {
      switch kind {
      case .uploading:
        return uploadProgress
      case .downloading:
        return downloadProgress
      default:
        return nil
      }
    }
  }

  func evictItem(identifier: NSFileProviderItemIdentifier, domain: NSFileProviderDomain) async throws {
    XCTAssertFalse(domain.supportsSyncingTrash)
    let id = identifier.rawValue
    let (err, hook) = lock.withLock { () -> (Error?, (@Sendable (String) -> Void)?) in
      evictedItemIds.append(id)
      return (evictErrorsByItemId[id], onEvict)
    }
    hook?(id)
    if let err {
      throw err
    }
    lock.withLock {
      materializedItems.removeAll { $0.itemIdentifier == id }
    }
  }
}

final class DriveDiskUsageAndProgressTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-usage-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testSnapshotAggregatesMaterializedUsageInheritedOfflineMarksPendingHintsAndGlobalProgress() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let account = OutpostDriveAccountKey(instanceUrl: "https://cloud.example.test", userId: "usr_1")
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let usageClient = MockFileProviderMaterializedAndEvictionClient()

    // Cached hierarchy: folder-notes -> subfolder-journal -> file-child
    stateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "folder-notes",
        name: "Notes",
        parentId: nil,
        isFolder: true,
        path: "Notes",
        updatedAt: "2026-12-24T12:00:00Z"
      )
    )
    stateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "subfolder-journal",
        name: "Journal",
        parentId: "folder-notes",
        isFolder: true,
        path: "Notes/Journal",
        updatedAt: "2026-12-24T12:00:00Z"
      )
    )

    // Mark parent folder-notes AND direct file-pinned as Available Offline.
    try marksStore.setMark(
      AvailableOfflineMark(
        itemId: "folder-notes",
        itemKind: .folder,
        itemName: "Notes",
        relativePath: "Notes",
        markedAt: "2026-12-24T12:00:00Z",
        markedBy: .app
      ),
      account: account
    )
    try marksStore.setMark(
      AvailableOfflineMark(
        itemId: "file-pinned",
        itemKind: .file,
        itemName: "handbook.pdf",
        relativePath: "handbook.pdf",
        markedAt: "2026-12-24T12:00:00Z",
        markedBy: .cli
      ),
      account: account
    )

    usageClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "folder-notes", filename: "Notes", isFolder: true, documentSizeBytes: 999),
      MaterializedItemSummary(
        itemIdentifier: "file-inherited",
        parentItemIdentifier: "subfolder-journal",
        filename: "2026.md",
        isFolder: false,
        documentSizeBytes: 1_500
      ),
      MaterializedItemSummary(
        itemIdentifier: "file-pinned",
        filename: "handbook.pdf",
        isFolder: false,
        documentSizeBytes: 4_000
      ),
      MaterializedItemSummary(
        itemIdentifier: "file-autocached",
        filename: "movie-clip.mp4",
        isFolder: false,
        documentSizeBytes: 10_000,
        allocatedBytes: 12_288
      ),
    ])
    usageClient.setPendingResult(
      PendingItemsEnumerationResult(
        items: [
          PendingItemSummary(itemIdentifier: "file-inherited", filename: "2026.md", documentSizeBytes: 1_500),
          PendingItemSummary(itemIdentifier: "file-new", filename: "draft.txt", documentSizeBytes: 300),
        ],
        maximumSizeReached: true
      )
    )

    let uploadProg = Progress(totalUnitCount: 2_000)
    uploadProg.completedUnitCount = 500
    uploadProg.fileTotalCount = 2
    uploadProg.fileCompletedCount = 0
    let downloadProg = Progress(totalUnitCount: 8_000)
    downloadProg.completedUnitCount = 2_000
    downloadProg.fileTotalCount = 3
    downloadProg.fileCompletedCount = 1
    usageClient.uploadProgress = uploadProg
    usageClient.downloadProgress = downloadProg

    let fixedDate = Date(timeIntervalSince1970: 1_798_113_600)
    let service = DriveDiskUsageAndProgressService(
      domainController: domainController,
      client: usageClient,
      availableOfflineMarksStore: marksStore,
      fileProviderStateStore: stateStore,
      clock: { fixedDate }
    )

    let snap = try await service.snapshot(forAccount: account)
    XCTAssertEqual(snap.materializedItemCount, 3)
    XCTAssertEqual(snap.materializedBytes, 1_500 + 4_000 + 12_288)
    XCTAssertEqual(snap.availableOfflineItemCount, 2)
    XCTAssertEqual(snap.availableOfflineBytes, 5_500)
    XCTAssertEqual(snap.availableOfflineMarkCount, 2)
    XCTAssertEqual(snap.autoCachedItemCount, 1)
    XCTAssertEqual(snap.autoCachedBytes, 12_288)
    XCTAssertEqual(snap.pendingItemsHintCount, 2)
    XCTAssertTrue(snap.pendingItemsMaximumSizeReached)
    XCTAssertEqual(snap.transfers.activeUploads, 2)
    XCTAssertEqual(snap.transfers.activeDownloads, 2)
    XCTAssertEqual(snap.transfers.completedBytes, 2_500)
    XCTAssertEqual(snap.transfers.totalBytes, 10_000)
    XCTAssertFalse(snap.availableOfflineMarksCorrupted)
  }

  func testWatchChangesReactsToMaterializedPendingNotificationsAndProgressKVO() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let usageClient = MockFileProviderMaterializedAndEvictionClient()
    let center = NotificationCenter()

    let uploadProg = Progress(totalUnitCount: 1_000)
    uploadProg.completedUnitCount = 0
    uploadProg.fileTotalCount = 1
    uploadProg.fileCompletedCount = 0
    usageClient.uploadProgress = uploadProg
    usageClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "a", filename: "a.txt", documentSizeBytes: 100),
    ])

    let service = DriveDiskUsageAndProgressService(
      domainController: domainController,
      client: usageClient,
      availableOfflineMarksStore: marksStore,
      fileProviderStateStore: stateStore,
      notificationCenter: center
    )

    let stream = service.watchChanges()
    var iterator = stream.makeAsyncIterator()

    let initialRaw = await iterator.next()
    let initial = try XCTUnwrap(initialRaw)
    XCTAssertEqual(initial.materializedBytes, 100)
    XCTAssertEqual(initial.transfers.completedBytes, 0)
    let enumCountAfterInitial = usageClient.snapshotEnumerateMaterializedCallCount()

    // M9: Trigger KVO progress update — must update transfers WITHOUT re-enumerating materialized items!
    uploadProg.completedUnitCount = 600
    let afterProgressRaw = await iterator.next()
    let afterProgress = try XCTUnwrap(afterProgressRaw)
    XCTAssertEqual(afterProgress.transfers.completedBytes, 600)
    XCTAssertEqual(usageClient.snapshotEnumerateMaterializedCallCount(), enumCountAfterInitial)

    // Trigger NSFileProviderMaterializedSetDidChange notification.
    usageClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "a", filename: "a.txt", documentSizeBytes: 100),
      MaterializedItemSummary(itemIdentifier: "b", filename: "b.txt", documentSizeBytes: 400),
    ])
    center.post(name: .fileProviderMaterializedSetDidChange, object: nil)
    let afterMaterializedRaw = await iterator.next()
    let afterMaterialized = try XCTUnwrap(afterMaterializedRaw)
    XCTAssertEqual(afterMaterialized.materializedBytes, 500)

    // Trigger NSFileProviderPendingSetDidChange notification.
    usageClient.setPendingResult(
      PendingItemsEnumerationResult(items: [PendingItemSummary(itemIdentifier: "b", filename: "b.txt")])
    )
    center.post(name: .fileProviderPendingSetDidChange, object: nil)
    let afterPendingRaw = await iterator.next()
    let afterPending = try XCTUnwrap(afterPendingRaw)
    XCTAssertEqual(afterPending.pendingItemsHintCount, 1)
  }

  func testControlPlaneStatusIntegratesLiveDiskUsageTransfersAndUpdateNotice() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let authDir = layout.authStoreDirectoryURL
    let authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: InMemoryCredentialStorage(),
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
        instanceUrl: "https://cloud.example.test",
        clientId: OutpostClientProfile.drive.clientId,
        familyId: "fam_1",
        refreshToken: "ref_1",
        accessToken: "acc_1",
        accessExpiresAt: "2099-01-01T00:00:00Z"
      ),
      userId: "usr_1"
    )
    let account = OutpostDriveAccountKey(instanceUrl: "https://cloud.example.test", userId: "usr_1")
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    try marksStore.setMark(
      AvailableOfflineMark(itemId: "itm_off", itemKind: .file, itemName: "guide.md", relativePath: "guide.md", markedAt: "2026-12-24T12:00:00Z"),
      account: account
    )
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let usageClient = MockFileProviderMaterializedAndEvictionClient()
    usageClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "itm_off", filename: "guide.md", documentSizeBytes: 2_048),
      MaterializedItemSummary(itemIdentifier: "itm_cache", filename: "temp.png", documentSizeBytes: 4_096),
    ])
    let dl = Progress(totalUnitCount: 5_000)
    dl.completedUnitCount = 1_000
    dl.fileTotalCount = 1
    dl.fileCompletedCount = 0
    usageClient.downloadProgress = dl

    let usageService = DriveDiskUsageAndProgressService(
      domainController: domainController,
      client: usageClient,
      availableOfflineMarksStore: marksStore,
      fileProviderStateStore: stateStore
    )
    let expectedNotice = DriveUpdateNotice(
      latestVersion: "0.2.0",
      releaseUrl: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
      checkedAt: "2026-12-24T12:00:00Z"
    )

    final class NoticeBox: @unchecked Sendable {
      let lock = NSLock()
      var notice: DriveUpdateNotice?
      init(_ n: DriveUpdateNotice?) { self.notice = n }
    }
    let noticeBox = NoticeBox(expectedNotice)

    let controlPlane = DriveControlPlane(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      availableOfflineMarksStore: marksStore,
      fileProviderStateStore: stateStore,
      cacheStatusProvider: { acc in try? await usageService.snapshot(forAccount: acc) },
      updateNoticeProvider: { noticeBox.lock.withLock { noticeBox.notice } }
    )

    let snap = await controlPlane.status()
    XCTAssertEqual(snap.connectionState, .syncing)
    XCTAssertEqual(snap.materializedBytes, 6_144)
    XCTAssertEqual(snap.availableOfflineBytes, 2_048)
    XCTAssertEqual(snap.transfers.activeDownloads, 1)
    XCTAssertEqual(snap.transfers.completedBytes, 1_000)
    XCTAssertEqual(snap.transfers.totalBytes, 5_000)
    XCTAssertEqual(snap.updateNotice, expectedNotice)

    // M8: Clearing updateNotice via provider MUST clear stale notice in status()!
    noticeBox.lock.withLock { noticeBox.notice = nil }
    let clearedNoticeSnap = await controlPlane.status()
    XCTAssertNil(clearedNoticeSnap.updateNotice)
  }
}
