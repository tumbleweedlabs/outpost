import Foundation
import OutpostDriveMacCore

/// Pure parsing and formatting helpers for CLI durations, byte counts, and Drive paths
/// (matching Wave 1 `drive/crates/outpost-drive-cli/src/parse.rs`).
public enum OutpostDriveCLIFormatting {
  /// Parses `--expires <duration|rfc3339>` into a UTC RFC 3339 timestamp string.
  ///
  /// Accepts:
  /// - Compact durations: `"30m"`, `"24h"`, `"7d"`, `"2w"`, `"1d12h30m"`, `"90s"`
  /// - Explicit RFC 3339 timestamps: `"2027-06-15T12:00:00Z"`
  public static func parseShareExpires(_ raw: String, now: Date = Date()) throws -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw OutpostDriveCLIError.invalidArgument(
        "--expires value must not be empty (examples: 24h, 7d, 30m, 2027-01-01T00:00:00Z)"
      )
    }

    if isRFC3339Like(trimmed) {
      guard OutpostISO8601.parse(trimmed) != nil else {
        throw OutpostDriveCLIError.invalidArgument(
          "invalid RFC 3339 timestamp for --expires: '\(trimmed)'"
        )
      }
      return trimmed
    }

    let seconds = try parseDurationSeconds(trimmed)
    let targetUnix = Int64(now.timeIntervalSince1970)
    let (sum, overflow) = targetUnix.addingReportingOverflow(Int64(clamping: seconds))
    guard !overflow, seconds <= UInt64(Int64.max) else {
      throw OutpostDriveCLIError.invalidArgument("--expires duration overflows timestamp: '\(raw)'")
    }
    return formatUnixSecondsRFC3339(sum)
  }

  /// Parses a positive duration string composed of `<n><unit>` segments (`s`, `m`, `h`, `d`, `w`).
  public static func parseDurationSeconds(_ raw: String) throws -> UInt64 {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw OutpostDriveCLIError.invalidArgument("duration must not be empty")
    }

    let scalars = Array(trimmed.unicodeScalars)
    var index = 0
    var total: UInt64 = 0

    while index < scalars.count {
      let numStart = index
      while index < scalars.count, scalars[index].value >= 0x30, scalars[index].value <= 0x39 {
        index += 1
      }
      guard index > numStart else {
        throw OutpostDriveCLIError.invalidArgument(
          "invalid duration '\(raw)': expected segments like 30m, 24h, 7d, 2w"
        )
      }
      let numStr = String(String.UnicodeScalarView(scalars[numStart..<index]))
      guard let value = UInt64(numStr) else {
        throw OutpostDriveCLIError.invalidArgument("duration value too large in '\(raw)'")
      }

      let unitStart = index
      while index < scalars.count,
            (scalars[index].value >= 0x41 && scalars[index].value <= 0x5A) ||
            (scalars[index].value >= 0x61 && scalars[index].value <= 0x7A) {
        index += 1
      }
      let unit = String(String.UnicodeScalarView(scalars[unitStart..<index])).lowercased()
      let multiplier: UInt64
      switch unit {
      case "s", "sec", "secs":
        multiplier = 1
      case "m", "min", "mins":
        multiplier = 60
      case "h", "hr", "hrs":
        multiplier = 3_600
      case "d", "day", "days":
        multiplier = 86_400
      case "w", "wk", "wks":
        multiplier = 7 * 86_400
      case "":
        throw OutpostDriveCLIError.invalidArgument(
          "missing duration unit in '\(raw)' (use s, m, h, d, or w)"
        )
      default:
        throw OutpostDriveCLIError.invalidArgument(
          "unknown duration unit '\(unit)' in '\(raw)' (use s, m, h, d, or w)"
        )
      }

      let (part, mulOverflow) = value.multipliedReportingOverflow(by: multiplier)
      guard !mulOverflow else {
        throw OutpostDriveCLIError.invalidArgument("duration overflow in '\(raw)'")
      }
      let (nextTotal, addOverflow) = total.addingReportingOverflow(part)
      guard !addOverflow else {
        throw OutpostDriveCLIError.invalidArgument("duration overflow in '\(raw)'")
      }
      total = nextTotal
    }

    guard total > 0 else {
      throw OutpostDriveCLIError.invalidArgument("duration must be greater than zero: '\(raw)'")
    }
    return total
  }

  public static func formatUnixSecondsRFC3339(_ unixSeconds: Int64) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    return formatter.string(from: Date(timeIntervalSince1970: TimeInterval(unixSeconds)))
  }

  /// Formats a byte count into a calm, readable binary unit string (`B`, `KiB`, `MiB`, `GiB`, `TiB`).
  public static func formatBytes(_ bytes: Int64) -> String {
    let nonNegative = max(0, bytes)
    let kib = 1024.0
    let mib = kib * 1024.0
    let gib = mib * 1024.0
    let tib = gib * 1024.0

    let value = Double(nonNegative)
    if nonNegative < 1024 {
      return "\(nonNegative) B"
    } else if value < mib {
      return String(format: "%.1f KiB", value / kib)
    } else if value < gib {
      return String(format: "%.1f MiB", value / mib)
    } else if value < tib {
      return String(format: "%.2f GiB", value / gib)
    } else {
      return String(format: "%.2f TiB", value / tib)
    }
  }

  /// Normalizes `.` and `..` path components lexically without touching the filesystem.
  public static func normalizeLexicalPath(_ raw: String) -> String {
    let isAbsolute = raw.hasPrefix("/")
    let parts = raw.split(separator: "/", omittingEmptySubsequences: true)
    var stack: [Substring] = []
    for part in parts {
      if part == "." {
        continue
      } else if part == ".." {
        if let last = stack.last, last != ".." {
          stack.removeLast()
        } else if !isAbsolute {
          stack.append("..")
        }
      } else {
        stack.append(part)
      }
    }
    if isAbsolute {
      return "/" + stack.joined(separator: "/")
    }
    return stack.isEmpty ? "." : stack.joined(separator: "/")
  }

  /// Converts a potentially relative filesystem path into an absolute, lexically normalized URL
  /// anchored to `cwd` (expanding a leading `~` when present).
  public static func absolutizePath(
    _ raw: String,
    cwd: String = FileManager.default.currentDirectoryPath,
    homeDirectory: String = FileManager.default.homeDirectoryForCurrentUser.path
  ) -> URL {
    let expanded: String
    if raw == "~" {
      expanded = homeDirectory
    } else if raw.hasPrefix("~/") {
      expanded = homeDirectory + String(raw.dropFirst())
    } else {
      expanded = raw
    }

    let combined: String
    if expanded.hasPrefix("/") {
      combined = expanded
    } else {
      let cleanCWD = cwd.hasSuffix("/") ? String(cwd.dropLast()) : cwd
      combined = "\(cleanCWD)/\(expanded)"
    }
    return URL(fileURLWithPath: normalizeLexicalPath(combined))
  }

  /// Resolves a CLI Drive path argument against `cwd` and the resolved `mountpoint`:
  /// - Absolute paths are lexically normalized and mapped across symlinked mountpoints.
  /// - Relative paths invoked from inside `mountpoint` resolve relative to `cwd` under `mountpoint`.
  /// - Relative paths invoked from outside `mountpoint` are treated as Drive-relative paths.
  public static func resolveDrivePath(
    _ raw: String,
    cwd: String?,
    mountpoint: String?
  ) -> String {
    guard !raw.isEmpty else { return raw }

    let normMount = mountpoint.map { normalizeLexicalPath($0) }
    let canonMount = normMount.map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().path }

    if raw.hasPrefix("/") {
      let normRaw = normalizeLexicalPath(raw)
      if let normMount, isSameOrDescendant(normRaw, of: normMount) {
        return normRaw
      }
      if let normMount, let canonMount {
        if let rel = stripPrefix(normRaw, base: canonMount) {
          return rel.isEmpty ? normMount : "\(normMount)/\(rel)"
        }
        let canonRaw = URL(fileURLWithPath: normRaw).resolvingSymlinksInPath().path
        if let rel = stripPrefix(canonRaw, base: canonMount) {
          return rel.isEmpty ? normMount : "\(normMount)/\(rel)"
        }
      }
      return normRaw
    }

    if let cwd, let normMount {
      let normCWD = normalizeLexicalPath(cwd)
      if isSameOrDescendant(normCWD, of: normMount) {
        return normalizeLexicalPath("\(normCWD)/\(raw)")
      }
      if let canonMount {
        let canonCWD = URL(fileURLWithPath: normCWD).resolvingSymlinksInPath().path
        if let relCWD = stripPrefix(canonCWD, base: canonMount) {
          let base = relCWD.isEmpty ? normMount : "\(normMount)/\(relCWD)"
          return normalizeLexicalPath("\(base)/\(raw)")
        }
      }
    }

    return normalizeLexicalPath(raw)
  }

  /// Validates that a backup export directory is outside the Drive mountpoint, outside
  /// the App Group container, and outside any staged/preserved dirty-file folder (so a
  /// backup can never be wiped alongside account state or written back into the virtual drive).
  public static func validateExportDirectory(
    _ destinationURL: URL,
    mountpoint: String?,
    appGroupContainerURL: URL,
    additionalForbiddenPaths: [String] = []
  ) throws -> URL {
    let normalized = URL(
      fileURLWithPath: normalizeLexicalPath(destinationURL.path),
      isDirectory: true
    )
    let fm = FileManager.default
    if let attrs = try? fm.attributesOfItem(atPath: normalized.path) {
      let fileType = attrs[.type] as? FileAttributeType
      if fileType == .typeSymbolicLink {
        throw OutpostDriveCLIError.invalidArgument(
          "export backup path must not be a symlink: \(normalized.path)"
        )
      }
      if fileType != .typeDirectory {
        throw OutpostDriveCLIError.invalidArgument(
          "export backup path exists and is not a directory: \(normalized.path)"
        )
      }
    }

    let resolvedDest = resolveWithCanonicalAncestor(normalized.path)
    var forbidden: [(label: String, path: String)] = [
      ("Outpost Drive App Group container", appGroupContainerURL.path),
    ]
    if let mountpoint, !mountpoint.isEmpty {
      forbidden.append(("Outpost Drive mountpoint", mountpoint))
    }
    for extra in additionalForbiddenPaths where !extra.isEmpty {
      forbidden.append(("staged Outpost Drive backup directory", extra))
    }

    for (label, base) in forbidden {
      let normBase = normalizeLexicalPath(base)
      let resBase = resolveWithCanonicalAncestor(normBase)
      if isSameOrDescendant(normalized.path, of: normBase, caseInsensitive: true) ||
         isSameOrDescendant(resolvedDest, of: resBase, caseInsensitive: true) {
        throw OutpostDriveCLIError.invalidArgument(
          "export backup path \(normalized.path) must not be inside the \(label) (\(base))"
        )
      }
    }

    return normalized
  }

  private static func isRFC3339Like(_ s: String) -> Bool {
    let bytes = Array(s.utf8)
    guard bytes.count >= 20,
          bytes[4] == 0x2D, // '-'
          bytes[7] == 0x2D, // '-'
          bytes[10] == 0x54 || bytes[10] == 0x74, // 'T' or 't'
          bytes[13] == 0x3A, // ':'
          bytes[16] == 0x3A // ':'
    else {
      return false
    }
    return s.hasSuffix("Z") || s.hasSuffix("z") || s.contains("+") || bytes[19...].contains(0x2D)
  }

  private static func isSameOrDescendant(
    _ path: String,
    of base: String,
    caseInsensitive: Bool = false
  ) -> Bool {
    let p = caseInsensitive ? path.lowercased() : path
    let b = caseInsensitive ? base.lowercased() : base
    if p == b { return true }
    if b == "/" { return p.hasPrefix("/") }
    return p.hasPrefix(b + "/")
  }

  private static func stripPrefix(_ path: String, base: String) -> String? {
    if path == base { return "" }
    if base == "/" {
      return path.hasPrefix("/") ? String(path.dropFirst()) : nil
    }
    if path.hasPrefix(base + "/") {
      return String(path.dropFirst(base.count + 1))
    }
    return nil
  }

  private static func resolveWithCanonicalAncestor(_ path: String) -> String {
    let fm = FileManager.default
    var current = URL(fileURLWithPath: path)
    var tail: [String] = []
    while true {
      if fm.fileExists(atPath: current.path) {
        var resolved = current.resolvingSymlinksInPath()
        for seg in tail.reversed() {
          resolved.appendPathComponent(seg)
        }
        return normalizeLexicalPath(resolved.path)
      }
      let parent = current.deletingLastPathComponent()
      if parent.path == current.path {
        break
      }
      tail.append(current.lastPathComponent)
      current = parent
    }
    return normalizeLexicalPath(path)
  }
}
