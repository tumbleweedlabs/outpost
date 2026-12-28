import Foundation

public enum OutpostBuildProvenanceConstants {
  public static let nativeGitShaPlistKey = "OutpostNativeGitSha"
  public static let buildChannelPlistKey = "OutpostBuildChannel"
}

public enum OutpostBuildChannel: String, Equatable, Sendable {
  case development
  case dogfood
  case release
}

public struct OutpostNativeBuildProvenance: Equatable, Sendable {
  public let nativeGitSha: String?
  public let buildChannel: OutpostBuildChannel?

  public init(nativeGitSha: String?, buildChannel: OutpostBuildChannel?) {
    self.nativeGitSha = nativeGitSha
    self.buildChannel = buildChannel
  }

  public func toDictionary() -> [String: Any?] {
    [
      "nativeGitSha": nativeGitSha,
      "buildChannel": buildChannel?.rawValue,
    ]
  }
}

public enum OutpostBuildProvenanceCore {
  public static func readFromBundle(_ bundle: Bundle = .main) -> OutpostNativeBuildProvenance {
    read(from: bundle.infoDictionary)
  }

  public static func read(from infoDictionary: [String: Any]?) -> OutpostNativeBuildProvenance {
    let rawSha = infoDictionary?[OutpostBuildProvenanceConstants.nativeGitShaPlistKey] as? String
    let rawChannel = infoDictionary?[OutpostBuildProvenanceConstants.buildChannelPlistKey] as? String
    return OutpostNativeBuildProvenance(
      nativeGitSha: normalizeGitSha(rawSha),
      buildChannel: normalizeBuildChannel(rawChannel)
    )
  }

  public static func normalizeGitSha(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    guard trimmed.count >= 7 && trimmed.count <= 40 else {
      return nil
    }
    let lowered = trimmed.lowercased()
    for scalar in lowered.unicodeScalars {
      let isDigit = scalar.value >= 0x30 && scalar.value <= 0x39
      let isHexLower = scalar.value >= 0x61 && scalar.value <= 0x66
      if !isDigit && !isHexLower {
        return nil
      }
    }
    return lowered
  }

  public static func normalizeBuildChannel(_ raw: String?) -> OutpostBuildChannel? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return OutpostBuildChannel(rawValue: trimmed.lowercased())
  }
}
