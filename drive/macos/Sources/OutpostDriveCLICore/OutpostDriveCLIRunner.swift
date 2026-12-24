import Foundation
import OutpostDriveMacCore

/// Entrypoint runner for the `outpost-drive` macOS CLI (full verb & `--json` parity
/// implemented in #1356).
public enum OutpostDriveCLIRunner {
  public static func versionString(bundle: Bundle = .main) -> String {
    let version = (bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
      .flatMap { $0.isEmpty ? nil : $0 } ?? "0.1.0"
    return "outpost-drive \(version) (macOS)"
  }

  public static func run(arguments: [String], bundle: Bundle = .main) -> Int32 {
    guard let first = arguments.first else {
      fputs("Usage: outpost-drive [--version | --help]\n", stderr)
      return 2
    }
    switch first {
    case "--version", "-V":
      print(versionString(bundle: bundle))
      return 0
    case "--help", "-h":
      print("Usage: outpost-drive [--version | --help]")
      return 0
    default:
      fputs("outpost-drive: unknown command '\(first)' (full CLI commands land in #1356)\n", stderr)
      return 2
    }
  }
}
