import Darwin
import FileProvider
import Foundation
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest

final class DriveOfflineAndEvictionTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-eviction-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testPerItemFreeUpSpaceClearsMarkSignalsWorkingSetBeforeEvictAndMapsErrors() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let account = OutpostDriveAccountKey(instanceUrl: "https://cloud.example.test", userId: "usr_1")
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let evictionClient = MockFileProviderMaterializedAndEvictionClient()
    let xpcClient = MockDriveExtensionXPCClient()

    let service = DriveOfflineAndEvictionService(
      domainController: domainController,
      client: evictionClient,
      availableOfflineMarksStore: marksStore,
      fileProviderStateStore: stateStore,
      xpcClient: xpcClient
    )

    // 1. Mark item Available Offline -> persisted, XPC notified, .workingSet signaled.
    _ = try await service.markAvailableOffline(
      itemId: "itm_report",
      itemKind: .file,
      itemName: "report.pdf",
      relativePath: "Docs/report.pdf",
      by: .app,
      account: account
    )
    XCTAssertTrue(marksStore.isMarked(itemId: "itm_report", forAccount: account))

    evictionClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "itm_report", filename: "report.pdf", documentSizeBytes: 8_192),
    ])

    // Verify ordering: when evictItem runs, the mark is ALREADY cleared and .workingSet was ALREADY signaled.
    final class OrderBox: @unchecked Sendable {
      let lock = NSLock()
      var markClearedBeforeEvict = false
      var workingSetSignaledBeforeEvict = false
    }
    let orderBox = OrderBox()
    let signalCountBeforeEvict = domainClient.snapshotOperations().count
    evictionClient.onEvict = { itemId in
      guard itemId == "itm_report" else { return }
      let isStillMarked = marksStore.isMarked(itemId: "itm_report", forAccount: account)
      let opsAfter = domainClient.snapshotOperations().dropFirst(signalCountBeforeEvict)
      let didSignal = opsAfter.contains {
        if case .signalEnumerator(_, let container) = $0 {
          return container == NSFileProviderItemIdentifier.workingSet.rawValue
        }
        return false
      }
      orderBox.lock.withLock {
        orderBox.markClearedBeforeEvict = !isStillMarked
        orderBox.workingSetSignaledBeforeEvict = didSignal
      }
    }

    let result = try await service.freeUpSpace(itemId: "itm_report", account: account)
    XCTAssertTrue(result.clearedAvailableOfflineMark)
    XCTAssertTrue(result.signaledWorkingSet)
    XCTAssertEqual(result.evictedItemIds, ["itm_report"])
    XCTAssertEqual(result.freedBytes, 8_192)
    XCTAssertTrue(orderBox.lock.withLock { orderBox.markClearedBeforeEvict })
    XCTAssertTrue(orderBox.lock.withLock { orderBox.workingSetSignaledBeforeEvict })
    XCTAssertFalse(marksStore.isMarked(itemId: "itm_report", forAccount: account))

    // 2. Map NSFileProviderError.unsyncedEdits (-2007) cleanly.
    evictionClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "itm_dirty", filename: "draft.md", documentSizeBytes: 120),
    ])
    evictionClient.evictErrorsByItemId["itm_dirty"] = NSError(
      domain: NSFileProviderErrorDomain,
      code: NSFileProviderError.unsyncedEdits.rawValue,
      userInfo: [NSLocalizedDescriptionKey: "unsynced"]
    )
    do {
      _ = try await service.freeUpSpace(itemId: "itm_dirty", account: account)
      XCTFail("Expected .unsyncedEdits")
    } catch let err as DriveEvictionError {
      XCTAssertEqual(err, .unsyncedEdits(itemId: "itm_dirty", itemName: "draft.md"))
      XCTAssertTrue(err.localizedDescription.contains("Pending Changes"))
    }

    // 3. Map EBUSY (direct and nested inside nonEvictableChildren) cleanly.
    evictionClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "itm_open", filename: "video.mov", documentSizeBytes: 500),
    ])
    let busyPOSIX = NSError(domain: NSPOSIXErrorDomain, code: Int(EBUSY), userInfo: nil)
    let wrappedBusy = NSError(
      domain: NSFileProviderErrorDomain,
      code: NSFileProviderError.nonEvictableChildren.rawValue,
      userInfo: [NSMultipleUnderlyingErrorsKey: [busyPOSIX]]
    )
    evictionClient.evictErrorsByItemId["itm_open"] = wrappedBusy
    do {
      _ = try await service.freeUpSpace(itemId: "itm_open", account: account)
      XCTFail("Expected .fileInUse")
    } catch let err as DriveEvictionError {
      XCTAssertEqual(err, .fileInUse(itemId: "itm_open", itemName: "video.mov"))
      XCTAssertTrue(err.localizedDescription.contains("currently open"))
    }
  }

  func testGlobalFreeUpSpaceSkipsDirectAndInheritedAvailableOfflineItemsAndFailsClosedOnCorruptMarks() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let account = OutpostDriveAccountKey(instanceUrl: "https://cloud.example.test", userId: "usr_1")
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let evictionClient = MockFileProviderMaterializedAndEvictionClient()

    stateStore.saveCachedItem(
      CachedDriveItemRecord(id: "dir_offline", name: "Notes", parentId: nil, isFolder: true, path: "Notes", updatedAt: "2026-12-24T12:00:00Z")
    )
    stateStore.saveCachedItem(
      CachedDriveItemRecord(id: "dir_sub", name: "Daily", parentId: "dir_offline", isFolder: true, path: "Notes/Daily", updatedAt: "2026-12-24T12:00:00Z")
    )

    try marksStore.setMark(
      AvailableOfflineMark(itemId: "dir_offline", itemKind: .folder, itemName: "Notes", relativePath: "Notes", markedAt: "2026-12-24T12:00:00Z"),
      account: account
    )
    try marksStore.setMark(
      AvailableOfflineMark(itemId: "file_direct_offline", itemKind: .file, itemName: "manual.pdf", relativePath: "manual.pdf", markedAt: "2026-12-24T12:00:00Z"),
      account: account
    )

    evictionClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "dir_offline", filename: "Notes", isFolder: true),
      MaterializedItemSummary(itemIdentifier: "file_inherited", parentItemIdentifier: "dir_sub", filename: "today.md", documentSizeBytes: 2_000),
      MaterializedItemSummary(itemIdentifier: "file_direct_offline", filename: "manual.pdf", documentSizeBytes: 5_000),
      MaterializedItemSummary(itemIdentifier: "file_disposable_1", filename: "cache1.bin", documentSizeBytes: 10_000),
      MaterializedItemSummary(itemIdentifier: "file_disposable_busy", filename: "open.bin", documentSizeBytes: 3_000),
    ])
    evictionClient.evictErrorsByItemId["file_disposable_busy"] = NSError(
      domain: NSPOSIXErrorDomain,
      code: Int(EBUSY),
      userInfo: nil
    )

    let service = DriveOfflineAndEvictionService(
      domainController: domainController,
      client: evictionClient,
      availableOfflineMarksStore: marksStore,
      fileProviderStateStore: stateStore
    )

    // Per-item Free Up Space on a child inside an Available Offline folder is blocked clearly.
    do {
      _ = try await service.freeUpSpace(itemId: "file_inherited", account: account)
      XCTFail("Expected .coveredByAvailableOfflineFolder")
    } catch let err as DriveEvictionError {
      XCTAssertEqual(
        err,
        .coveredByAvailableOfflineFolder(
          itemId: "file_inherited",
          ancestorFolderId: "dir_offline",
          ancestorFolderPath: "Notes"
        )
      )
    }

    // Global Free Up Space evicts disposable items only, skips direct & inherited offline items,
    // and reports per-item busy failure without aborting other evictions.
    let global = try await service.freeUpSpaceAll(forAccount: account)
    XCTAssertEqual(global.evictedItemIds, ["file_disposable_1"])
    XCTAssertEqual(global.freedBytes, 10_000)
    XCTAssertEqual(global.skippedAvailableOfflineItemIds, ["file_direct_offline", "file_inherited"])
    XCTAssertEqual(global.failures.count, 1)
    XCTAssertEqual(global.failures.first?.itemId, "file_disposable_busy")
    XCTAssertEqual(global.failures.first?.code, "file_in_use")
    XCTAssertFalse(evictionClient.snapshotEvictedItemIds().contains("file_inherited"))
    XCTAssertFalse(evictionClient.snapshotEvictedItemIds().contains("file_direct_offline"))

    // Fail closed if available-offline-marks.json is corrupted: ZERO evictions occur!
    try Data("{corrupt".utf8).write(to: layout.availableOfflineMarksURL)
    let evictCountBeforeCorrupt = evictionClient.snapshotEvictedItemIds().count
    do {
      _ = try await service.freeUpSpaceAll(forAccount: account)
      XCTFail("Expected .corruptedOfflineMarks")
    } catch let err as DriveEvictionError {
      if case .corruptedOfflineMarks = err {
        // expected
      } else {
        XCTFail("Unexpected error: \(err)")
      }
    }
    XCTAssertEqual(evictionClient.snapshotEvictedItemIds().count, evictCountBeforeCorrupt)
  }

  func testAccountMismatchMarksFailClosedAndFolderEnumerationFailureBlocksEviction() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let account = OutpostDriveAccountKey(instanceUrl: "https://cloud.example.test", userId: "usr_1")
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let evictionClient = MockFileProviderMaterializedAndEvictionClient()

    // H5: Mark saved with account: nil MUST fail closed when freeUpSpaceAll(forAccount: account) runs!
    try marksStore.setMark(
      AvailableOfflineMark(itemId: "itm_protected", itemKind: .file, itemName: "keep.pdf", relativePath: "keep.pdf", markedAt: "2026-12-24T12:00:00Z"),
      account: nil
    )
    evictionClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "itm_protected", filename: "keep.pdf", documentSizeBytes: 4_096),
    ])

    let service = DriveOfflineAndEvictionService(
      domainController: domainController,
      client: evictionClient,
      availableOfflineMarksStore: marksStore,
      fileProviderStateStore: stateStore
    )

    do {
      _ = try await service.freeUpSpaceAll(forAccount: account)
      XCTFail("Expected .accountMismatchOfflineMarks")
    } catch let err as DriveEvictionError {
      if case .accountMismatchOfflineMarks = err {
        // expected
      } else {
        XCTFail("Unexpected error: \(err)")
      }
    }
    XCTAssertTrue(evictionClient.snapshotEvictedItemIds().isEmpty)

    // M6: Folder eviction must propagate enumeration failures instead of evicting marked descendants!
    try marksStore.clear()
    try marksStore.setMark(
      AvailableOfflineMark(itemId: "dir_parent", itemKind: .folder, itemName: "Work", relativePath: "Work", markedAt: "2026-12-24T12:00:00Z"),
      account: account
    )
    evictionClient.enumerateMaterializedError = NSError(domain: "TestError", code: 42)
    do {
      _ = try await service.freeUpSpace(itemId: "dir_parent", account: account)
      XCTFail("Expected folder enumeration error to propagate")
    } catch let err as DriveEvictionError {
      if case .evictionFailed(let id, _, _) = err {
        XCTAssertEqual(id, "dir_parent")
      } else {
        XCTFail("Unexpected error: \(err)")
      }
    }
    XCTAssertTrue(evictionClient.snapshotEvictedItemIds().isEmpty)
  }

  func testPerItemFreeUpSpaceWaitsForStabilizationAfterClearingOfflineMarkBeforeEvicting() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let account = OutpostDriveAccountKey(instanceUrl: "https://outpost.example.com", userId: "usr_1")
    let marksStore = AvailableOfflineMarksStore(layout: layout)
    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    let evictionClient = MockFileProviderMaterializedAndEvictionClient()

    try marksStore.setMark(
      AvailableOfflineMark(itemId: "itm_marked", itemKind: .file, itemName: "guide.md", relativePath: "guide.md", markedAt: "2026-12-24T12:00:00Z"),
      account: account
    )
    evictionClient.setMaterializedItems([
      MaterializedItemSummary(itemIdentifier: "itm_marked", filename: "guide.md", documentSizeBytes: 1_024, allocatedBytes: 4_096),
    ])

    let service = DriveOfflineAndEvictionService(
      domainController: domainController,
      client: evictionClient,
      availableOfflineMarksStore: marksStore,
      fileProviderStateStore: stateStore
    )

    let res = try await service.freeUpSpace(itemId: "itm_marked", account: account)
    XCTAssertTrue(res.clearedAvailableOfflineMark)
    XCTAssertEqual(evictionClient.snapshotEvictedItemIds(), ["itm_marked"])

    let ops = domainClient.snapshotOperations()
    let signalIdx = ops.firstIndex {
      if case .signalEnumerator(_, let id) = $0 { return id == NSFileProviderItemIdentifier.workingSet.rawValue }
      return false
    }
    let stabilizeIdx = ops.firstIndex {
      if case .waitForStabilization = $0 { return true }
      return false
    }
    XCTAssertNotNil(signalIdx)
    XCTAssertNotNil(stabilizeIdx)
    if let s = signalIdx, let w = stabilizeIdx {
      XCTAssertLessThan(s, w, "waitForStabilization must run after signaling .workingSet")
    }
  }
}
