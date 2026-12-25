import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest
@testable import OutpostDriveCLICore

final class CLICommandsCoreTests: XCTestCase {
  func testStatusAndCacheStatusReportExactMountpointBytesAndUpdateStatus() async throws {
    let harness = try await CLITestHarness.make()
    defer { harness.cleanup() }

    // Seed cached Drive items and materialized items (1 Available Offline, 1 auto-cached).
    harness.services.fileProviderStateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "itm_offline",
        name: "handbook.pdf",
        parentId: nil,
        isFolder: false,
        path: "handbook.pdf",
        updatedAt: "2026-01-01T00:00:00Z"
      )
    )
    try harness.services.availableOfflineMarksStore.setMark(
      AvailableOfflineMark(
        itemId: "itm_offline",
        itemKind: .file,
        itemName: "handbook.pdf",
        relativePath: "handbook.pdf",
        markedAt: "2026-01-01T00:00:00Z",
        markedBy: .cli
      ),
      account: OutpostDriveAccountKey(instanceUrl: "https://cloud.example.test", userId: "usr_alice")
    )

    harness.materializedClient.materializedItems = [
      MaterializedItemSummary(itemIdentifier: "itm_offline", filename: "handbook.pdf", documentSizeBytes: 2048, allocatedBytes: 4096),
      MaterializedItemSummary(itemIdentifier: "itm_cached", filename: "scratch.bin", documentSizeBytes: 1024, allocatedBytes: 4096),
    ]
    harness.materializedClient.pendingResult = PendingItemsEnumerationResult(
      items: [PendingItemSummary(itemIdentifier: "itm_pending", filename: "draft.md", documentSizeBytes: 100)]
    )

    // Seed an authoritative update notice in status-snapshot.json (written after server capabilities check).
    try harness.services.controlPlane.statusSnapshotStore.write(
      DriveStatusSnapshot(
        capturedAt: "2026-01-01T00:00:00Z",
        account: OutpostDriveAccountKey(instanceUrl: "https://cloud.example.test", userId: "usr_alice"),
        connectionState: .synced,
        mountpoint: harness.mountpointURL.path,
        updateNotice: DriveUpdateNotice(
          latestVersion: "0.3.0",
          releaseUrl: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.3.0",
          checkedAt: "2026-01-01T00:00:00Z"
        )
      )
    )

    let code = await OutpostDriveCLIRunner.runAsync(arguments: ["status", "--json"], services: harness.services)
    XCTAssertEqual(code, 0)
    let status = try harness.decodeStdoutJSON(CLIStatusJSON.self)
    XCTAssertEqual(status.mountpoint, harness.mountpointURL.path)
    XCTAssertEqual(status.connectionState, .syncing)
    XCTAssertEqual(status.pendingChangesCount, 1)
    XCTAssertEqual(status.materializedBytes, 8192)
    XCTAssertEqual(status.availableOfflineBytes, 4096)
    XCTAssertEqual(status.availableOfflineCount, 1)
    XCTAssertEqual(status.updateNotice?.latestVersion, "0.3.0")

    // Human-readable `status` includes mountpoint and Pending Changes.
    harness.io.reset()
    let humanCode = await OutpostDriveCLIRunner.runAsync(arguments: ["status"], services: harness.services)
    XCTAssertEqual(humanCode, 0)
    XCTAssertTrue(harness.io.stdout.contains(harness.mountpointURL.path))
    XCTAssertTrue(harness.io.stdout.contains("Pending Changes:"))
    XCTAssertTrue(harness.io.stdout.contains("0.3.0"))

    // `cache status --json`
    harness.io.reset()
    let cacheCode = await OutpostDriveCLIRunner.runAsync(arguments: ["cache", "status", "--json"], services: harness.services)
    XCTAssertEqual(cacheCode, 0)
    let cache = try harness.decodeStdoutJSON(CLICacheStatusJSON.self)
    XCTAssertEqual(cache.materializedBytes, 8192)
    XCTAssertEqual(cache.availableOfflineBytes, 4096)
    XCTAssertEqual(cache.autoCachedBytes, 4096)
    XCTAssertEqual(cache.availableOfflineMarkCount, 1)
    XCTAssertEqual(cache.pendingItemsHintCount, 1)
  }

  func testStatusWatchStreamsUpdatesEvenWhenCompanionAppIsClosed() async throws {
    let harness = try await CLITestHarness.make()
    defer { harness.cleanup() }

    let firstFrameSeen = expectation(description: "initial status frame emitted")
    let pausedFrameSeen = expectation(description: "paused status frame emitted")

    let frameCollector = FrameCollector { line in
      if line.contains("\"event\":\"initial\"") {
        firstFrameSeen.fulfill()
      } else if line.contains("\"is_paused\":true") {
        pausedFrameSeen.fulfill()
      }
    }
    harness.io.onStdoutLine = { text in
      frameCollector.append(text)
    }

    let watchTask = Task {
      await OutpostDriveCLIRunner.runAsync(arguments: ["status", "--watch", "--json"], services: harness.services)
    }

    await fulfillment(of: [firstFrameSeen], timeout: 5.0)
    _ = try await harness.services.controlPlane.pause(by: .cli, reason: "Watch test")
    await fulfillment(of: [pausedFrameSeen], timeout: 5.0)

    watchTask.cancel()
    let exitCode = await watchTask.value
    XCTAssertEqual(exitCode, 0)

    let lines = harness.io.stdout
      .split(separator: "\n")
      .map(String.init)
      .filter { !$0.isEmpty }
    XCTAssertGreaterThanOrEqual(lines.count, 2)
    let first = try JSONDecoder().decode(CLIStatusWatchFrameJSON.self, from: Data(lines[0].utf8))
    XCTAssertEqual(first.event, "initial")
    XCTAssertFalse(first.isPaused)
    let last = try JSONDecoder().decode(CLIStatusWatchFrameJSON.self, from: Data(lines.last!.utf8))
    XCTAssertTrue(last.isPaused)
  }

  func testOfflineMarkListAndFreeUpSpaceGlobalAndPerPath() async throws {
    let harness = try await CLITestHarness.make()
    defer { harness.cleanup() }

    harness.services.fileProviderStateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "itm_notes",
        name: "notes.md",
        parentId: nil,
        isFolder: false,
        path: "Notes/notes.md",
        updatedAt: "2026-01-01T00:00:00Z"
      )
    )
    harness.materializedClient.materializedItems = [
      MaterializedItemSummary(itemIdentifier: "itm_notes", filename: "notes.md", documentSizeBytes: 512, allocatedBytes: 4096),
      MaterializedItemSummary(itemIdentifier: "itm_disposable", filename: "temp.dat", documentSizeBytes: 1000, allocatedBytes: 8192),
    ]

    // Mark `Notes/notes.md` Available Offline.
    let markCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["offline", "Notes/notes.md", "--json"],
      services: harness.services
    )
    XCTAssertEqual(markCode, 0)
    let markOut = try harness.decodeStdoutJSON(CLIOfflineMarkJSON.self)
    XCTAssertEqual(markOut.items.map(\.itemId), ["itm_notes"])

    // `offline list --json`
    harness.io.reset()
    let listCode = await OutpostDriveCLIRunner.runAsync(arguments: ["offline", "list", "--json"], services: harness.services)
    XCTAssertEqual(listCode, 0)
    let listOut = try harness.decodeStdoutJSON(CLIOfflineListJSON.self)
    XCTAssertEqual(listOut.items.map(\.relativePath), ["Notes/notes.md"])

    // Global `free-up-space --json` evicts disposable item while preserving Available Offline item!
    harness.io.reset()
    let globalFreeCode = await OutpostDriveCLIRunner.runAsync(arguments: ["free-up-space", "--json"], services: harness.services)
    XCTAssertEqual(globalFreeCode, 0)
    let globalOut = try harness.decodeStdoutJSON(CLIFreeUpSpaceJSON.self)
    XCTAssertEqual(globalOut.scope, "global")
    XCTAssertEqual(globalOut.evictedItemIds, ["itm_disposable"])
    XCTAssertEqual(globalOut.skippedAvailableOfflineItemIds, ["itm_notes"])
    XCTAssertEqual(globalOut.freedBytes, 8192)

    // Per-path `free-up-space Notes/notes.md --json` unmarks & evicts it.
    harness.io.reset()
    let pathFreeCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["free-up-space", "Notes/notes.md", "--json"],
      services: harness.services
    )
    XCTAssertEqual(pathFreeCode, 0)
    let pathOut = try harness.decodeStdoutJSON(CLIFreeUpSpaceJSON.self)
    XCTAssertEqual(pathOut.scope, "path")
    XCTAssertEqual(pathOut.unmarkedOffline, 1)
    XCTAssertEqual(pathOut.freedBytes, 4096)

    // Unsynced edits error maps to exit code 4 (blockedByGuard).
    harness.materializedClient.evictErrorById["itm_notes"] = NSError(
      domain: NSFileProviderErrorDomain,
      code: NSFileProviderError.unsyncedEdits.rawValue
    )
    harness.io.reset()
    let blockedCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["free-up-space", "Notes/notes.md", "--json"],
      services: harness.services
    )
    XCTAssertEqual(blockedCode, OutpostDriveCLIExitCode.blockedByGuard.rawValue)
    let errEnv = try harness.decodeStderrError()
    XCTAssertEqual(errEnv.error.code, "blocked_by_pending_changes")

    // Multi-path `offline` validates all paths before mutating any (Critic #5).
    harness.io.reset()
    let partialOfflineCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["offline", "Notes/notes.md", "Notes/does-not-exist.md", "--json"],
      services: harness.services
    )
    XCTAssertEqual(partialOfflineCode, OutpostDriveCLIExitCode.notFound.rawValue)
    XCTAssertTrue(harness.services.availableOfflineMarksStore.allMarks().isEmpty)

    // Relative path fails closed with exit 3 when mountpoint lookup fails (Critic #3).
    harness.domainClient.userVisibleURLError = DriveDomainLifecycleError.managerUnavailable(domainIdentifier: "test")
    harness.io.reset()
    let noMountCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["offline", "Notes/notes.md", "--json"],
      services: harness.services
    )
    XCTAssertEqual(noMountCode, OutpostDriveCLIExitCode.serviceUnavailable.rawValue)
  }

  func testSignedOutListCommandsReturnExit5() async throws {
    let harness = try await CLITestHarness.make(signedIn: false)
    defer { harness.cleanup() }

    let offCode = await OutpostDriveCLIRunner.runAsync(arguments: ["offline", "list", "--json"], services: harness.services)
    XCTAssertEqual(offCode, OutpostDriveCLIExitCode.authRequired.rawValue)

    harness.io.reset()
    let confCode = await OutpostDriveCLIRunner.runAsync(arguments: ["conflicts", "list", "--json"], services: harness.services)
    XCTAssertEqual(confCode, OutpostDriveCLIExitCode.authRequired.rawValue)
  }

  func testSyncPauseResumeNowOpenUIAndDiagnostics() async throws {
    let harness = try await CLITestHarness.make()
    defer { harness.cleanup() }

    harness.services.fileProviderStateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "folder_docs",
        name: "Docs",
        parentId: nil,
        isFolder: true,
        path: "Docs",
        updatedAt: "2026-01-01T00:00:00Z"
      )
    )

    // sync pause
    let pauseCode = await OutpostDriveCLIRunner.runAsync(arguments: ["sync", "pause", "--json"], services: harness.services)
    XCTAssertEqual(pauseCode, 0)
    let paused = try harness.decodeStdoutJSON(CLISyncControlJSON.self)
    XCTAssertTrue(paused.paused)
    XCTAssertTrue(paused.revocationProtectionActive)

    // sync now while paused -> exit 4
    harness.io.reset()
    let blockedNow = await OutpostDriveCLIRunner.runAsync(arguments: ["sync", "now", "--json"], services: harness.services)
    XCTAssertEqual(blockedNow, OutpostDriveCLIExitCode.blockedByGuard.rawValue)

    // sync resume
    harness.io.reset()
    let resumeCode = await OutpostDriveCLIRunner.runAsync(arguments: ["sync", "resume", "--json"], services: harness.services)
    XCTAssertEqual(resumeCode, 0)
    let resumed = try harness.decodeStdoutJSON(CLISyncControlJSON.self)
    XCTAssertFalse(resumed.paused)

    // sync now Docs
    harness.io.reset()
    let nowCode = await OutpostDriveCLIRunner.runAsync(arguments: ["sync", "now", "Docs", "--json"], services: harness.services)
    XCTAssertEqual(nowCode, 0)
    let nowOut = try harness.decodeStdoutJSON(CLISyncControlJSON.self)
    XCTAssertEqual(nowOut.command, "now")
    XCTAssertTrue(nowOut.stabilized)
    XCTAssertEqual(nowOut.signaledContainers, ["folder_docs", NSFileProviderItemIdentifier.workingSet.rawValue])

    // open-ui --tab conflicts
    harness.io.reset()
    let uiCode = await OutpostDriveCLIRunner.runAsync(arguments: ["open-ui", "--tab", "conflicts", "--json"], services: harness.services)
    XCTAssertEqual(uiCode, 0)
    let uiOut = try harness.decodeStdoutJSON(CLIOpenUIJSON.self)
    XCTAssertEqual(uiOut.tab, .conflicts)
    XCTAssertTrue(uiOut.launchedApp)
    XCTAssertTrue(uiOut.wakeURL.contains("outpost-drive://open-ui?tab=conflicts"))

    // diagnostics --json
    harness.io.reset()
    let diagCode = await OutpostDriveCLIRunner.runAsync(arguments: ["diagnostics", "--json"], services: harness.services)
    XCTAssertEqual(diagCode, 0)
    let diag = try harness.decodeStdoutJSON(DriveDiagnosticsReport.self)
    XCTAssertTrue(diag.overallOk)
    XCTAssertEqual(diag.supportsSyncingTrash, false)
    XCTAssertTrue(diag.checks.contains { $0.name == "app_group" && $0.status == .pass })
    XCTAssertTrue(diag.checks.contains { $0.name == "keychain" && $0.status == .pass })
    XCTAssertTrue(diag.checks.contains { $0.name == "domain" && $0.status == .pass })
    XCTAssertTrue(diag.checks.contains { $0.name == "extension_xpc" && $0.status == .pass })
  }
}

private final class FrameCollector: @unchecked Sendable {
  private let lock = NSLock()
  private var buffer = ""
  private let onLine: @Sendable (String) -> Void
  private var fulfilledInitial = false
  private var fulfilledPaused = false

  init(onLine: @escaping @Sendable (String) -> Void) {
    self.onLine = onLine
  }

  func append(_ text: String) {
    let lines: [String] = lock.withLock {
      buffer += text
      let parts = buffer.components(separatedBy: "\n")
      if buffer.hasSuffix("\n") {
        buffer = ""
        return parts.filter { !$0.isEmpty }
      } else {
        buffer = parts.last ?? ""
        return Array(parts.dropLast()).filter { !$0.isEmpty }
      }
    }
    for line in lines {
      let shouldNotify: Bool = lock.withLock {
        if line.contains("\"event\":\"initial\""), !fulfilledInitial {
          fulfilledInitial = true
          return true
        }
        if line.contains("\"is_paused\":true"), !fulfilledPaused {
          fulfilledPaused = true
          return true
        }
        return false
      }
      if shouldNotify {
        onLine(line)
      }
    }
  }
}
