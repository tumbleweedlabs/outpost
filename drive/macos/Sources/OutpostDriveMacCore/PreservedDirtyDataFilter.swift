import Darwin
import Foundation
import OutpostFileProviderCore

public enum PreservedDirtyFilterError: Error, Equatable, LocalizedError, Sendable {
  case unreadablePreservedFolder(path: String, detail: String)
  case cleanupFailed(path: String, detail: String)
  case mergeFailed(path: String, detail: String)

  public var errorDescription: String? {
    switch self {
    case .unreadablePreservedFolder(let path, let detail):
      return "Could not read preserved dirty folder at '\(path)': \(detail)"
    case .cleanupFailed(let path, let detail):
      return "Could not clean up preserved folder at '\(path)': \(detail)"
    case .mergeFailed(let path, let detail):
      return "Could not merge preserved dirty folder at '\(path)': \(detail)"
    }
  }
}

public enum PreservedDirtyRestoreError: Error, Equatable, LocalizedError, Sendable {
  case accountLocked
  case mountpointUnavailable(path: String)
  case copyFailed(relativePath: String, detail: String)
  case verificationFailed(relativePath: String, detail: String)

  public var errorDescription: String? {
    switch self {
    case .accountLocked:
      return "Cannot restore preserved unsaved files while Outpost Drive is locked."
    case .mountpointUnavailable(let path):
      return "Outpost Drive mountpoint is not available yet at '\(path)'."
    case .copyFailed(let relativePath, let detail):
      return "Failed to restore '\(relativePath)' into Outpost Drive: \(detail)"
    case .verificationFailed(let relativePath, let detail):
      return "Restored file verification failed for '\(relativePath)': \(detail)"
    }
  }
}

public struct PreservedDirtyRestoreResult: Equatable, Sendable {
  /// Relative paths (POSIX `/` separated) copied back into the mountpoint
  /// (including any collision-renamed `<name> (Restored YYYY-MM-DD).<ext>` paths).
  public let restoredRelativePaths: [String]
  /// Remaining preserved folder path if files were not cleared (nil once safely cleared).
  public let remainingPreservedPath: String?

  public var restoredCount: Int { restoredRelativePaths.count }
  public var didRestoreFiles: Bool { !restoredRelativePaths.isEmpty }

  public init(
    restoredRelativePaths: [String],
    remainingPreservedPath: String? = nil
  ) {
    self.restoredRelativePaths = restoredRelativePaths
    self.remainingPreservedPath = remainingPreservedPath
  }
}

/// Injectable seam over security-scoped resource access & bookmark resolution so unit tests
/// verify `startAccessingSecurityScopedResource()` / `stopAccessingSecurityScopedResource()`
/// is ALWAYS paired around every read/filter/delete of `preserveDirtyUserData` folders
/// (`drive/macos/README.md`, spike #1346).
public protocol SecurityScopedResourceAccessing: Sendable {
  func startAccessing(_ url: URL) -> Bool
  func stopAccessing(_ url: URL)
  func createBookmarkData(for url: URL) -> Data?
  func resolveBookmarkData(_ data: Data) -> URL?
}

public struct SystemSecurityScopedResourceAccessor: SecurityScopedResourceAccessing {
  public init() {}

  public func startAccessing(_ url: URL) -> Bool {
    url.startAccessingSecurityScopedResource()
  }

  public func stopAccessing(_ url: URL) {
    url.stopAccessingSecurityScopedResource()
  }

  public func createBookmarkData(for url: URL) -> Data? {
    try? url.bookmarkData(
      options: [.withSecurityScope],
      includingResourceValuesForKeys: nil,
      relativeTo: nil
    )
  }

  public func resolveBookmarkData(_ data: Data) -> URL? {
    var stale = false
    return try? URL(
      resolvingBookmarkData: data,
      options: [.withSecurityScope],
      relativeTo: nil,
      bookmarkDataIsStale: &stale
    )
  }
}

public struct PreservedDirtyFilterResult: Equatable, Sendable {
  /// Relative paths (POSIX `/` separated) of genuinely unsent local files kept after filtering.
  public let dirtyRelativePaths: [String]
  /// Count of clean synced or OS-junk/dataless files filtered out.
  public let filteredCleanCount: Int
  /// Directory inside the backup-excluded App Group container holding the staged dirty files,
  /// or `nil` when zero genuinely dirty files remained (or `preservedURL` was `nil`).
  public let stagedDirectoryURL: URL?
  /// Optional fallback security-scoped bookmark (base64) if staging into App Group failed
  /// and files remained in the original `preserveDirtyUserData` folder.
  public let fallbackBookmarkBase64: String?

  public var hasDirtyFiles: Bool {
    !dirtyRelativePaths.isEmpty
  }

  public init(
    dirtyRelativePaths: [String],
    filteredCleanCount: Int,
    stagedDirectoryURL: URL?,
    fallbackBookmarkBase64: String? = nil
  ) {
    self.dirtyRelativePaths = dirtyRelativePaths
    self.filteredCleanCount = filteredCleanCount
    self.stagedDirectoryURL = stagedDirectoryURL
    self.fallbackBookmarkBase64 = fallbackBookmarkBase64
  }
}

/// Filters clean synced files, dataless APFS placeholders, and OS junk out of the folder
/// returned by `NSFileProviderManager.remove(..., mode: .preserveDirtyUserData)` so ONLY
/// genuinely unsent local edits and newly created files remain.
///
/// Always wraps reads, filtering, staging, and cleanup of `preservedURL` inside
/// `startAccessingSecurityScopedResource()` / `stopAccessingSecurityScopedResource()`.
/// Fails closed (throws `PreservedDirtyFilterError.unreadablePreservedFolder`) if the
/// returned folder cannot be listed or enumerated so unreadable folders are NEVER mistaken
/// for "zero dirty files".
public final class PreservedDirtyDataFilter: Sendable {
  /// `SF_DATALESS` flag (`0x40000000`) on APFS dataless cloud placeholders (verified in spike #1346).
  private static let apfsDatalessFlag: UInt32 = 0x4000_0000

  private static let ignoredFilenames: Set<String> = [
    ".ds_store",
    ".localized",
    ".spotlight-v100",
    ".trashes",
    ".fseventsd",
    ".temporaryitems",
    "thumbs.db",
    "desktop.ini",
  ]

  public let layout: OutpostDriveAppGroupLayout
  public let securityAccessor: SecurityScopedResourceAccessing
  private let clock: @Sendable () -> Date

  public init(
    layout: OutpostDriveAppGroupLayout,
    securityAccessor: SecurityScopedResourceAccessing = SystemSecurityScopedResourceAccessor(),
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.layout = layout
    self.securityAccessor = securityAccessor
    self.clock = clock
  }

  /// Inspects `preservedURL` (handling `nil` safely), verifies full readability (failing
  /// closed on `EPERM` or any enumeration error), filters clean synced files against
  /// `stateStore` + optional `knownSyncedSHA256ByRelativePath`, and copies genuinely dirty
  /// files (and unknown items such as symlinks) into `<appGroup>/outpost-drive/preserved-dirty/<stagingId>/`.
  public func filterAndStage(
    preservedURL: URL?,
    stateStore: FileProviderStateStore? = nil,
    knownSyncedSHA256ByRelativePath: [String: String] = [:],
    stagingId: String? = nil
  ) throws -> PreservedDirtyFilterResult {
    guard let preservedURL else {
      return PreservedDirtyFilterResult(
        dirtyRelativePaths: [],
        filteredCleanCount: 0,
        stagedDirectoryURL: nil
      )
    }

    let startedScope = securityAccessor.startAccessing(preservedURL)
    defer {
      if startedScope {
        securityAccessor.stopAccessing(preservedURL)
      }
    }

    let fm = FileManager.default
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: preservedURL.path, isDirectory: &isDir) else {
      throw PreservedDirtyFilterError.unreadablePreservedFolder(
        path: preservedURL.path,
        detail: "Preserved folder returned by File Provider does not exist or is inaccessible (securityScopeStarted=\(startedScope))."
      )
    }
    guard isDir.boolValue else {
      throw PreservedDirtyFilterError.unreadablePreservedFolder(
        path: preservedURL.path,
        detail: "Preserved path is not a directory."
      )
    }

    // Explicitly verify top-level directory readability first so `EPERM` never masquerades as empty!
    do {
      _ = try fm.contentsOfDirectory(at: preservedURL, includingPropertiesForKeys: nil, options: [])
    } catch {
      throw PreservedDirtyFilterError.unreadablePreservedFolder(
        path: preservedURL.path,
        detail: "\(error.localizedDescription) (securityScopeStarted=\(startedScope))"
      )
    }

    let syncedLookup = buildSyncedLookup(
      stateStore: stateStore,
      explicitMap: knownSyncedSHA256ByRelativePath
    )
    let pendingMutationPaths = buildPendingMutationPathSet(stateStore: stateStore)

    let allEntries = try collectEntriesStrict(under: preservedURL)
    var dirtyFiles: [(relativePath: String, sourceURL: URL, isSymlink: Bool)] = []
    var cleanCount = 0

    for entry in allEntries {
      if Self.isIgnoredOSJunk(relativePath: entry.relativePath) {
        cleanCount += 1
        continue
      }

      // Preserve unknown items such as symlinks fail-safe rather than dropping them silently.
      if entry.isSymlink {
        dirtyFiles.append((entry.relativePath, entry.sourceURL, true))
        continue
      }

      if Self.isDatalessPlaceholder(at: entry.sourceURL) {
        cleanCount += 1
        continue
      }

      let normalizedRel = Self.normalizeRelativePath(entry.relativePath)
      let fileNameLower = entry.sourceURL.lastPathComponent.lowercased()

      if pendingMutationPaths.contains(normalizedRel) {
        dirtyFiles.append((entry.relativePath, entry.sourceURL, false))
        continue
      }

      let candidateSha = syncedLookup.byRelativePath[normalizedRel]
        ?? syncedLookup.uniqueByFilename[fileNameLower]
      if let expectedSha = candidateSha,
         let actualSha = try? FileProviderByteComparator.sha256Hex(ofFileAt: entry.sourceURL),
         actualSha.lowercased() == expectedSha.lowercased() {
        cleanCount += 1
        continue
      }

      dirtyFiles.append((entry.relativePath, entry.sourceURL, false))
    }

    if dirtyFiles.isEmpty {
      try fm.removeItem(at: preservedURL)
      return PreservedDirtyFilterResult(
        dirtyRelativePaths: [],
        filteredCleanCount: cleanCount,
        stagedDirectoryURL: nil
      )
    }

    let folderName = stagingId ?? Self.makeStagingFolderName(now: clock())
    let stagedRoot = layout.preservedDirtyDirectoryURL.appendingPathComponent(folderName, isDirectory: true)

    do {
      try fm.createDirectory(at: layout.preservedDirtyDirectoryURL, withIntermediateDirectories: true)
      Self.excludeFromBackup(layout.preservedDirtyDirectoryURL)
      try fm.createDirectory(at: stagedRoot, withIntermediateDirectories: true)
      Self.excludeFromBackup(stagedRoot)

      for (relPath, sourceURL, _) in dirtyFiles {
        let destURL = stagedRoot.appendingPathComponent(relPath, isDirectory: false)
        let destParent = destURL.deletingLastPathComponent()
        try fm.createDirectory(at: destParent, withIntermediateDirectories: true)
        Self.excludeFromBackup(destParent)
        if fm.fileExists(atPath: destURL.path) {
          try fm.removeItem(at: destURL)
        }
        try fm.copyItem(at: sourceURL, to: destURL)
        Self.excludeFromBackup(destURL)
      }

      try? fm.removeItem(at: preservedURL)

      return PreservedDirtyFilterResult(
        dirtyRelativePaths: dirtyFiles.map(\.relativePath).sorted(),
        filteredCleanCount: cleanCount,
        stagedDirectoryURL: stagedRoot,
        fallbackBookmarkBase64: nil
      )
    } catch {
      // Fallback: keep dirty files in place (removing clean files inside `preservedURL`) and
      // persist a security-scoped bookmark so no unsent user work is lost.
      try? fm.removeItem(at: stagedRoot)
      let dirtySet = Set(dirtyFiles.map(\.relativePath))
      for entry in allEntries where !dirtySet.contains(entry.relativePath) {
        try? fm.removeItem(at: entry.sourceURL)
      }
      Self.pruneEmptySubdirectories(under: preservedURL)
      let bookmarkBase64 = securityAccessor.createBookmarkData(for: preservedURL)?.base64EncodedString()
      return PreservedDirtyFilterResult(
        dirtyRelativePaths: dirtyFiles.map(\.relativePath).sorted(),
        filteredCleanCount: cleanCount,
        stagedDirectoryURL: preservedURL,
        fallbackBookmarkBase64: bookmarkBase64
      )
    }
  }

  /// Lists all regular/symlink relative paths inside a previously staged dirty folder
  /// (used when a locked account or pending restore folder is inspected during sign-out).
  public func listStagedRelativePaths(
    atPath path: String?,
    bookmarkBase64: String? = nil
  ) throws -> (resolvedURL: URL, relativePaths: [String])? {
    let resolvedURL: URL?
    if let bookmarkBase64,
       let data = Data(base64Encoded: bookmarkBase64),
       let bookmarked = securityAccessor.resolveBookmarkData(data) {
      resolvedURL = bookmarked
    } else if let path, !path.isEmpty {
      resolvedURL = URL(fileURLWithPath: path, isDirectory: true)
    } else {
      resolvedURL = nil
    }
    guard let url = resolvedURL else { return nil }

    let started = securityAccessor.startAccessing(url)
    defer {
      if started {
        securityAccessor.stopAccessing(url)
      }
    }
    let fm = FileManager.default
    guard fm.fileExists(atPath: url.path) else {
      return nil
    }
    let entries = try collectEntriesStrict(under: url)
    let paths = entries
      .filter { !Self.isIgnoredOSJunk(relativePath: $0.relativePath) }
      .map(\.relativePath)
      .sorted()
    return (url, paths)
  }

  /// Merges all preserved dirty files from an earlier preserved folder (`fromPath` /
  /// `bookmarkBase64`) into `destinationDirectoryURL` so a second lock before an earlier
  /// preserved folder is restored never overwrites or orphans earlier unsent work.
  ///
  /// Non-colliding relative paths keep their exact path; colliding files are placed into
  /// a unique batch subfolder (`Previous Unsaved (<timestamp>-<suffix>)/<relPath>`).
  /// Verifies every copied file strictly and removes the earlier folder only after every
  /// file is verified in `destinationDirectoryURL`.
  ///
  /// Returns the combined sorted relative paths present in `destinationDirectoryURL`.
  public func mergePreservedFolder(
    fromPath sourcePath: String?,
    bookmarkBase64 sourceBookmarkBase64: String? = nil,
    into destinationDirectoryURL: URL,
    destinationBookmarkBase64: String? = nil
  ) throws -> [String] {
    guard let listed = try listStagedRelativePaths(
      atPath: sourcePath,
      bookmarkBase64: sourceBookmarkBase64
    ) else {
      let existingDest = try collectEntriesStrict(under: destinationDirectoryURL)
        .filter { !Self.isIgnoredOSJunk(relativePath: $0.relativePath) }
        .map(\.relativePath)
      return existingDest
    }

    let sourceRoot = listed.resolvedURL
    let stdSource = sourceRoot.standardizedFileURL.resolvingSymlinksInPath().path
    let stdDest = destinationDirectoryURL.standardizedFileURL.resolvingSymlinksInPath().path
    if stdSource == stdDest {
      return listed.relativePaths
    }

    if listed.relativePaths.isEmpty {
      try removePreservedFolder(atPath: sourcePath, bookmarkBase64: sourceBookmarkBase64)
      let existingDest = try collectEntriesStrict(under: destinationDirectoryURL)
        .filter { !Self.isIgnoredOSJunk(relativePath: $0.relativePath) }
        .map(\.relativePath)
      return existingDest
    }

    let resolvedDest: URL
    if let destinationBookmarkBase64,
       let data = Data(base64Encoded: destinationBookmarkBase64),
       let bookmarkedDest = securityAccessor.resolveBookmarkData(data) {
      resolvedDest = bookmarkedDest
    } else {
      resolvedDest = destinationDirectoryURL
    }

    let startedSource = securityAccessor.startAccessing(sourceRoot)
    defer {
      if startedSource { securityAccessor.stopAccessing(sourceRoot) }
    }
    let startedDest = securityAccessor.startAccessing(resolvedDest)
    defer {
      if startedDest { securityAccessor.stopAccessing(resolvedDest) }
    }

    let fm = FileManager.default
    let batchFolderName = Self.makeUniqueBatchFolderName(
      under: resolvedDest,
      now: clock()
    )

    for relPath in listed.relativePaths {
      let srcURL = sourceRoot.appendingPathComponent(relPath, isDirectory: false)
      guard Self.entryExistsIncludingSymlink(at: srcURL) else {
        throw PreservedDirtyFilterError.mergeFailed(
          path: srcURL.path,
          detail: "Expected earlier preserved file '\(relPath)' is missing."
        )
      }

      var targetURL = resolvedDest.appendingPathComponent(relPath, isDirectory: false)
      if Self.entryExistsIncludingSymlink(at: targetURL) {
        targetURL = resolvedDest
          .appendingPathComponent(batchFolderName, isDirectory: true)
          .appendingPathComponent(relPath, isDirectory: false)
      }

      do {
        let parentDir = targetURL.deletingLastPathComponent()
        try fm.createDirectory(at: parentDir, withIntermediateDirectories: true)
        Self.excludeFromBackup(parentDir)
        try fm.copyItem(at: srcURL, to: targetURL)
        Self.excludeFromBackup(targetURL)
        try Self.verifyCopiedItem(source: srcURL, destination: targetURL, relativePath: relPath)
      } catch let err as PreservedDirtyFilterError {
        throw err
      } catch {
        throw PreservedDirtyFilterError.mergeFailed(
          path: relPath,
          detail: error.localizedDescription
        )
      }
    }

    // Remove the earlier folder ONLY after every file was copied and verified.
    try removePreservedFolder(atPath: sourcePath, bookmarkBase64: sourceBookmarkBase64)

    return try collectEntriesStrict(under: resolvedDest)
      .filter { !Self.isIgnoredOSJunk(relativePath: $0.relativePath) }
      .map(\.relativePath)
      .sorted()
  }

  /// Copies every preserved dirty file back into `mountpointURL`, preserving relative paths.
  /// On filename collision with an existing file in `mountpointURL`, saves alongside as
  /// `<name> (Restored <YYYY-MM-DD>).<ext>` (never silently clobbering existing files).
  /// Verifies every restored file strictly before returning the restored relative paths.
  /// Does NOT remove the preserved folder itself; callers clear the folder and pointer only
  /// after this succeeds.
  public func restorePreservedFiles(
    fromPath sourcePath: String?,
    bookmarkBase64 sourceBookmarkBase64: String? = nil,
    intoMountpoint mountpointURL: URL
  ) throws -> [String] {
    let fm = FileManager.default
    let startedMount = securityAccessor.startAccessing(mountpointURL)
    defer {
      if startedMount { securityAccessor.stopAccessing(mountpointURL) }
    }

    var isMountDir: ObjCBool = false
    guard fm.fileExists(atPath: mountpointURL.path, isDirectory: &isMountDir),
          isMountDir.boolValue else {
      throw PreservedDirtyRestoreError.mountpointUnavailable(path: mountpointURL.path)
    }

    guard let listed = try listStagedRelativePaths(
      atPath: sourcePath,
      bookmarkBase64: sourceBookmarkBase64
    ) else {
      return []
    }
    if listed.relativePaths.isEmpty {
      return []
    }

    let sourceRoot = listed.resolvedURL
    let startedSource = securityAccessor.startAccessing(sourceRoot)
    defer {
      if startedSource { securityAccessor.stopAccessing(sourceRoot) }
    }

    let dateLabel = Self.formatUTCDateYYYYMMDD(clock())
    var restoredRelativePaths: [String] = []

    for relPath in listed.relativePaths {
      let srcURL = sourceRoot.appendingPathComponent(relPath, isDirectory: false)
      guard Self.entryExistsIncludingSymlink(at: srcURL) else {
        throw PreservedDirtyRestoreError.copyFailed(
          relativePath: relPath,
          detail: "Preserved file is missing at '\(srcURL.path)'."
        )
      }

      let (destRelPath, destURL) = Self.resolveNonClobberingRestoreDestination(
        relativePath: relPath,
        inMountpoint: mountpointURL,
        dateYYYYMMDD: dateLabel
      )

      do {
        try fm.createDirectory(at: destURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.copyItem(at: srcURL, to: destURL)
      } catch {
        throw PreservedDirtyRestoreError.copyFailed(
          relativePath: relPath,
          detail: error.localizedDescription
        )
      }

      do {
        try Self.verifyCopiedItem(source: srcURL, destination: destURL, relativePath: destRelPath)
      } catch {
        throw PreservedDirtyRestoreError.verificationFailed(
          relativePath: destRelPath,
          detail: error.localizedDescription
        )
      }

      restoredRelativePaths.append(destRelPath)
    }

    return restoredRelativePaths
  }

  /// Removes a preserved dirty folder (handling security-scoped bookmark resolution when
  /// the path lies outside the App Group container), throwing if deletion fails on an existing folder.
  public func removePreservedFolder(atPath path: String?, bookmarkBase64: String? = nil) throws {
    let fm = FileManager.default
    var firstError: Error?

    if let bookmarkBase64,
       let data = Data(base64Encoded: bookmarkBase64),
       let resolvedURL = securityAccessor.resolveBookmarkData(data) {
      let started = securityAccessor.startAccessing(resolvedURL)
      defer {
        if started {
          securityAccessor.stopAccessing(resolvedURL)
        }
      }
      if fm.fileExists(atPath: resolvedURL.path) {
        do {
          try fm.removeItem(at: resolvedURL)
        } catch {
          firstError = error
        }
      }
    }

    if let path, !path.isEmpty {
      let url = URL(fileURLWithPath: path)
      let started = securityAccessor.startAccessing(url)
      defer {
        if started {
          securityAccessor.stopAccessing(url)
        }
      }
      if fm.fileExists(atPath: url.path) {
        do {
          try fm.removeItem(at: url)
        } catch {
          if firstError == nil {
            firstError = error
          }
        }
      }
    }

    if let firstError {
      throw PreservedDirtyFilterError.cleanupFailed(
        path: path ?? "<bookmark>",
        detail: firstError.localizedDescription
      )
    }
  }

  /// Removes the entire App Group preserved-dirty root directory.
  public func clearAllStagedDirtyFolders() throws {
    let fm = FileManager.default
    guard fm.fileExists(atPath: layout.preservedDirtyDirectoryURL.path) else {
      return
    }
    do {
      try fm.removeItem(at: layout.preservedDirtyDirectoryURL)
    } catch let error as NSError
      where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError
    {
      return
    }
  }

  // MARK: - Helpers

  private struct CollectedEntry {
    let relativePath: String
    let sourceURL: URL
    let isSymlink: Bool
  }

  private struct SyncedLookup {
    let byRelativePath: [String: String]
    let uniqueByFilename: [String: String]
  }

  private func buildSyncedLookup(
    stateStore: FileProviderStateStore?,
    explicitMap: [String: String]
  ) -> SyncedLookup {
    var byPath: [String: String] = [:]
    var filenameCounts: [String: Int] = [:]
    var filenameToSha: [String: String] = [:]

    if let stateStore {
      let itemCacheURL = stateStore.itemCacheFileURL
      if let data = try? Data(contentsOf: itemCacheURL),
         let cached = try? JSONDecoder().decode([String: CachedDriveItemRecord].self, from: data) {
        for item in cached.values where !item.isFolder {
          guard let sha = item.contentSha256, !sha.isEmpty else { continue }
          if let path = item.path, !path.isEmpty {
            byPath[Self.normalizeRelativePath(path)] = sha
          }
          let reconstructed = Self.reconstructRelativePath(for: item, in: cached)
          byPath[Self.normalizeRelativePath(reconstructed)] = sha

          let lowerName = item.name.lowercased()
          filenameCounts[lowerName, default: 0] += 1
          filenameToSha[lowerName] = sha
        }
      }
    }

    for (path, sha) in explicitMap {
      let norm = Self.normalizeRelativePath(path)
      byPath[norm] = sha
    }

    var uniqueNames: [String: String] = [:]
    for (name, count) in filenameCounts where count == 1 {
      if let sha = filenameToSha[name] {
        uniqueNames[name] = sha
      }
    }
    return SyncedLookup(byRelativePath: byPath, uniqueByFilename: uniqueNames)
  }

  private func buildPendingMutationPathSet(stateStore: FileProviderStateStore?) -> Set<String> {
    guard let stateStore else { return [] }
    let mutations = stateStore.listPendingMutations()
    guard !mutations.isEmpty else { return [] }

    let cached: [String: CachedDriveItemRecord]
    if let data = try? Data(contentsOf: stateStore.itemCacheFileURL),
       let decoded = try? JSONDecoder().decode([String: CachedDriveItemRecord].self, from: data) {
      cached = decoded
    } else {
      cached = [:]
    }

    var paths = Set<String>()
    for mutation in mutations {
      if let item = cached[mutation.itemId] {
        if let p = item.path, !p.isEmpty {
          paths.insert(Self.normalizeRelativePath(p))
        }
        paths.insert(Self.normalizeRelativePath(Self.reconstructRelativePath(for: item, in: cached)))
      }
      if !mutation.name.isEmpty {
        if let parentId = mutation.parentId, let parent = cached[parentId] {
          let parentPath = parent.path ?? Self.reconstructRelativePath(for: parent, in: cached)
          paths.insert(Self.normalizeRelativePath("\(parentPath)/\(mutation.name)"))
        } else {
          paths.insert(Self.normalizeRelativePath(mutation.name))
        }
      }
    }
    return paths
  }

  private static func reconstructRelativePath(
    for item: CachedDriveItemRecord,
    in map: [String: CachedDriveItemRecord]
  ) -> String {
    var segments = [item.name]
    var visited = Set([item.id])
    var currentParent = item.parentId
    while let pid = currentParent, !visited.contains(pid), let parent = map[pid] {
      visited.insert(pid)
      segments.append(parent.name)
      currentParent = parent.parentId
    }
    return segments.reversed().joined(separator: "/")
  }

  /// Recursively enumerates all non-directory entries strictly, throwing on ANY read or
  /// permission error inside any subdirectory so unreadable subtrees never vanish silently.
  private func collectEntriesStrict(under rootURL: URL) throws -> [CollectedEntry] {
    let fm = FileManager.default
    let standardizedRoot = rootURL.standardizedFileURL.resolvingSymlinksInPath()
    let rootComponents = standardizedRoot.pathComponents

    var results: [CollectedEntry] = []
    var queue: [URL] = [standardizedRoot]

    while !queue.isEmpty {
      let currentDir = queue.removeFirst()
      let children: [URL]
      do {
        children = try fm.contentsOfDirectory(
          at: currentDir,
          includingPropertiesForKeys: [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey],
          options: []
        )
      } catch {
        throw PreservedDirtyFilterError.unreadablePreservedFolder(
          path: currentDir.path,
          detail: error.localizedDescription
        )
      }

      for child in children {
        let values: URLResourceValues
        do {
          values = try child.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey])
        } catch {
          throw PreservedDirtyFilterError.unreadablePreservedFolder(
            path: child.path,
            detail: error.localizedDescription
          )
        }

        let isSymlink = values.isSymbolicLink == true
        let isDirectory = values.isDirectory == true && !isSymlink

        if isDirectory {
          queue.append(child)
          continue
        }

        let entryComponents = child.standardizedFileURL.pathComponents
        let resolvedParentComponents = child.deletingLastPathComponent().standardizedFileURL.resolvingSymlinksInPath().pathComponents
        let effectiveComponents = resolvedParentComponents + [child.lastPathComponent]
        let chosenComponents = effectiveComponents.prefix(rootComponents.count).elementsEqual(rootComponents)
          ? effectiveComponents
          : entryComponents
        guard chosenComponents.count > rootComponents.count,
              Array(chosenComponents.prefix(rootComponents.count)) == rootComponents else {
          continue
        }
        let rel = chosenComponents.dropFirst(rootComponents.count).joined(separator: "/")
        results.append(CollectedEntry(relativePath: rel, sourceURL: child, isSymlink: isSymlink))
      }
    }

    return results.sorted { $0.relativePath < $1.relativePath }
  }

  private static func isIgnoredOSJunk(relativePath: String) -> Bool {
    let segments = relativePath.split(separator: "/").map { $0.lowercased() }
    for seg in segments {
      if ignoredFilenames.contains(seg) || seg.hasPrefix("._") {
        return true
      }
    }
    return false
  }

  private static func isDatalessPlaceholder(at url: URL) -> Bool {
    var st = stat()
    let rc = url.withUnsafeFileSystemRepresentation { ptr -> Int32 in
      guard let ptr else { return -1 }
      return lstat(ptr, &st)
    }
    guard rc == 0 else { return false }
    return (st.st_flags & apfsDatalessFlag) != 0
  }

  private static func pruneEmptySubdirectories(under rootURL: URL) {
    let fm = FileManager.default
    guard let enumerator = fm.enumerator(
      at: rootURL,
      includingPropertiesForKeys: [.isDirectoryKey],
      options: []
    ) else {
      return
    }
    var dirs: [URL] = []
    while let entry = enumerator.nextObject() as? URL {
      if (try? entry.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
        dirs.append(entry)
      }
    }
    for dir in dirs.sorted(by: { $0.path.count > $1.path.count }) {
      if let children = try? fm.contentsOfDirectory(atPath: dir.path), children.isEmpty {
        try? fm.removeItem(at: dir)
      }
    }
  }

  private static func normalizeRelativePath(_ raw: String) -> String {
    raw
      .trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
      .lowercased()
  }

  private static func makeStagingFolderName(now: Date) -> String {
    let ts = OutpostISO8601.format(now)
      .replacingOccurrences(of: ":", with: "-")
      .replacingOccurrences(of: ".", with: "-")
    let suffix = UUID().uuidString.lowercased().prefix(8)
    return "dirty-\(ts)-\(suffix)"
  }

  private static func makeUniqueBatchFolderName(under rootURL: URL, now: Date) -> String {
    let ts = OutpostISO8601.format(now)
      .replacingOccurrences(of: ":", with: "-")
      .replacingOccurrences(of: ".", with: "-")
    for _ in 0..<8 {
      let suffix = UUID().uuidString.lowercased().prefix(6)
      let name = "Previous Unsaved (\(ts)-\(suffix))"
      let candidate = rootURL.appendingPathComponent(name, isDirectory: true)
      if !entryExistsIncludingSymlink(at: candidate) {
        return name
      }
    }
    return "Previous Unsaved (\(UUID().uuidString.lowercased()))"
  }

  private static func formatUTCDateYYYYMMDD(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter.string(from: date)
  }

  private static func entryExistsIncludingSymlink(at url: URL) -> Bool {
    var st = stat()
    return url.withUnsafeFileSystemRepresentation { ptr -> Bool in
      guard let ptr else { return false }
      return lstat(ptr, &st) == 0
    }
  }

  /// Resolves a collision-free destination under `mountpointURL`:
  /// - If `<mount>/<relPath>` does not exist, returns `relPath`.
  /// - Otherwise saves alongside as `<dir>/<name> (Restored <YYYY-MM-DD>).<ext>`
  ///   (appending ` 2`, ` 3`, ... if that sibling also exists).
  static func resolveNonClobberingRestoreDestination(
    relativePath: String,
    inMountpoint mountpointURL: URL,
    dateYYYYMMDD: String
  ) -> (relativePath: String, url: URL) {
    let directURL = mountpointURL.appendingPathComponent(relativePath, isDirectory: false)
    if !entryExistsIncludingSymlink(at: directURL) {
      return (relativePath, directURL)
    }

    let nsRel = relativePath as NSString
    let dirPart = nsRel.deletingLastPathComponent
    let fileName = nsRel.lastPathComponent
    let (stem, ext) = splitStemAndExtension(fileName)

    var attempt = 1
    while true {
      let suffix = attempt == 1
        ? " (Restored \(dateYYYYMMDD))"
        : " (Restored \(dateYYYYMMDD)) \(attempt)"
      let candidateName = ext.isEmpty ? "\(stem)\(suffix)" : "\(stem)\(suffix).\(ext)"
      let candidateRel = dirPart.isEmpty ? candidateName : "\(dirPart)/\(candidateName)"
      let candidateURL = mountpointURL.appendingPathComponent(candidateRel, isDirectory: false)
      if !entryExistsIncludingSymlink(at: candidateURL) {
        return (candidateRel, candidateURL)
      }
      attempt += 1
    }
  }

  private static func splitStemAndExtension(_ fileName: String) -> (stem: String, ext: String) {
    // Leading-dot hidden files without another dot (e.g. ".env") have no extension.
    if fileName.hasPrefix(".") {
      let withoutLeadingDot = String(fileName.dropFirst())
      if !withoutLeadingDot.contains(".") {
        return (fileName, "")
      }
    }
    let nsName = fileName as NSString
    let ext = nsName.pathExtension
    guard !ext.isEmpty else {
      return (fileName, "")
    }
    let stem = nsName.deletingPathExtension
    return (stem, ext)
  }

  private static func verifyCopiedItem(
    source: URL,
    destination: URL,
    relativePath: String
  ) throws {
    let fm = FileManager.default
    let srcAttrs = try fm.attributesOfItem(atPath: source.path)
    let dstAttrs = try fm.attributesOfItem(atPath: destination.path)
    let srcType = srcAttrs[.type] as? FileAttributeType
    let dstType = dstAttrs[.type] as? FileAttributeType
    if srcType == .typeSymbolicLink {
      guard dstType == .typeSymbolicLink else {
        throw PreservedDirtyRestoreError.verificationFailed(
          relativePath: relativePath,
          detail: "Destination is not a symbolic link."
        )
      }
      let srcTarget = try fm.destinationOfSymbolicLink(atPath: source.path)
      let dstTarget = try fm.destinationOfSymbolicLink(atPath: destination.path)
      guard srcTarget == dstTarget else {
        throw PreservedDirtyRestoreError.verificationFailed(
          relativePath: relativePath,
          detail: "Symbolic link target mismatch."
        )
      }
      return
    }
    let srcSize = (srcAttrs[.size] as? NSNumber)?.int64Value ?? -1
    let dstSize = (dstAttrs[.size] as? NSNumber)?.int64Value ?? -2
    guard srcSize == dstSize else {
      throw PreservedDirtyRestoreError.verificationFailed(
        relativePath: relativePath,
        detail: "Size mismatch (expected \(srcSize) bytes, got \(dstSize) bytes)."
      )
    }
    let srcSha = try FileProviderByteComparator.sha256Hex(ofFileAt: source)
    let dstSha = try FileProviderByteComparator.sha256Hex(ofFileAt: destination)
    guard srcSha == dstSha else {
      throw PreservedDirtyRestoreError.verificationFailed(
        relativePath: relativePath,
        detail: "Content SHA-256 mismatch after copy."
      )
    }
  }

  private static func excludeFromBackup(_ url: URL) {
    var mutableURL = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
  }
}
