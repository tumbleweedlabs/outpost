import Foundation

/// Configures Apple's `NSFileProviderExtensionNonMaterializingProcessNames` in the
/// extension's `UserDefaults` so macOS background indexers, Quick Look thumbnailers,
/// backup daemons, and media analyzers never trigger automatic POSIX materialization
/// of dataless Drive files.
public enum OutpostDriveIndexerGuards {
  public static let userDefaultsKey = "NSFileProviderExtensionNonMaterializingProcessNames"

  /// Exact, case-sensitive executable filenames disallowed from triggering automatic
  /// POSIX / file-coordination materialization in the Outpost Drive domain.
  public static let defaultNonMaterializingProcessNames: [String] = [
    "mds",
    "mds_stores",
    "mdworker",
    "mdworker_shared",
    "corespotlightd",
    "QuickLookSatellite",
    "quicklookd",
    "com.apple.quicklook.ThumbnailsAgent",
    "backupd",
    "backupd-helper",
    "mediaanalysisd",
    "photoanalysisd",
  ]

  @discardableResult
  public static func configureNonMaterializingProcessNames(
    in userDefaults: UserDefaults = .standard,
    additionalProcessNames: [String] = []
  ) -> [String] {
    let existing = userDefaults.stringArray(forKey: userDefaultsKey) ?? []
    var seen = Set<String>()
    var merged: [String] = []
    for name in defaultNonMaterializingProcessNames + additionalProcessNames + existing {
      let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
      merged.append(trimmed)
    }
    userDefaults.set(merged, forKey: userDefaultsKey)
    return merged
  }
}
