import Darwin
import FileProvider
import Foundation
import OutpostFileProviderCore
import UniformTypeIdentifiers

public enum OutpostDriveCreateItemClassification: Equatable, Sendable {
  case excludedFromSync(reason: String)
  case refusedUnsupportedType(reason: String)
  case directory
  case regularFile
}

/// macOS 15+ File Provider file-type and metadata policy (ADR-0039 / Spec #1345):
/// - Directory bundles (`.pages`, `.key`, `.numbers`, `.rtfd`, `.app`, etc.) sync recursively as directories.
/// - Single-file zip packages sync as regular files.
/// - Internal symlinks and hardlinks (`st_nlink > 1`) are refused cleanly with `cannotSynchronize`.
/// - Local-only Finder tags, xattrs, resource forks, and Finder metadata succeed as no-ops without re-uploading bytes.
public enum OutpostDriveFileTypePolicy {
  private static let syncedModifyFields: NSFileProviderItemFields = [
    .contents,
    .filename,
    .parentItemIdentifier,
  ]

  /// Local-only macOS metadata fields not persisted by Outpost's server API.
  /// Returning these in `stillPendingFields` prevents `fileproviderd` from stripping
  /// local Finder tags, xattrs, or Finder metadata back off disk.
  public static let unsupportedLocalMetadataFields: NSFileProviderItemFields = [
    .tagData,
    .extendedAttributes,
    .lastUsedDate,
    .favoriteRank,
    .fileSystemFlags,
    .typeAndCreator,
  ]

  public static func classifyCreateItem(
    filename: String,
    contentType: UTType?,
    symlinkTargetPath: String?,
    contentsURL: URL?
  ) -> OutpostDriveCreateItemClassification {
    // 1. Create-only ignore list takes precedence so local junk stays untouched on disk.
    if OutpostDriveIgnoreList.shouldExcludeOnCreate(filename: filename) {
      return .excludedFromSync(reason: "'\(filename)' matches Outpost Drive's create-only ignore list.")
    }

    // 2. Refuse internal symlinks and hardlinks cleanly (`cannotSynchronize`).
    if let refusal = unsupportedLinkRefusalReason(
      contentType: contentType,
      symlinkTargetPath: symlinkTargetPath,
      contentsURL: contentsURL
    ) {
      return .refusedUnsupportedType(reason: refusal)
    }

    // 3. Inspect on-disk type first when `contentsURL` is provided:
    //    - A regular file on disk (even for single-file `.pages`/`.key` zip packages) syncs as `.regularFile`.
    //    - A directory on disk (including `.rtfd`/`.pages`/`.key` directory bundles) syncs recursively as `.directory`.
    if let contentsURL, let fileStat = lstatInfo(at: contentsURL) {
      if fileStat.isDirectory {
        return .directory
      }
      if fileStat.isRegularFile {
        return .regularFile
      }
      return .refusedUnsupportedType(
        reason: "Unsupported special file type cannot be synchronized to Outpost Drive."
      )
    }

    // 4. When `contentsURL` is nil, check `contentType` conformance to `.folder`, `.directory`, or `.package`.
    if let contentType,
       contentType.conforms(to: .folder)
         || contentType.conforms(to: .directory)
         || contentType.conforms(to: .package)
    {
      return .directory
    }

    return .regularFile
  }

  /// Checks whether a `modifyItem` target must be refused due to being an unsupported
  /// symlink, hardlink, or special file. NEVER consults the create-only ignore list.
  public static func refusalReasonOnModify(
    contentType: UTType?,
    symlinkTargetPath: String?,
    contentsURL: URL?
  ) -> String? {
    if let linkRefusal = unsupportedLinkRefusalReason(
      contentType: contentType,
      symlinkTargetPath: symlinkTargetPath,
      contentsURL: contentsURL
    ) {
      return linkRefusal
    }
    if let contentsURL, let fileStat = lstatInfo(at: contentsURL) {
      if !fileStat.isRegularFile && !fileStat.isDirectory {
        return "Unsupported special file type cannot be synchronized to Outpost Drive."
      }
    }
    return nil
  }

  /// Returns `true` when `changedFields` contains ONLY local-only macOS metadata fields
  /// (Finder tags, xattrs, lastUsedDate, favoriteRank, fileSystemFlags, typeAndCreator,
  /// or timestamps without `.contents`, `.filename`, or `.parentItemIdentifier`).
  public static func isLocalMetadataOnlyChange(_ changedFields: NSFileProviderItemFields) -> Bool {
    changedFields.intersection(syncedModifyFields).isEmpty
  }

  /// Returns the subset of `fields` that represent local-only macOS metadata not stored
  /// on the Outpost server (returned as `stillPendingFields` so macOS preserves them locally).
  public static func localOnlyPendingFields(from fields: NSFileProviderItemFields) -> NSFileProviderItemFields {
    fields.intersection(unsupportedLocalMetadataFields)
  }

  /// Resolves the macOS `UTType` for an `OutpostDriveFileProviderItem`:
  /// - Root container always uses `.folder`.
  /// - Server folders with declared macOS bundle extensions (`.pages`, `.key`, `.numbers`, `.rtfd`, `.app`, etc.)
  ///   use their declared package `UTType` (which conforms to `.package` & `.directory`) so Finder displays them
  ///   as packages while `fileproviderd` enumerates and syncs their children recursively as directories.
  /// - Ordinary folders use `.folder`; regular files fall back to `.data` if their resolved `UTType`
  ///   would otherwise conform to `.directory` or `.package` (e.g., single-file `.band`).
  public static func resolveItemContentType(metadata: FileProviderItemMetadata) -> UTType {
    if metadata.itemIdentifier == FileProviderConstants.rootIdentifier {
      return .folder
    }
    if metadata.isFolder {
      let ext = (metadata.filename as NSString).pathExtension.trimmingCharacters(in: .whitespacesAndNewlines)
      if !ext.isEmpty,
         let packageType = UTType(filenameExtension: ext, conformingTo: .package),
         packageType.isDeclared,
         !packageType.isDynamic,
         packageType.conforms(to: .package)
      {
        return packageType
      }
      return .folder
    }
    if let resolved = UTType(metadata.utTypeIdentifier),
       !resolved.conforms(to: .directory),
       !resolved.conforms(to: .package)
    {
      return resolved
    }
    return .data
  }

  /// Computes lowercase hex SHA-256 of the data fork at `contentsURL`.
  public static func dataForkSHA256Hex(at contentsURL: URL) -> String? {
    try? FileProviderByteComparator.sha256Hex(ofFileAt: contentsURL).lowercased()
  }

  /// Checks whether the data fork of `contentsURL` is bit-for-bit identical (via SHA-256)
  /// to `expectedSha256`.
  public static func hasIdenticalDataForkSHA256(
    contentsURL: URL,
    expectedSha256: String?
  ) -> Bool {
    guard let expected = expectedSha256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
          !expected.isEmpty,
          let actual = dataForkSHA256Hex(at: contentsURL) else {
      return false
    }
    return actual == expected
  }

  // MARK: - Private POSIX Inspection

  private struct PosixStatSummary {
    let isSymbolicLink: Bool
    let isDirectory: Bool
    let isRegularFile: Bool
    let linkCount: UInt64
  }

  private static func unsupportedLinkRefusalReason(
    contentType: UTType?,
    symlinkTargetPath: String?,
    contentsURL: URL?
  ) -> String? {
    if let contentType, contentType.conforms(to: .symbolicLink) {
      return "Symbolic links cannot be synchronized to Outpost Drive."
    }
    if let symlinkTargetPath, !symlinkTargetPath.isEmpty {
      return "Symbolic links cannot be synchronized to Outpost Drive."
    }
    if let contentsURL, let fileStat = lstatInfo(at: contentsURL) {
      if fileStat.isSymbolicLink {
        return "Symbolic links cannot be synchronized to Outpost Drive."
      }
      if fileStat.isRegularFile && fileStat.linkCount > 1 {
        return "Hard links cannot be synchronized to Outpost Drive."
      }
    }
    return nil
  }

  private static func lstatInfo(at url: URL) -> PosixStatSummary? {
    var st = stat()
    let rc = url.withUnsafeFileSystemRepresentation { ptr -> Int32 in
      guard let ptr else { return -1 }
      return Darwin.lstat(ptr, &st)
    }
    guard rc == 0 else { return nil }
    let fileType = st.st_mode & S_IFMT
    return PosixStatSummary(
      isSymbolicLink: fileType == S_IFLNK,
      isDirectory: fileType == S_IFDIR,
      isRegularFile: fileType == S_IFREG,
      linkCount: UInt64(st.st_nlink)
    )
  }
}
