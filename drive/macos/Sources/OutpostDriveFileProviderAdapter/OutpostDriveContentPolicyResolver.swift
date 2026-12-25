import FileProvider
import Foundation
import OutpostDriveMacCore
import OutpostFileProviderCore

/// Resolves macOS 15+ `NSFileProviderContentPolicy` from the frozen App Group
/// `Available Offline` marks store:
/// - Root container -> `.downloadLazily`
/// - Explicitly marked file or folder -> `.downloadEagerlyAndKeepDownloaded`
/// - Unmarked child -> `.inherited` (so folder marks apply recursively to existing
///   and newly added descendants automatically via `fileproviderd`)
public final class OutpostDriveContentPolicyResolver: Sendable {
  public let marksStore: AvailableOfflineMarksStore?

  public init(marksStore: AvailableOfflineMarksStore?) {
    self.marksStore = marksStore
  }

  public func snapshotMarkedItemIDs(
    forAccount account: OutpostDriveAccountKey? = nil
  ) -> Set<String> {
    guard let doc = marksStore?.load(forAccount: account) else {
      return []
    }
    return Set(doc.marks.keys)
  }

  public func contentPolicy(
    forItemIdentifier itemIdentifier: String,
    markedItemIDs: Set<String>
  ) -> NSFileProviderContentPolicy {
    if itemIdentifier == FileProviderConstants.rootIdentifier {
      return .downloadLazily
    }
    if markedItemIDs.contains(itemIdentifier) {
      return .downloadEagerlyAndKeepDownloaded
    }
    return .inherited
  }

  public func contentPolicy(
    forItemIdentifier itemIdentifier: String,
    forAccount account: OutpostDriveAccountKey? = nil
  ) -> NSFileProviderContentPolicy {
    if itemIdentifier == FileProviderConstants.rootIdentifier {
      return .downloadLazily
    }
    if marksStore?.isMarked(itemId: itemIdentifier, forAccount: account) == true {
      return .downloadEagerlyAndKeepDownloaded
    }
    return .inherited
  }
}
