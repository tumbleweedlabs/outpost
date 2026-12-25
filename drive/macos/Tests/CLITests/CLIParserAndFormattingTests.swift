import Foundation
import OutpostDriveMacCore
import XCTest
@testable import OutpostDriveCLICore

final class CLIParserAndFormattingTests: XCTestCase {
  func testParsesAllVerbsGlobalJsonAndMutualExclusions() throws {
    // --version / --help
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["--version"]).command, .version)
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["-V"]).command, .version)
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["--help"]).command, .help(topic: nil))
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["status", "--help"]).command, .help(topic: "status"))

    // status [--watch] [--json] (global --json before or after)
    let st1 = try OutpostDriveCLIParser.parse(["status", "--watch", "--json"])
    XCTAssertTrue(st1.json)
    XCTAssertEqual(st1.command, .status(watch: true))

    let st2 = try OutpostDriveCLIParser.parse(["--json", "status"])
    XCTAssertTrue(st2.json)
    XCTAssertEqual(st2.command, .status(watch: false))

    // cache status
    let cache = try OutpostDriveCLIParser.parse(["cache", "status", "--json"])
    XCTAssertTrue(cache.json)
    XCTAssertEqual(cache.command, .cacheStatus)

    // offline list vs paths
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["offline", "list"]).command,
      .offlineList
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["offline", "Notes/a.md", "Docs"]).command,
      .offlineMark(paths: ["Notes/a.md", "Docs"])
    )
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["offline"]))
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["offline", "list", "extra.txt"]))

    // free-up-space [path...]
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["free-up-space"]).command,
      .freeUpSpace(paths: [])
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["free-up-space", "Notes/a.md", "Docs"]).command,
      .freeUpSpace(paths: ["Notes/a.md", "Docs"])
    )

    // sync now [path] | pause | resume
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["sync", "pause"]).command, .syncPause)
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["sync", "resume"]).command, .syncResume)
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["sync", "now"]).command, .syncNow(path: nil))
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["sync", "now", "Notes/plan.md"]).command,
      .syncNow(path: "Notes/plan.md")
    )
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["sync"]))
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["sync", "now", "a", "b"]))

    // conflicts list | show | open | resolve
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["conflicts", "list"]).command, .conflictsList)
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["conflicts", "show", "cnf_1"]).command,
      .conflictsShow(id: "cnf_1")
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["conflicts", "open", "cnf_1", "--mine"]).command,
      .conflictsOpen(id: "cnf_1", side: .mine)
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["conflicts", "open", "cnf_1", "--server"]).command,
      .conflictsOpen(id: "cnf_1", side: .server)
    )
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["conflicts", "open", "cnf_1"]))
    XCTAssertThrowsError(
      try OutpostDriveCLIParser.parse(["conflicts", "open", "cnf_1", "--mine", "--server"])
    )

    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["conflicts", "resolve", "cnf_1", "--keep-mine"]).command,
      .conflictsResolve(target: .id("cnf_1"), action: .keepMine)
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["conflicts", "resolve", "--all", "--keep-both"]).command,
      .conflictsResolve(target: .all, action: .keepBoth)
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["conflicts", "resolve", "hold_1", "--confirm-trash"]).command,
      .conflictsResolve(target: .id("hold_1"), action: .confirmTrashAndRevokeShares)
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["conflicts", "resolve", "hold_1", "--keep-file"]).command,
      .conflictsResolve(target: .id("hold_1"), action: .keepFile)
    )
    XCTAssertThrowsError(
      try OutpostDriveCLIParser.parse(["conflicts", "resolve", "cnf_1", "--all", "--keep-mine"])
    )
    XCTAssertThrowsError(
      try OutpostDriveCLIParser.parse(["conflicts", "resolve", "cnf_1", "--keep-mine", "--keep-server"])
    )
    XCTAssertThrowsError(
      try OutpostDriveCLIParser.parse(["conflicts", "resolve", "cnf_1"])
    )

    // share create | list | revoke
    let shareCreate = try OutpostDriveCLIParser.parse([
      "share", "create", "Notes/spec.md",
      "--expires", "24h",
      "--password-stdin",
      "--label", "Design review",
      "--copy",
      "--json",
    ])
    XCTAssertTrue(shareCreate.json)
    XCTAssertEqual(
      shareCreate.command,
      .shareCreate(
        ShareCreateOptions(
          path: "Notes/spec.md",
          expires: "24h",
          password: false,
          passwordStdin: true,
          label: "Design review",
          copy: true
        )
      )
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["share", "list"]).command,
      .shareList(archived: false)
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["share", "list", "--archived"]).command,
      .shareList(archived: true)
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["share", "revoke", "shr_1"]).command,
      .shareRevoke(id: "shr_1")
    )

    // login with all flags
    let login = try OutpostDriveCLIParser.parse([
      "login",
      "--server", "https://cloud.example.test",
      "--ca-cert", "/tmp/custom-ca.pem",
      "--no-browser",
      "--callback-url-stdin",
      "--user-id", "usr_alice",
      "--device-name", "Andrew's Mac",
      "--ipv6",
      "--timeout-secs", "120",
      "--json",
    ])
    XCTAssertTrue(login.json)
    XCTAssertEqual(
      login.command,
      .login(
        LoginCommandOptions(
          server: "https://cloud.example.test",
          caCertPath: "/tmp/custom-ca.pem",
          noBrowser: true,
          callbackURLStdin: true,
          userId: "usr_alice",
          deviceName: "Andrew's Mac",
          ipv6: true,
          timeoutSecs: 120
        )
      )
    )
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["login", "--timeout-secs", "abc"]))
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["login", "--timeout-secs", "0"]))

    // logout optional --export-unsaved [DIR] and mutual exclusion with --discard
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["logout"]).command,
      .logout(LogoutCommandOptions(exportUnsavedDir: nil, useDefaultExportDir: false, discard: false))
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["logout", "--export-unsaved"]).command,
      .logout(LogoutCommandOptions(exportUnsavedDir: nil, useDefaultExportDir: true, discard: false))
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["logout", "--export-unsaved", "--json"]).command,
      .logout(LogoutCommandOptions(exportUnsavedDir: nil, useDefaultExportDir: true, discard: false))
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["logout", "--export-unsaved", "/tmp/backup"]).command,
      .logout(LogoutCommandOptions(exportUnsavedDir: "/tmp/backup", useDefaultExportDir: false, discard: false))
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["logout", "--export-unsaved=/tmp/backup"]).command,
      .logout(LogoutCommandOptions(exportUnsavedDir: "/tmp/backup", useDefaultExportDir: false, discard: false))
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["logout", "--discard"]).command,
      .logout(LogoutCommandOptions(exportUnsavedDir: nil, useDefaultExportDir: false, discard: true))
    )
    XCTAssertThrowsError(
      try OutpostDriveCLIParser.parse(["logout", "--export-unsaved", "/tmp/b", "--discard"])
    )

    // open-ui [--tab status|offline|conflicts|shares]
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["open-ui"]).command, .openUI(tab: .status))
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["open-ui", "--tab", "conflicts"]).command,
      .openUI(tab: .conflicts)
    )
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["open-ui", "--tab=shares"]).command,
      .openUI(tab: .shares)
    )
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["open-ui", "--tab", "bogus"]))

    // diagnostics [--json]
    XCTAssertEqual(try OutpostDriveCLIParser.parse(["diagnostics"]).command, .diagnostics)

    // Missing option value must not swallow a following --flag (Critic #4).
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["share", "create", "a.txt", "--label", "--password"]))
    XCTAssertThrowsError(try OutpostDriveCLIParser.parse(["login", "--server", "--no-browser"]))
    let inlineFlagVal = try OutpostDriveCLIParser.parse(["share", "create", "a.txt", "--label=--password"])
    XCTAssertEqual(inlineFlagVal.command, .shareCreate(ShareCreateOptions(path: "a.txt", label: "--password")))

    // `-h` after `--` is treated as a positional argument, not help (Critic #24).
    XCTAssertEqual(
      try OutpostDriveCLIParser.parse(["offline", "--", "-h"]).command,
      .offlineMark(paths: ["-h"])
    )
  }

  func testParsesShareExpiresDurationsAndRFC3339() throws {
    // 2026-01-01T00:00:00Z
    let base = Date(timeIntervalSince1970: 1_767_225_600)
    XCTAssertEqual(
      try OutpostDriveCLIFormatting.parseShareExpires("24h", now: base),
      "2026-01-02T00:00:00Z"
    )
    XCTAssertEqual(
      try OutpostDriveCLIFormatting.parseShareExpires("1d12h30m", now: base),
      "2026-01-02T12:30:00Z"
    )
    XCTAssertEqual(
      try OutpostDriveCLIFormatting.parseShareExpires("2w", now: base),
      "2026-01-15T00:00:00Z"
    )
    XCTAssertEqual(
      try OutpostDriveCLIFormatting.parseShareExpires("2027-06-15T12:00:00Z", now: base),
      "2027-06-15T12:00:00Z"
    )
    XCTAssertThrowsError(try OutpostDriveCLIFormatting.parseShareExpires("0h", now: base))
    XCTAssertThrowsError(try OutpostDriveCLIFormatting.parseShareExpires("24", now: base))
    XCTAssertThrowsError(try OutpostDriveCLIFormatting.parseShareExpires("tomorrow", now: base))
  }

  func testResolvesDrivePathsAndFormatsBytes() {
    let mp = "/Users/alice/Library/CloudStorage/OutpostDrive-OutpostDrive"
    XCTAssertEqual(
      OutpostDriveCLIFormatting.resolveDrivePath(
        "note.md",
        cwd: "\(mp)/Notes",
        mountpoint: mp
      ),
      "\(mp)/Notes/note.md"
    )
    XCTAssertEqual(
      OutpostDriveCLIFormatting.resolveDrivePath(
        "Notes/note.md",
        cwd: "/Users/alice",
        mountpoint: mp
      ),
      "Notes/note.md"
    )
    XCTAssertEqual(
      OutpostDriveCLIFormatting.resolveDrivePath(
        "\(mp)/Notes/../a.txt",
        cwd: "/tmp",
        mountpoint: mp
      ),
      "\(mp)/a.txt"
    )

    XCTAssertEqual(OutpostDriveCLIFormatting.formatBytes(0), "0 B")
    XCTAssertEqual(OutpostDriveCLIFormatting.formatBytes(512), "512 B")
    XCTAssertEqual(OutpostDriveCLIFormatting.formatBytes(2048), "2.0 KiB")
    XCTAssertEqual(OutpostDriveCLIFormatting.formatBytes(5 * 1024 * 1024), "5.0 MiB")
    XCTAssertEqual(OutpostDriveCLIFormatting.formatBytes(2 * 1024 * 1024 * 1024), "2.00 GiB")

    // Case-insensitive APFS export safety check & staged dirty folder guard (Critic #12).
    let groupURL = URL(fileURLWithPath: "/tmp/OutpostGroup", isDirectory: true)
    XCTAssertThrowsError(
      try OutpostDriveCLIFormatting.validateExportDirectory(
        URL(fileURLWithPath: "/tmp/outpostgroup/backup", isDirectory: true),
        mountpoint: mp,
        appGroupContainerURL: groupURL
      )
    )
    XCTAssertThrowsError(
      try OutpostDriveCLIFormatting.validateExportDirectory(
        URL(fileURLWithPath: "/tmp/HeldDirty/sub", isDirectory: true),
        mountpoint: mp,
        appGroupContainerURL: groupURL,
        additionalForbiddenPaths: ["/tmp/helddirty"]
      )
    )
  }

  func testExitCodesMatchWave1Contract() {
    XCTAssertEqual(OutpostDriveCLIExitCode.success.rawValue, 0)
    XCTAssertEqual(OutpostDriveCLIExitCode.generalError.rawValue, 1)
    XCTAssertEqual(OutpostDriveCLIExitCode.invalidUsage.rawValue, 2)
    XCTAssertEqual(OutpostDriveCLIExitCode.serviceUnavailable.rawValue, 3)
    XCTAssertEqual(OutpostDriveCLIExitCode.blockedByGuard.rawValue, 4)
    XCTAssertEqual(OutpostDriveCLIExitCode.authRequired.rawValue, 5)
    XCTAssertEqual(OutpostDriveCLIExitCode.notFound.rawValue, 6)
    XCTAssertEqual(OutpostDriveCLIExitCode.protocolIncompatible.rawValue, 7)

    XCTAssertEqual(OutpostDriveCLIError.invalidArgument("bad").exitCode, .invalidUsage)
    XCTAssertEqual(OutpostDriveCLIError.serviceUnavailable("down").exitCode, .serviceUnavailable)
    XCTAssertEqual(OutpostDriveCLIError.blockedByGuard(code: "unsaved_changes", message: "hold").exitCode, .blockedByGuard)
    XCTAssertEqual(OutpostDriveCLIError.authRequired(code: "not_signed_in", message: "sign in").exitCode, .authRequired)
    XCTAssertEqual(OutpostDriveCLIError.notFound("missing").exitCode, .notFound)
    XCTAssertEqual(OutpostDriveCLIError.protocolIncompatible("old").exitCode, .protocolIncompatible)
  }
}
