import FileProvider
import Foundation
import OutpostDriveMacCore
import OutpostFileProviderCore
import UniformTypeIdentifiers
import XCTest
@testable import OutpostDriveFileProviderAdapter

final class OutpostDriveItemAndPolicyTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-adapter-item-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testContentPolicyResolverReadsFrozenAvailableOfflineMarksAndSupportsRecursiveInheritance() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = AvailableOfflineMarksStore(layout: layout)
    let account = OutpostDriveAccountKey(instanceUrl: "https://cloud.example.com", userId: "user-1")
    let otherAccount = OutpostDriveAccountKey(instanceUrl: "https://other.example.com", userId: "user-2")

    try store.setMark(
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
    try store.setMark(
      AvailableOfflineMark(
        itemId: "file-manual",
        itemKind: .file,
        itemName: "Manual.pdf",
        relativePath: "Manual.pdf",
        markedAt: "2026-12-24T12:00:00Z",
        markedBy: .cli
      ),
      account: account
    )

    let resolver = OutpostDriveContentPolicyResolver(marksStore: store)
    let markedIds = resolver.snapshotMarkedItemIDs(forAccount: account)

    // Root container is always .downloadLazily.
    XCTAssertEqual(
      resolver.contentPolicy(forItemIdentifier: FileProviderConstants.rootIdentifier, markedItemIDs: markedIds),
      .downloadLazily
    )
    // Explicitly marked folder & file return .downloadEagerlyAndKeepDownloaded.
    XCTAssertEqual(
      resolver.contentPolicy(forItemIdentifier: "folder-notes", markedItemIDs: markedIds),
      .downloadEagerlyAndKeepDownloaded
    )
    XCTAssertEqual(
      resolver.contentPolicy(forItemIdentifier: "file-manual", markedItemIDs: markedIds),
      .downloadEagerlyAndKeepDownloaded
    )
    // Unmarked children (including children of marked folders and newly added descendants)
    // return .inherited so macOS applies the marked folder's policy recursively.
    XCTAssertEqual(
      resolver.contentPolicy(forItemIdentifier: "file-inside-notes", markedItemIDs: markedIds),
      .inherited
    )
    // Different account must not inherit user-1's marks.
    let otherMarked = resolver.snapshotMarkedItemIDs(forAccount: otherAccount)
    XCTAssertEqual(
      resolver.contentPolicy(forItemIdentifier: "folder-notes", markedItemIDs: otherMarked),
      .inherited
    )
  }

  func testIndexerGuardsConfigureNonMaterializingProcessNamesInUserDefaults() throws {
    let suiteName = "com.tumbleweedlabs.outpost.tests.\(UUID().uuidString.lowercased())"
    guard let defaults = UserDefaults(suiteName: suiteName) else {
      XCTFail("Expected isolated UserDefaults suite")
      return
    }
    defer { defaults.removePersistentDomain(forName: suiteName) }

    defaults.set(["CustomScanner"], forKey: OutpostDriveIndexerGuards.userDefaultsKey)
    OutpostDriveIndexerGuards.configureNonMaterializingProcessNames(in: defaults)

    let configured = defaults.stringArray(forKey: OutpostDriveIndexerGuards.userDefaultsKey) ?? []
    XCTAssertTrue(configured.contains("mds"))
    XCTAssertTrue(configured.contains("mds_stores"))
    XCTAssertTrue(configured.contains("mdworker"))
    XCTAssertTrue(configured.contains("mdworker_shared"))
    XCTAssertTrue(configured.contains("QuickLookSatellite"))
    XCTAssertTrue(configured.contains("backupd"))
    XCTAssertTrue(configured.contains("CustomScanner"))
    XCTAssertEqual(configured.count, Set(configured).count, "Process names should be deduplicated")
  }

  func testFileProviderItemBridgesMetadataBundlesCapabilitiesAndContentPolicyVersioning() {
    let bundleMeta = FileProviderItemMetadata.fromDriveItem(
      FileProviderDriveItem(
        id: "bundle-1",
        parentId: nil,
        name: "Deck.key",
        kind: "folder",
        modifiedAt: "2026-12-24T12:00:00Z"
      ),
      writeEnabled: true
    )
    let lazyBundle = OutpostDriveFileProviderItem(metadata: bundleMeta, contentPolicy: .inherited)
    let eagerBundle = OutpostDriveFileProviderItem(metadata: bundleMeta, contentPolicy: .downloadEagerlyAndKeepDownloaded)

    XCTAssertEqual(lazyBundle.itemIdentifier.rawValue, "bundle-1")
    XCTAssertEqual(lazyBundle.parentItemIdentifier, .rootContainer)
    XCTAssertEqual(lazyBundle.filename, "Deck.key")
    XCTAssertTrue(lazyBundle.contentType.conforms(to: .package))
    XCTAssertTrue(lazyBundle.contentType.conforms(to: .directory))
    XCTAssertNil(lazyBundle.documentSize)
    XCTAssertTrue(lazyBundle.capabilities.contains(.allowsContentEnumerating))
    XCTAssertTrue(lazyBundle.capabilities.contains(.allowsAddingSubItems))
    XCTAssertEqual(lazyBundle.contentPolicy, .inherited)
    XCTAssertEqual(eagerBundle.contentPolicy, .downloadEagerlyAndKeepDownloaded)
    // Toggling contentPolicy MUST change metadataVersion while preserving contentVersion so fileproviderd re-evaluates!
    XCTAssertEqual(lazyBundle.itemVersion.contentVersion, eagerBundle.itemVersion.contentVersion)
    XCTAssertNotEqual(lazyBundle.itemVersion.metadataVersion, eagerBundle.itemVersion.metadataVersion)

    // Dotfolder `.obsidian` stays a regular `.folder` (not a package).
    let obsidianMeta = FileProviderItemMetadata.fromDriveItem(
      FileProviderDriveItem(id: "obs-1", parentId: "notes", name: ".obsidian", kind: "folder"),
      writeEnabled: true
    )
    let obsidianItem = OutpostDriveFileProviderItem(metadata: obsidianMeta, contentPolicy: .inherited)
    XCTAssertEqual(obsidianItem.contentType, .folder)

    // Regular file preserves write_etag in contentVersion verbatim.
    let fileMeta = FileProviderItemMetadata.fromDriveItem(
      FileProviderDriveItem(
        id: "file-1",
        parentId: "notes",
        name: "plan.md",
        kind: "file",
        sizeBytes: 2048,
        modifiedAt: "2026-12-24T12:00:00Z",
        mimeType: "text/markdown",
        writeETag: "\"wtag-42\""
      ),
      writeEnabled: true
    )
    let fileItem = OutpostDriveFileProviderItem(metadata: fileMeta, contentPolicy: .downloadEagerlyAndKeepDownloaded)
    XCTAssertEqual(fileItem.documentSize?.int64Value, 2048)
    XCTAssertEqual(
      FileProviderItemMetadata.extractWriteETag(fromContentVersion: fileItem.itemVersion.contentVersion),
      "\"wtag-42\""
    )
    XCTAssertEqual(fileItem.contentPolicy, .downloadEagerlyAndKeepDownloaded)
  }
}
