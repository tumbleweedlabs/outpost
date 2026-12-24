import Foundation
import OutpostDriveMacCore

public enum ConflictOpenSide: String, Codable, Equatable, Sendable {
  case mine
  case server
}

public enum ConflictResolveTarget: Equatable, Sendable {
  case id(String)
  case all
}

public struct ShareCreateOptions: Equatable, Sendable {
  public let path: String
  public let expires: String?
  public let password: Bool
  public let passwordStdin: Bool
  public let label: String?
  public let copy: Bool

  public init(
    path: String,
    expires: String? = nil,
    password: Bool = false,
    passwordStdin: Bool = false,
    label: String? = nil,
    copy: Bool = false
  ) {
    self.path = path
    self.expires = expires
    self.password = password
    self.passwordStdin = passwordStdin
    self.label = label
    self.copy = copy
  }
}

public struct LoginCommandOptions: Equatable, Sendable {
  public let server: String?
  public let caCertPath: String?
  public let noBrowser: Bool
  public let callbackURLStdin: Bool
  public let userId: String?
  public let deviceName: String?
  public let ipv6: Bool
  public let timeoutSecs: Int

  public init(
    server: String? = nil,
    caCertPath: String? = nil,
    noBrowser: Bool = false,
    callbackURLStdin: Bool = false,
    userId: String? = nil,
    deviceName: String? = nil,
    ipv6: Bool = false,
    timeoutSecs: Int = 300
  ) {
    self.server = server
    self.caCertPath = caCertPath
    self.noBrowser = noBrowser
    self.callbackURLStdin = callbackURLStdin
    self.userId = userId
    self.deviceName = deviceName
    self.ipv6 = ipv6
    self.timeoutSecs = timeoutSecs
  }
}

public struct LogoutCommandOptions: Equatable, Sendable {
  public let exportUnsavedDir: String?
  public let useDefaultExportDir: Bool
  public let discard: Bool

  public init(
    exportUnsavedDir: String? = nil,
    useDefaultExportDir: Bool = false,
    discard: Bool = false
  ) {
    self.exportUnsavedDir = exportUnsavedDir
    self.useDefaultExportDir = useDefaultExportDir
    self.discard = discard
  }

  public var wantsExport: Bool {
    exportUnsavedDir != nil || useDefaultExportDir
  }
}

public enum OutpostDriveCLICommand: Equatable, Sendable {
  case version
  case help(topic: String?)
  case status(watch: Bool)
  case cacheStatus
  case offlineList
  case offlineMark(paths: [String])
  case freeUpSpace(paths: [String])
  case syncNow(path: String?)
  case syncPause
  case syncResume
  case conflictsList
  case conflictsShow(id: String)
  case conflictsOpen(id: String, side: ConflictOpenSide)
  case conflictsResolve(target: ConflictResolveTarget, action: DriveUnifiedResolutionAction)
  case shareCreate(ShareCreateOptions)
  case shareList(archived: Bool)
  case shareRevoke(id: String)
  case login(LoginCommandOptions)
  case logout(LogoutCommandOptions)
  case openUI(tab: OpenUITab)
  case diagnostics
}

public struct ParsedOutpostDriveCLI: Equatable, Sendable {
  public let json: Bool
  public let command: OutpostDriveCLICommand

  public init(json: Bool, command: OutpostDriveCLICommand) {
    self.json = json
    self.command = command
  }
}

/// Pure, zero-dependency parser for the full macOS `outpost-drive` CLI grammar
/// (100% Wave 1 verb/flag parity for macOS-applicable commands).
public enum OutpostDriveCLIParser {
  public static func parse(_ arguments: [String]) throws -> ParsedOutpostDriveCLI {
    var json = false
    var remaining: [String] = []
    var sawDoubleDash = false

    for arg in arguments {
      if !sawDoubleDash && arg == "--" {
        sawDoubleDash = true
        remaining.append(arg)
        continue
      }
      if !sawDoubleDash && arg == "--json" {
        json = true
        continue
      }
      remaining.append(arg)
    }

    guard let first = remaining.first else {
      throw OutpostDriveCLIError.invalidArgument(
        "missing command. Run 'outpost-drive --help' for usage."
      )
    }

    if first == "--version" || first == "-V" {
      guard remaining.count == 1 else {
        throw OutpostDriveCLIError.invalidArgument("unexpected arguments after \(first)")
      }
      return ParsedOutpostDriveCLI(json: json, command: .version)
    }

    if first == "--help" || first == "-h" || first == "help" {
      let topic = remaining.dropFirst().first
      return ParsedOutpostDriveCLI(json: json, command: .help(topic: topic))
    }

    let rest = Array(remaining.dropFirst())
    if hasHelpFlagBeforeDoubleDash(rest) {
      return ParsedOutpostDriveCLI(json: json, command: .help(topic: first))
    }

    let command: OutpostDriveCLICommand
    switch first {
    case "status":
      command = try parseStatus(rest)
    case "cache":
      command = try parseCache(rest)
    case "offline":
      command = try parseOffline(rest)
    case "free-up-space":
      command = try parseFreeUpSpace(rest)
    case "sync":
      command = try parseSync(rest)
    case "conflicts":
      command = try parseConflicts(rest)
    case "share":
      command = try parseShare(rest)
    case "login":
      command = try parseLogin(rest)
    case "logout":
      command = try parseLogout(rest)
    case "open-ui":
      command = try parseOpenUI(rest)
    case "diagnostics":
      command = try parseDiagnostics(rest)
    default:
      throw OutpostDriveCLIError.invalidArgument(
        "unknown command '\(first)'. Run 'outpost-drive --help' for available commands."
      )
    }

    return ParsedOutpostDriveCLI(json: json, command: command)
  }

  // MARK: - Subcommand Parsers

  private static func parseStatus(_ args: [String]) throws -> OutpostDriveCLICommand {
    var watch = false
    for arg in args {
      switch arg {
      case "--watch":
        watch = true
      default:
        throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for 'status'")
      }
    }
    return .status(watch: watch)
  }

  private static func parseCache(_ args: [String]) throws -> OutpostDriveCLICommand {
    guard let sub = args.first else {
      throw OutpostDriveCLIError.invalidArgument("missing subcommand for 'cache' (expected: status)")
    }
    let rest = Array(args.dropFirst())
    switch sub {
    case "status":
      guard rest.isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("unexpected arguments for 'cache status': \(rest.joined(separator: " "))")
      }
      return .cacheStatus
    case "limit":
      throw OutpostDriveCLIError.invalidArgument(
        "'cache limit' is not applicable on macOS because Apple File Provider manages APFS eviction automatically; use 'outpost-drive free-up-space' instead."
      )
    default:
      throw OutpostDriveCLIError.invalidArgument("unknown subcommand '\(sub)' for 'cache' (expected: status)")
    }
  }

  private static func parseOffline(_ args: [String]) throws -> OutpostDriveCLICommand {
    guard let first = args.first else {
      throw OutpostDriveCLIError.invalidArgument(
        "specify one or more paths ('outpost-drive offline <path...>') or 'outpost-drive offline list'"
      )
    }
    if first == "list" {
      guard args.count == 1 else {
        throw OutpostDriveCLIError.invalidArgument(
          "'offline list' does not accept path arguments; pass either 'offline list' or 'offline <path...>'"
        )
      }
      return .offlineList
    }
    let paths = try collectPositionalPaths(args, commandName: "offline")
    guard !paths.isEmpty else {
      throw OutpostDriveCLIError.invalidArgument(
        "specify one or more paths ('outpost-drive offline <path...>') or 'outpost-drive offline list'"
      )
    }
    return .offlineMark(paths: paths)
  }

  private static func parseFreeUpSpace(_ args: [String]) throws -> OutpostDriveCLICommand {
    let paths = try collectPositionalPaths(args, commandName: "free-up-space")
    return .freeUpSpace(paths: paths)
  }

  private static func parseSync(_ args: [String]) throws -> OutpostDriveCLICommand {
    guard let sub = args.first else {
      throw OutpostDriveCLIError.invalidArgument("missing subcommand for 'sync' (expected: now, pause, resume)")
    }
    let rest = Array(args.dropFirst())
    switch sub {
    case "pause":
      guard rest.isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("unexpected arguments for 'sync pause'")
      }
      return .syncPause
    case "resume":
      guard rest.isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("unexpected arguments for 'sync resume'")
      }
      return .syncResume
    case "now":
      let paths = try collectPositionalPaths(rest, commandName: "sync now")
      guard paths.count <= 1 else {
        throw OutpostDriveCLIError.invalidArgument("'sync now' accepts at most one optional [path]")
      }
      return .syncNow(path: paths.first)
    default:
      throw OutpostDriveCLIError.invalidArgument("unknown subcommand '\(sub)' for 'sync' (expected: now, pause, resume)")
    }
  }

  private static func parseConflicts(_ args: [String]) throws -> OutpostDriveCLICommand {
    guard let sub = args.first else {
      throw OutpostDriveCLIError.invalidArgument(
        "missing subcommand for 'conflicts' (expected: list, show, open, resolve)"
      )
    }
    let rest = Array(args.dropFirst())
    switch sub {
    case "list":
      guard rest.isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("unexpected arguments for 'conflicts list'")
      }
      return .conflictsList

    case "show":
      let positionals = try collectPositionalPaths(rest, commandName: "conflicts show")
      guard positionals.count == 1, !positionals[0].isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("usage: outpost-drive conflicts show <id>")
      }
      return .conflictsShow(id: positionals[0])

    case "open":
      var id: String?
      var side: ConflictOpenSide?
      var sawDoubleDash = false
      for arg in rest {
        if !sawDoubleDash && arg == "--" {
          sawDoubleDash = true
          continue
        }
        if !sawDoubleDash && arg.hasPrefix("-") {
          switch arg {
          case "--mine":
            guard side == nil || side == .mine else {
              throw OutpostDriveCLIError.invalidArgument("cannot specify both --mine and --server")
            }
            side = .mine
          case "--server":
            guard side == nil || side == .server else {
              throw OutpostDriveCLIError.invalidArgument("cannot specify both --mine and --server")
            }
            side = .server
          default:
            throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for 'conflicts open'")
          }
        } else {
          guard id == nil else {
            throw OutpostDriveCLIError.invalidArgument("unexpected extra argument '\(arg)' for 'conflicts open'")
          }
          id = arg
        }
      }
      guard let conflictId = id, !conflictId.isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("usage: outpost-drive conflicts open <id> --mine|--server")
      }
      guard let chosenSide = side else {
        throw OutpostDriveCLIError.invalidArgument("specify either --mine or --server for 'conflicts open'")
      }
      return .conflictsOpen(id: conflictId, side: chosenSide)

    case "resolve":
      var id: String?
      var all = false
      var action: DriveUnifiedResolutionAction?
      var sawDoubleDash = false

      func setAction(_ next: DriveUnifiedResolutionAction) throws {
        guard action == nil else {
          throw OutpostDriveCLIError.invalidArgument(
            "specify only one resolution strategy (--keep-mine, --keep-server, --keep-both, --confirm-trash, or --keep-file)"
          )
        }
        action = next
      }

      for arg in rest {
        if !sawDoubleDash && arg == "--" {
          sawDoubleDash = true
          continue
        }
        if !sawDoubleDash && arg.hasPrefix("-") {
          switch arg {
          case "--all":
            all = true
          case "--keep-mine":
            try setAction(.keepMine)
          case "--keep-server":
            try setAction(.keepServer)
          case "--keep-both":
            try setAction(.keepBoth)
          case "--confirm-trash":
            try setAction(.confirmTrashAndRevokeShares)
          case "--keep-file":
            try setAction(.keepFile)
          default:
            throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for 'conflicts resolve'")
          }
        } else {
          guard id == nil else {
            throw OutpostDriveCLIError.invalidArgument("unexpected extra argument '\(arg)' for 'conflicts resolve'")
          }
          id = arg
        }
      }

      if all && id != nil {
        throw OutpostDriveCLIError.invalidArgument("cannot pass both a conflict <id> and --all")
      }
      let target: ConflictResolveTarget
      if all {
        target = .all
      } else if let conflictId = id, !conflictId.isEmpty {
        target = .id(conflictId)
      } else {
        throw OutpostDriveCLIError.invalidArgument("specify a conflict <id> or --all")
      }

      guard let chosenAction = action else {
        throw OutpostDriveCLIError.invalidArgument(
          "specify one of --keep-mine, --keep-server, --keep-both, --confirm-trash, or --keep-file"
        )
      }
      return .conflictsResolve(target: target, action: chosenAction)

    default:
      throw OutpostDriveCLIError.invalidArgument(
        "unknown subcommand '\(sub)' for 'conflicts' (expected: list, show, open, resolve)"
      )
    }
  }

  private static func parseShare(_ args: [String]) throws -> OutpostDriveCLICommand {
    guard let sub = args.first else {
      throw OutpostDriveCLIError.invalidArgument(
        "missing subcommand for 'share' (expected: create, list, revoke)"
      )
    }
    let rest = Array(args.dropFirst())
    switch sub {
    case "list":
      var archived = false
      for arg in rest {
        switch arg {
        case "--archived":
          archived = true
        default:
          throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for 'share list'")
        }
      }
      return .shareList(archived: archived)

    case "revoke":
      let positionals = try collectPositionalPaths(rest, commandName: "share revoke")
      guard positionals.count == 1, !positionals[0].isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("usage: outpost-drive share revoke <id>")
      }
      return .shareRevoke(id: positionals[0])

    case "create":
      var path: String?
      var expires: String?
      var password = false
      var passwordStdin = false
      var label: String?
      var copy = false
      var sawDoubleDash = false
      var index = 0

      while index < rest.count {
        let arg = rest[index]
        if !sawDoubleDash && arg == "--" {
          sawDoubleDash = true
          index += 1
          continue
        }
        if !sawDoubleDash && arg.hasPrefix("-") {
          if let (name, inlineVal) = splitLongOption(arg) {
            switch name {
            case "--expires":
              expires = try takeOptionValue(name, inline: inlineVal, args: rest, index: &index)
            case "--label":
              label = try takeOptionValue(name, inline: inlineVal, args: rest, index: &index)
            case "--password":
              guard inlineVal == nil else {
                throw OutpostDriveCLIError.invalidArgument("--password does not take a value (use interactive prompt or --password-stdin)")
              }
              password = true
            case "--password-stdin":
              guard inlineVal == nil else {
                throw OutpostDriveCLIError.invalidArgument("--password-stdin does not take a value")
              }
              passwordStdin = true
            case "--copy":
              guard inlineVal == nil else {
                throw OutpostDriveCLIError.invalidArgument("--copy does not take a value")
              }
              copy = true
            default:
              throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for 'share create'")
            }
          } else {
            throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for 'share create'")
          }
        } else {
          guard path == nil else {
            throw OutpostDriveCLIError.invalidArgument("unexpected extra argument '\(arg)' for 'share create'")
          }
          path = arg
        }
        index += 1
      }

      guard let targetPath = path, !targetPath.isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("usage: outpost-drive share create <path> [options]")
      }
      return .shareCreate(
        ShareCreateOptions(
          path: targetPath,
          expires: expires,
          password: password,
          passwordStdin: passwordStdin,
          label: label,
          copy: copy
        )
      )

    default:
      throw OutpostDriveCLIError.invalidArgument(
        "unknown subcommand '\(sub)' for 'share' (expected: create, list, revoke)"
      )
    }
  }

  private static func parseLogin(_ args: [String]) throws -> OutpostDriveCLICommand {
    var server: String?
    var caCertPath: String?
    var noBrowser = false
    var callbackURLStdin = false
    var userId: String?
    var deviceName: String?
    var ipv6 = false
    var timeoutSecs = 300

    var index = 0
    while index < args.count {
      let arg = args[index]
      guard let (name, inlineVal) = splitLongOption(arg) else {
        throw OutpostDriveCLIError.invalidArgument("unexpected argument '\(arg)' for 'login'")
      }
      switch name {
      case "--server":
        server = try takeOptionValue(name, inline: inlineVal, args: args, index: &index)
      case "--ca-cert":
        caCertPath = try takeOptionValue(name, inline: inlineVal, args: args, index: &index)
      case "--no-browser":
        guard inlineVal == nil else {
          throw OutpostDriveCLIError.invalidArgument("--no-browser does not take a value")
        }
        noBrowser = true
      case "--callback-url-stdin":
        guard inlineVal == nil else {
          throw OutpostDriveCLIError.invalidArgument("--callback-url-stdin does not take a value")
        }
        callbackURLStdin = true
      case "--user-id":
        userId = try takeOptionValue(name, inline: inlineVal, args: args, index: &index)
      case "--device-name":
        deviceName = try takeOptionValue(name, inline: inlineVal, args: args, index: &index)
      case "--ipv6":
        guard inlineVal == nil else {
          throw OutpostDriveCLIError.invalidArgument("--ipv6 does not take a value")
        }
        ipv6 = true
      case "--timeout-secs":
        let raw = try takeOptionValue(name, inline: inlineVal, args: args, index: &index)
        guard let parsed = Int(raw), parsed > 0 else {
          throw OutpostDriveCLIError.invalidArgument(
            "--timeout-secs must be a positive integer, got '\(raw)'"
          )
        }
        timeoutSecs = parsed
      default:
        throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for 'login'")
      }
      index += 1
    }

    return .login(
      LoginCommandOptions(
        server: server,
        caCertPath: caCertPath,
        noBrowser: noBrowser,
        callbackURLStdin: callbackURLStdin,
        userId: userId,
        deviceName: deviceName,
        ipv6: ipv6,
        timeoutSecs: timeoutSecs
      )
    )
  }

  private static func parseLogout(_ args: [String]) throws -> OutpostDriveCLICommand {
    var exportDir: String?
    var useDefaultExportDir = false
    var discard = false

    var index = 0
    while index < args.count {
      let arg = args[index]
      guard let (name, inlineVal) = splitLongOption(arg) else {
        throw OutpostDriveCLIError.invalidArgument("unexpected argument '\(arg)' for 'logout'")
      }
      switch name {
      case "--export-unsaved":
        if let inlineVal {
          if inlineVal.isEmpty {
            useDefaultExportDir = true
          } else {
            exportDir = inlineVal
          }
        } else if index + 1 < args.count, !args[index + 1].hasPrefix("-") {
          index += 1
          let nextVal = args[index]
          if nextVal.isEmpty {
            useDefaultExportDir = true
          } else {
            exportDir = nextVal
          }
        } else {
          useDefaultExportDir = true
        }
      case "--discard":
        guard inlineVal == nil else {
          throw OutpostDriveCLIError.invalidArgument("--discard does not take a value")
        }
        discard = true
      default:
        throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for 'logout'")
      }
      index += 1
    }

    if (exportDir != nil || useDefaultExportDir) && discard {
      throw OutpostDriveCLIError.invalidArgument("cannot specify both --export-unsaved and --discard")
    }

    return .logout(
      LogoutCommandOptions(
        exportUnsavedDir: exportDir,
        useDefaultExportDir: useDefaultExportDir,
        discard: discard
      )
    )
  }

  private static func parseOpenUI(_ args: [String]) throws -> OutpostDriveCLICommand {
    var tab: OpenUITab = .status
    var index = 0
    while index < args.count {
      let arg = args[index]
      guard let (name, inlineVal) = splitLongOption(arg) else {
        throw OutpostDriveCLIError.invalidArgument("unexpected argument '\(arg)' for 'open-ui'")
      }
      switch name {
      case "--tab":
        let raw = try takeOptionValue(name, inline: inlineVal, args: args, index: &index).lowercased()
        switch raw {
        case "status":
          tab = .status
        case "offline":
          tab = .offline
        case "conflicts":
          tab = .conflicts
        case "shares":
          tab = .shares
        case "preferences":
          tab = .preferences
        default:
          throw OutpostDriveCLIError.invalidArgument(
            "invalid --tab value '\(raw)' (expected: status, offline, conflicts, or shares)"
          )
        }
      default:
        throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for 'open-ui'")
      }
      index += 1
    }
    return .openUI(tab: tab)
  }

  private static func parseDiagnostics(_ args: [String]) throws -> OutpostDriveCLICommand {
    guard args.isEmpty else {
      throw OutpostDriveCLIError.invalidArgument("unexpected arguments for 'diagnostics'")
    }
    return .diagnostics
  }

  // MARK: - Option Utilities

  private static func splitLongOption(_ arg: String) -> (name: String, inlineValue: String?)? {
    guard arg.hasPrefix("--") else { return nil }
    if let eq = arg.firstIndex(of: "=") {
      return (String(arg[..<eq]), String(arg[arg.index(after: eq)...]))
    }
    return (arg, nil)
  }

  private static func hasHelpFlagBeforeDoubleDash(_ args: [String]) -> Bool {
    for arg in args {
      if arg == "--" { return false }
      if arg == "--help" || arg == "-h" { return true }
    }
    return false
  }

  private static func takeOptionValue(
    _ optionName: String,
    inline: String?,
    args: [String],
    index: inout Int
  ) throws -> String {
    if let inline {
      return inline
    }
    guard index + 1 < args.count else {
      throw OutpostDriveCLIError.invalidArgument("option \(optionName) requires a value")
    }
    let next = args[index + 1]
    if next.hasPrefix("--") {
      throw OutpostDriveCLIError.invalidArgument(
        "option \(optionName) requires a value (got flag '\(next)'; use \(optionName)=... to pass a value starting with '--')"
      )
    }
    index += 1
    return next
  }

  private static func collectPositionalPaths(
    _ args: [String],
    commandName: String
  ) throws -> [String] {
    var results: [String] = []
    var sawDoubleDash = false
    for arg in args {
      if !sawDoubleDash && arg == "--" {
        sawDoubleDash = true
        continue
      }
      if !sawDoubleDash && arg.hasPrefix("-") {
        throw OutpostDriveCLIError.invalidArgument("unknown option '\(arg)' for '\(commandName)'")
      }
      results.append(arg)
    }
    return results
  }

  // MARK: - Help Text

  public static func helpText(topic: String? = nil) -> String {
    switch topic {
    case "status":
      return """
      Usage: outpost-drive status [--watch] [--json]

      Show Outpost Drive mountpoint, sync state, active transfers, Pending Changes,
      conflicts, materialized & Available Offline usage, and compatibility/update status.
      --watch streams live updates even when the companion menu-bar app is closed.
      """
    case "cache":
      return """
      Usage: outpost-drive cache status [--json]

      Report OS-managed APFS materialized bytes vs. Available Offline byte totals.
      """
    case "offline":
      return """
      Usage:
        outpost-drive offline <path...> [--json]
        outpost-drive offline list [--json]

      Mark files or folders Available Offline, or list Available Offline items.
      """
    case "free-up-space":
      return """
      Usage: outpost-drive free-up-space [path...] [--json]

      Free disk space: with path(s), unmarks Available Offline and evicts bytes;
      without path, evicts disposable materialized files while preserving Available Offline items.
      """
    case "sync":
      return """
      Usage:
        outpost-drive sync now [path] [--json]
        outpost-drive sync pause [--json]
        outpost-drive sync resume [--json]

      Control Outpost Drive syncing (pausing keeps revocation protection active).
      """
    case "conflicts":
      return """
      Usage:
        outpost-drive conflicts list [--json]
        outpost-drive conflicts show <id> [--json]
        outpost-drive conflicts open <id> --mine|--server [--json]
        outpost-drive conflicts resolve [<id>|--all] --keep-mine|--keep-server|--keep-both|--confirm-trash|--keep-file [--json]

      Inspect, open, and resolve sync conflicts and Share-Link Trash holds.
      """
    case "share":
      return """
      Usage:
        outpost-drive share create <path> [--expires <dur|rfc3339>] [--password|--password-stdin] [--label <text>] [--copy] [--json]
        outpost-drive share list [--archived] [--json]
        outpost-drive share revoke <id> [--json]

      Create, list, and revoke read-only Drive Share Links.
      """
    case "login":
      return """
      Usage: outpost-drive login [--server <url>] [--ca-cert <pem>] [--no-browser] [--callback-url-stdin] [--user-id <id>] [--device-name <name>] [--ipv6] [--timeout-secs <n>] [--json]

      Sign in to an Outpost Instance via RFC 8252 OAuth 2.0 PKCE.
      """
    case "logout":
      return """
      Usage: outpost-drive logout [--export-unsaved [DIR] | --discard] [--json]

      Sign out, detach the File Provider domain safely, revoke the OAuth token, and wipe local data.
      """
    case "open-ui":
      return """
      Usage: outpost-drive open-ui [--tab status|offline|conflicts|shares] [--json]

      Launch or focus the Outpost Drive companion menu-bar app on the requested tab.
      """
    case "diagnostics":
      return """
      Usage: outpost-drive diagnostics [--json]

      Verify App Group, Data Protection Keychain, File Provider domain, and extension XPC health.
      """
    default:
      return """
      Outpost Drive CLI (macOS)

      Usage: outpost-drive [--json] <command> [options]

      Commands:
        status [--watch]           Show mount, sync, Pending Changes, conflicts, usage, and update status
        cache status               Report APFS materialized vs. Available Offline byte totals
        offline <path...> | list   Mark files/folders Available Offline or list marks
        free-up-space [path...]    Evict disposable materialized files or specific items
        sync now|pause|resume      Trigger immediate sync or pause/resume syncing
        conflicts <subcommand>     List, show, open, and resolve conflicts and Trash holds
        share <subcommand>         Create, list, and revoke Drive Share Links
        login [options]            Sign in to an Outpost Instance via OAuth 2.0 PKCE
        logout [options]           Sign out safely with optional unsaved backup export
        open-ui [--tab <tab>]      Open the Outpost Drive menu-bar Offline Manager
        diagnostics                Check App Group, Keychain, domain, and extension health

      Global Options:
        --json                     Emit machine-readable JSON output
        -h, --help                 Show help
        -V, --version              Show version
      """
    }
  }
}
