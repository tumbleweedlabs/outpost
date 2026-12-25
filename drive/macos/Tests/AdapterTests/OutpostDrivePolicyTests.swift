import FileProvider
import Foundation
import UniformTypeIdentifiers
import XCTest
@testable import OutpostDriveFileProviderAdapter

final class OutpostDrivePolicyTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-adapter-policy-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testCreateOnlyIgnoreListMatchesCanonicalJunkAndSyncsOrdinaryDotfiles() {
    let excludedNames = [
      ".DS_Store",
      ".ds_store",
      "._report.pdf",
      "._Notes",
      "desktop.ini",
      "Desktop.ini",
      "DESKTOP.INI",
      "Thumbs.db",
      "thumbs.db",
      "THUMBS.DB",
      ".directory",
      ".stfolder",
      ".outpost-drive-status.json",
      ".~lock.Budget.ods#",
      ".~lock.#",
      "draft.md.swp",
      ".draft.md.swp",
      "notes.md.swo",
      "x.md~",
      "app.json~",
      "#autosave.md#",
      "##",
      ".git",
    ]
    for name in excludedNames {
      XCTAssertTrue(
        OutpostDriveIgnoreList.shouldExcludeOnCreate(filename: name),
        "Expected create-only ignore list to exclude '\(name)'"
      )
    }

    let syncedNames = [
      ".obsidian",
      ".gitignore",
      ".gitattributes",
      ".gitmodules",
      ".gitkeep",
      ".env",
      ".env.local",
      ".editorconfig",
      ".github",
      "my.git",
      ".git_backup",
      "#unclosed.md",
      "#",
      ".~lock.not-closed.odt",
      "notes.md.swp.bak",
      "regular.md",
      "Report.pages",
      "Slides.key",
      "RichNote.rtfd",
    ]
    for name in syncedNames {
      XCTAssertFalse(
        OutpostDriveIgnoreList.shouldExcludeOnCreate(filename: name),
        "Expected ordinary file/dotfile '\(name)' to sync"
      )
    }

    XCTAssertTrue(OutpostDriveIgnoreList.shouldExcludePathOnCreate("Projects/app/.git/HEAD"))
    XCTAssertTrue(OutpostDriveIgnoreList.shouldExcludePathOnCreate("Notes/.obsidian/.DS_Store"))
    XCTAssertFalse(OutpostDriveIgnoreList.shouldExcludePathOnCreate("Notes/.obsidian/workspace.json"))
    XCTAssertFalse(OutpostDriveIgnoreList.shouldExcludePathOnCreate("Notes/.obsidian/plugins/kanban/data.json"))
  }

  func testFileTypePolicyClassifiesDirectoryBundlesSingleFilePackagesSymlinksAndHardlinks() throws {
    // 1. Directory bundle (`.pages`, `.key`, `.rtfd`) passed as package/directory with nil or dir URL -> .directory
    XCTAssertEqual(
      OutpostDriveFileTypePolicy.classifyCreateItem(
        filename: "Proposal.pages",
        contentType: UTType(filenameExtension: "pages", conformingTo: .package),
        symlinkTargetPath: nil,
        contentsURL: nil
      ),
      .directory
    )
    XCTAssertEqual(
      OutpostDriveFileTypePolicy.classifyCreateItem(
        filename: "Deck.key",
        contentType: .package,
        symlinkTargetPath: nil,
        contentsURL: nil
      ),
      .directory
    )
    let rtfdBundleDir = tempDir.appendingPathComponent("Memo.rtfd", isDirectory: true)
    try FileManager.default.createDirectory(at: rtfdBundleDir, withIntermediateDirectories: true)
    XCTAssertEqual(
      OutpostDriveFileTypePolicy.classifyCreateItem(
        filename: "Memo.rtfd",
        contentType: .rtfd,
        symlinkTargetPath: nil,
        contentsURL: rtfdBundleDir
      ),
      .directory
    )

    // 2. Single-file zip `.pages` package with regular file contentsURL -> .regularFile
    let singleFilePages = tempDir.appendingPathComponent("Single.pages", isDirectory: false)
    try Data("PK\u{3}\u{4}single-file-pages".utf8).write(to: singleFilePages)
    XCTAssertEqual(
      OutpostDriveFileTypePolicy.classifyCreateItem(
        filename: "Single.pages",
        contentType: UTType(filenameExtension: "pages"),
        symlinkTargetPath: nil,
        contentsURL: singleFilePages
      ),
      .regularFile
    )
    // Even if UTType is generic `.package`, a regular file on disk syncs as a regular file.
    XCTAssertEqual(
      OutpostDriveFileTypePolicy.classifyCreateItem(
        filename: "Single.pages",
        contentType: .package,
        symlinkTargetPath: nil,
        contentsURL: singleFilePages
      ),
      .regularFile
    )

    // 3. Internal symlink via UTType, symlinkTargetPath, or disk lstat -> .refusedUnsupportedType
    if case .refusedUnsupportedType = OutpostDriveFileTypePolicy.classifyCreateItem(
      filename: "link.md",
      contentType: .symbolicLink,
      symlinkTargetPath: "../target.md",
      contentsURL: nil
    ) {
      // ok
    } else {
      XCTFail("Expected symlink to be refused")
    }

    let realFile = tempDir.appendingPathComponent("target.txt")
    try Data("hello".utf8).write(to: realFile)
    let diskSymlink = tempDir.appendingPathComponent("disk-link.txt")
    try FileManager.default.createSymbolicLink(at: diskSymlink, withDestinationURL: realFile)
    if case .refusedUnsupportedType = OutpostDriveFileTypePolicy.classifyCreateItem(
      filename: "disk-link.txt",
      contentType: .plainText,
      symlinkTargetPath: nil,
      contentsURL: diskSymlink
    ) {
      // ok
    } else {
      XCTFail("Expected on-disk symlink to be refused")
    }

    // 4. Internal hardlink (`st_nlink > 1`) -> .refusedUnsupportedType
    let hardlinkURL = tempDir.appendingPathComponent("hardlink.txt")
    try FileManager.default.linkItem(at: realFile, to: hardlinkURL)
    if case .refusedUnsupportedType = OutpostDriveFileTypePolicy.classifyCreateItem(
      filename: "hardlink.txt",
      contentType: .plainText,
      symlinkTargetPath: nil,
      contentsURL: hardlinkURL
    ) {
      // ok
    } else {
      XCTFail("Expected hardlink (st_nlink > 1) to be refused")
    }

    // 5. Ignored file takes precedence as `.excludedFromSync` on create
    if case .excludedFromSync = OutpostDriveFileTypePolicy.classifyCreateItem(
      filename: ".DS_Store",
      contentType: .data,
      symlinkTargetPath: nil,
      contentsURL: singleFilePages
    ) {
      // ok
    } else {
      XCTFail("Expected .DS_Store to classify as .excludedFromSync on create")
    }
  }

  func testLocalOnlyMetadataFieldsDetection() {
    XCTAssertTrue(OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange([.tagData]))
    XCTAssertTrue(OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange([.extendedAttributes]))
    XCTAssertTrue(OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange([.tagData, .extendedAttributes, .lastUsedDate, .favoriteRank, .typeAndCreator, .fileSystemFlags]))
    XCTAssertTrue(OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange([.contentModificationDate, .creationDate]))
    XCTAssertFalse(OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange([.contents]))
    XCTAssertFalse(OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange([.contents, .tagData]))
    XCTAssertFalse(OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange([.filename]))
    XCTAssertFalse(OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange([.parentItemIdentifier]))
  }
}
