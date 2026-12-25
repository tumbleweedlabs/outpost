import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore

/// Full-parity entrypoint runner for the macOS `outpost-drive` CLI (Ticket #1356 / ADR-0039).
public enum OutpostDriveCLIRunner {
  public static func versionString(bundle: Bundle = .main) -> String {
    let version = (bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
      .flatMap { $0.isEmpty ? nil : $0 } ?? "0.1.0"
    return "outpost-drive \(version) (macOS)"
  }

  /// Synchronous wrapper for `main.swift` and simple smoke checks.
  public static func run(
    arguments: [String],
    bundle: Bundle = .main,
    currentExecutablePath: String? = nil,
    io: CLIStandardIO = SystemCLIStandardIO()
  ) -> Int32 {
    // Fast-path pure local commands (--version / --help / parse errors) without touching App Group.
    let parsed: ParsedOutpostDriveCLI
    do {
      parsed = try OutpostDriveCLIParser.parse(arguments)
    } catch {
      let cliErr = OutpostDriveCLIError.map(error)
      let wantsJSON = arguments.contains("--json")
      writeError(cliErr, json: wantsJSON, io: io)
      return cliErr.exitCode.rawValue
    }

    switch parsed.command {
    case .version:
      io.writeStdout("\(versionString(bundle: bundle))\n")
      return OutpostDriveCLIExitCode.success.rawValue
    case .help(let topic):
      io.writeStdout("\(OutpostDriveCLIParser.helpText(topic: topic))\n")
      return OutpostDriveCLIExitCode.success.rawValue
    default:
      break
    }

    let services: OutpostDriveCLIServices
    do {
      services = try OutpostDriveCLIServices.makeProduction(
        bundle: bundle,
        currentExecutablePath: currentExecutablePath,
        io: io
      )
    } catch {
      let cliErr = OutpostDriveCLIError.map(error)
      writeError(cliErr, json: parsed.json, io: io)
      return cliErr.exitCode.rawValue
    }

    let semaphore = DispatchSemaphore(value: 0)
    let exitBox = ExitCodeBox()
    let task = Task {
      let code = await executeParsed(parsed, services: services)
      exitBox.set(code)
      semaphore.signal()
    }

    // Install clean SIGINT/SIGTERM cancellation for long-running commands like `status --watch`.
    let sigQueue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.cli-signals")
    var signalSources: [DispatchSourceSignal] = []
    if case .status(watch: true) = parsed.command {
      signal(SIGINT, SIG_IGN)
      signal(SIGTERM, SIG_IGN)
      for sig in [SIGINT, SIGTERM] {
        let src = DispatchSource.makeSignalSource(signal: sig, queue: sigQueue)
        src.setEventHandler {
          task.cancel()
        }
        src.resume()
        signalSources.append(src)
      }
    }

    semaphore.wait()
    for src in signalSources {
      src.cancel()
    }
    return exitBox.get()
  }

  /// Async runner with injectable `OutpostDriveCLIServices` for deterministic `CLITests`.
  public static func runAsync(
    arguments: [String],
    services: OutpostDriveCLIServices
  ) async -> Int32 {
    let parsed: ParsedOutpostDriveCLI
    do {
      parsed = try OutpostDriveCLIParser.parse(arguments)
    } catch {
      let cliErr = OutpostDriveCLIError.map(error)
      let wantsJSON = arguments.contains("--json")
      writeError(cliErr, json: wantsJSON, io: services.io)
      return cliErr.exitCode.rawValue
    }

    switch parsed.command {
    case .version:
      services.io.writeStdout("outpost-drive \(services.appVersion) (macOS)\n")
      return OutpostDriveCLIExitCode.success.rawValue
    case .help(let topic):
      services.io.writeStdout("\(OutpostDriveCLIParser.helpText(topic: topic))\n")
      return OutpostDriveCLIExitCode.success.rawValue
    default:
      return await executeParsed(parsed, services: services)
    }
  }

  // MARK: - Command Dispatch

  private static func executeParsed(
    _ parsed: ParsedOutpostDriveCLI,
    services: OutpostDriveCLIServices
  ) async -> Int32 {
    do {
      switch parsed.command {
      case .version, .help:
        return OutpostDriveCLIExitCode.success.rawValue

      case .status(let watch):
        if watch {
          try await runStatusWatch(json: parsed.json, services: services)
        } else {
          try await runStatus(json: parsed.json, services: services)
        }
        return OutpostDriveCLIExitCode.success.rawValue

      case .cacheStatus:
        try await runCacheStatus(json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .offlineList:
        try runOfflineList(json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .offlineMark(let paths):
        try await runOfflineMark(paths: paths, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .freeUpSpace(let paths):
        try await runFreeUpSpace(paths: paths, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .syncPause:
        try await runSyncPause(json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .syncResume:
        try await runSyncResume(json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .syncNow(let path):
        try await runSyncNow(path: path, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .conflictsList:
        try runConflictsList(json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .conflictsShow(let id):
        try runConflictsShow(id: id, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .conflictsOpen(let id, let side):
        try runConflictsOpen(id: id, side: side, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .conflictsResolve(let target, let action):
        try await runConflictsResolve(target: target, action: action, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .shareCreate(let options):
        try await runShareCreate(options: options, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .shareList(let archived):
        try await runShareList(archived: archived, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .shareRevoke(let id):
        try await runShareRevoke(id: id, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .login(let options):
        try await runLogin(options: options, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .logout(let options):
        try await runLogout(options: options, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .openUI(let tab):
        try runOpenUI(tab: tab, json: parsed.json, services: services)
        return OutpostDriveCLIExitCode.success.rawValue

      case .diagnostics:
        let overallOk = try await runDiagnostics(json: parsed.json, services: services)
        return overallOk ? OutpostDriveCLIExitCode.success.rawValue : OutpostDriveCLIExitCode.generalError.rawValue
      }
    } catch is CancellationError {
      if case .status(watch: true) = parsed.command {
        return OutpostDriveCLIExitCode.success.rawValue
      }
      let cliErr = OutpostDriveCLIError.generalError(code: "cancelled", message: "Command cancelled.")
      writeError(cliErr, json: parsed.json, io: services.io)
      return cliErr.exitCode.rawValue
    } catch {
      let cliErr = OutpostDriveCLIError.map(error)
      writeError(cliErr, json: parsed.json, io: services.io)
      return cliErr.exitCode.rawValue
    }
  }

  /// Resolves the Drive mountpoint for path-taking verbs: fails closed with exit 3
  /// (`serviceUnavailable`) if mountpoint lookup fails and any supplied path is relative,
  /// preventing a relative path inside a subfolder from silently targeting a root item.
  private static func resolveMountpointForPaths(
    _ paths: [String],
    services: OutpostDriveCLIServices
  ) async throws -> String? {
    do {
      return try await services.domainController.mountpointURL().path
    } catch {
      let hasRelative = paths.contains { !$0.hasPrefix("/") }
      if hasRelative {
        throw OutpostDriveCLIError.serviceUnavailable(
          "Could not resolve Outpost Drive mountpoint for relative path: \(error.localizedDescription)"
        )
      }
      return nil
    }
  }

  // MARK: - Status & Watch

  private static func runStatus(json: Bool, services: OutpostDriveCLIServices) async throws {
    let snapshot = await services.controlPlane.status()
    let updateStatus = services.updateChecker?.currentStatus(
      signedIn: services.isSignedIn(),
      capabilities: OutpostDriveCLIServices.cachedCapabilitiesSnapshot(authStore: services.authStore)
    )
    let payload = CLIStatusJSON(version: services.appVersion, snapshot: snapshot, updateStatus: updateStatus)

    if json {
      try writeJSON(payload, to: services.io)
      return
    }

    var lines: [String] = []
    lines.append("Outpost Drive \(payload.version) (macOS)")
    if let mp = payload.mountpoint {
      lines.append("  Mountpoint:        \(mp) (\(payload.mounted ? "mounted" : "not mounted"))")
    } else {
      lines.append("  Mountpoint:        not mounted")
    }
    if let acct = payload.account {
      let stateTag = payload.connectionState == .locked ? " [locked]" : ""
      lines.append("  Account:           \(acct.instanceUrl) (\(acct.userId))\(stateTag)")
    } else {
      lines.append("  Account:           signed out")
    }
    let activeTransfers = payload.transfers.activeUploads + payload.transfers.activeDownloads
    lines.append(
      "  Sync:              \(payload.connectionState.rawValue) (paused: \(payload.isPaused), active transfers: \(activeTransfers))"
    )
    lines.append("  Pending Changes:   \(payload.pendingChangesCount)")
    lines.append("  Conflicts:         \(payload.conflictsCount) (Trash holds: \(payload.trashHoldsCount))")
    lines.append(
      "  Materialized:      \(OutpostDriveCLIFormatting.formatBytes(payload.materializedBytes))"
    )
    let itemSuffix = payload.availableOfflineCount == 1 ? "" : "s"
    lines.append(
      "  Available Offline: \(OutpostDriveCLIFormatting.formatBytes(payload.availableOfflineBytes)) (\(payload.availableOfflineCount) item\(itemSuffix))"
    )
    if let compat = payload.compatibility, compat.status != .ok {
      lines.append("  Compatibility:     \(compat.status.rawValue)\(compat.message.map { " — \($0)" } ?? "")")
    }
    if let notice = payload.updateNotice {
      lines.append("  Update:            \(notice.latestVersion) available (\(notice.releaseUrl))")
    }
    if let err = payload.lastError, !err.isEmpty {
      lines.append("  Last error:        \(err)")
    }
    services.io.writeStdout(lines.joined(separator: "\n") + "\n")
  }

  private static func runStatusWatch(json: Bool, services: OutpostDriveCLIServices) async throws {
    let stream = services.controlPlane.watchStatus()
    var seq: UInt64 = 0
    for await snapshot in stream {
      if Task.isCancelled { break }
      let event = (seq == 0) ? "initial" : "status_changed"
      let statusJSON = CLIStatusJSON(version: services.appVersion, snapshot: snapshot)
      if json {
        let frame = CLIStatusWatchFrameJSON(seq: seq, event: event, status: statusJSON)
        try writeJSON(frame, to: services.io)
      } else {
        let transfers = snapshot.transfers.activeUploads + snapshot.transfers.activeDownloads
        let mp = snapshot.mountpoint ?? "none"
        services.io.writeStdout(
          "[seq=\(seq) \(event)] state=\(snapshot.connectionState.rawValue) mountpoint=\(mp) pending=\(snapshot.pendingChangesCount) conflicts=\(snapshot.conflictsCount) transfers=\(transfers)\n"
        )
      }
      seq += 1
    }
  }

  // MARK: - Cache Status

  private static func runCacheStatus(json: Bool, services: OutpostDriveCLIServices) async throws {
    guard services.isSignedIn() else {
      throw OutpostDriveCLIError.authRequired(
        code: "not_signed_in",
        message: "Not signed in to an Outpost Instance."
      )
    }
    let snapshot = try await services.diskUsageService.snapshot(forAccount: services.currentAccountKey())
    let payload = CLICacheStatusJSON(snapshot: snapshot)

    if json {
      try writeJSON(payload, to: services.io)
      return
    }

    let lines = [
      "APFS Cache Management: OS-managed (macOS File Provider)",
      "Materialized total:    \(OutpostDriveCLIFormatting.formatBytes(payload.materializedBytes)) (\(payload.materializedItemCount) file\(payload.materializedItemCount == 1 ? "" : "s"))",
      "Available Offline:     \(OutpostDriveCLIFormatting.formatBytes(payload.availableOfflineBytes)) (\(payload.availableOfflineItemCount) materialized file\(payload.availableOfflineItemCount == 1 ? "" : "s"), \(payload.availableOfflineMarkCount) mark\(payload.availableOfflineMarkCount == 1 ? "" : "s"))",
      "Auto-cached:           \(OutpostDriveCLIFormatting.formatBytes(payload.autoCachedBytes)) (\(payload.autoCachedItemCount) file\(payload.autoCachedItemCount == 1 ? "" : "s"))",
      "Pending Changes hint:  \(payload.pendingItemsHintCount)",
    ]
    services.io.writeStdout(lines.joined(separator: "\n") + "\n")
  }

  // MARK: - Offline

  private static func runOfflineList(json: Bool, services: OutpostDriveCLIServices) throws {
    guard services.isSignedIn() || services.controlStateStore.isLocked() else {
      throw OutpostDriveCLIError.authRequired(
        code: "not_signed_in",
        message: "Not signed in to an Outpost Instance."
      )
    }
    let items = services.offlineService.listAvailableOfflineMarks(forAccount: services.currentAccountKey())
    if json {
      try writeJSON(CLIOfflineListJSON(items: items), to: services.io)
      return
    }
    if items.isEmpty {
      services.io.writeStdout("No items are marked Available Offline.\n")
      return
    }
    for mark in items {
      services.io.writeStdout("\(mark.itemKind.rawValue)\t\(mark.relativePath)\n")
    }
  }

  private static func runOfflineMark(
    paths: [String],
    json: Bool,
    services: OutpostDriveCLIServices
  ) async throws {
    guard services.isSignedIn() else {
      throw OutpostDriveCLIError.authRequired(code: "not_signed_in", message: "Not signed in to an Outpost Instance.")
    }
    let mountpoint = try await resolveMountpointForPaths(paths, services: services)
    let cwd = services.currentDirectoryProvider()
    let account = services.currentAccountKey()

    let resolvedPaths = paths.map {
      OutpostDriveCLIFormatting.resolveDrivePath($0, cwd: cwd, mountpoint: mountpoint)
    }

    // Validate EVERY path against cached Drive items before mutating any mark so a
    // bad second path never leaves the first path half-applied (Wave 1 parity).
    let cachedItems: [String: CachedDriveItemRecord]
    if let data = try? Data(contentsOf: services.fileProviderStateStore.itemCacheFileURL),
       let decoded = try? JSONDecoder().decode([String: CachedDriveItemRecord].self, from: data) {
      cachedItems = decoded
    } else {
      cachedItems = [:]
    }
    for resolved in resolvedPaths {
      guard Self.cachedItemExists(forResolvedPath: resolved, mountpoint: mountpoint, cachedItems: cachedItems) else {
        throw DriveEvictionError.itemNotFound(resolved)
      }
    }

    var marks: [AvailableOfflineMark] = []
    for resolved in resolvedPaths {
      let mark = try await services.offlineService.markAvailableOffline(
        path: resolved,
        by: .cli,
        account: account
      )
      marks.append(mark)
    }

    if json {
      try writeJSON(CLIOfflineMarkJSON(items: marks), to: services.io)
      return
    }
    for mark in marks {
      services.io.writeStdout("Marked Available Offline: \(mark.relativePath) (\(mark.itemKind.rawValue))\n")
    }
  }

  private static func cachedItemExists(
    forResolvedPath rawPath: String,
    mountpoint: String?,
    cachedItems: [String: CachedDriveItemRecord]
  ) -> Bool {
    var candidate = rawPath
    if let mountpoint {
      let cleanMount = mountpoint.hasSuffix("/") ? String(mountpoint.dropLast()) : mountpoint
      if candidate.hasPrefix("\(cleanMount)/") {
        candidate = String(candidate.dropFirst(cleanMount.count + 1))
      }
    }
    let trimmed = candidate.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard !trimmed.isEmpty else { return false }
    if cachedItems[trimmed] != nil { return true }
    return cachedItems.values.contains { item in
      let itemPath = (item.path ?? item.name).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
      return itemPath == trimmed
    }
  }

  // MARK: - Free Up Space

  private static func runFreeUpSpace(
    paths: [String],
    json: Bool,
    services: OutpostDriveCLIServices
  ) async throws {
    guard services.isSignedIn() else {
      throw OutpostDriveCLIError.authRequired(code: "not_signed_in", message: "Not signed in to an Outpost Instance.")
    }
    let account = services.currentAccountKey()

    if paths.isEmpty {
      let result = try await services.offlineService.freeUpSpaceAll(forAccount: account)
      let payload = CLIFreeUpSpaceJSON(
        scope: "global",
        paths: [],
        freedBytes: result.freedBytes,
        unmarkedOffline: 0,
        evictedItemIds: result.evictedItemIds,
        skippedAvailableOfflineItemIds: result.skippedAvailableOfflineItemIds,
        failures: result.failures
      )
      if json {
        try writeJSON(payload, to: services.io)
      } else {
        services.io.writeStdout(
          "Freed \(OutpostDriveCLIFormatting.formatBytes(result.freedBytes)) across \(result.evictedItemIds.count) item(s) (Available Offline items preserved: \(result.skippedAvailableOfflineItemIds.count)).\n"
        )
        for fail in result.failures {
          services.io.writeStderr("  Failed (\(fail.itemName ?? fail.itemId)): \(fail.message)\n")
        }
      }
      if !result.failures.isEmpty {
        throw OutpostDriveCLIError.blockedByGuard(
          code: result.failures.first?.code ?? "eviction_failed",
          message: "\(result.failures.count) item(s) could not be freed"
        )
      }
      return
    }

    let mountpoint = try await resolveMountpointForPaths(paths, services: services)
    let cwd = services.currentDirectoryProvider()

    var totalFreed: Int64 = 0
    var totalUnmarked = 0
    var evictedIds: [String] = []
    var allFailures: [DriveEvictionItemFailure] = []
    var resolvedPaths: [String] = []

    for raw in paths {
      let resolved = OutpostDriveCLIFormatting.resolveDrivePath(raw, cwd: cwd, mountpoint: mountpoint)
      let result: DriveFreeUpSpaceItemResult
      do {
        result = try await services.offlineService.freeUpSpace(path: resolved, account: account)
      } catch {
        if !resolvedPaths.isEmpty {
          if json {
            let partial = CLIFreeUpSpaceJSON(
              scope: "path",
              paths: resolvedPaths,
              freedBytes: totalFreed,
              unmarkedOffline: totalUnmarked,
              evictedItemIds: evictedIds,
              failures: allFailures
            )
            try? writeJSON(partial, to: services.io)
          } else {
            services.io.writeStderr(
              "outpost-drive: freed \(OutpostDriveCLIFormatting.formatBytes(totalFreed)) across \(resolvedPaths.count) earlier path(s) before error on \(resolved)\n"
            )
          }
        }
        throw error
      }
      totalFreed += result.freedBytes
      if result.clearedAvailableOfflineMark {
        totalUnmarked += 1
      }
      evictedIds.append(contentsOf: result.evictedItemIds)
      allFailures.append(contentsOf: result.failures)
      resolvedPaths.append(resolved)
    }

    let payload = CLIFreeUpSpaceJSON(
      scope: "path",
      paths: resolvedPaths,
      freedBytes: totalFreed,
      unmarkedOffline: totalUnmarked,
      evictedItemIds: evictedIds,
      failures: allFailures
    )
    if json {
      try writeJSON(payload, to: services.io)
    } else {
      services.io.writeStdout(
        "Freed \(OutpostDriveCLIFormatting.formatBytes(totalFreed)) across \(resolvedPaths.count) path(s) (\(totalUnmarked) Available Offline mark(s) removed).\n"
      )
      for fail in allFailures {
        services.io.writeStderr("  Failed (\(fail.itemName ?? fail.itemId)): \(fail.message)\n")
      }
    }
    if !allFailures.isEmpty {
      throw OutpostDriveCLIError.blockedByGuard(
        code: allFailures.first?.code ?? "eviction_failed",
        message: "\(allFailures.count) item(s) could not be freed"
      )
    }
  }

  // MARK: - Sync

  private static func runSyncPause(json: Bool, services: OutpostDriveCLIServices) async throws {
    let state = try await services.controlPlane.pause(by: .cli)
    let revActive = services.isSignedIn()
    let payload = CLISyncControlJSON(
      command: "pause",
      paused: state.isPaused,
      revocationProtectionActive: revActive,
      completedAt: state.pausedAt,
      message: revActive
        ? "Sync paused (revocation protection remains active)."
        : "Sync paused."
    )
    if json {
      try writeJSON(payload, to: services.io)
    } else {
      services.io.writeStdout("\(payload.message)\n")
    }
  }

  private static func runSyncResume(json: Bool, services: OutpostDriveCLIServices) async throws {
    let state = try await services.controlPlane.resume(by: .cli)
    let payload = CLISyncControlJSON(
      command: "resume",
      paused: state.isPaused,
      revocationProtectionActive: services.isSignedIn(),
      message: "Sync resumed."
    )
    if json {
      try writeJSON(payload, to: services.io)
    } else {
      services.io.writeStdout("\(payload.message)\n")
    }
  }

  private static func runSyncNow(
    path: String?,
    json: Bool,
    services: OutpostDriveCLIServices
  ) async throws {
    let resolvedPath: String?
    if let path {
      let mountpoint = try await resolveMountpointForPaths([path], services: services)
      let cwd = services.currentDirectoryProvider()
      resolvedPath = OutpostDriveCLIFormatting.resolveDrivePath(path, cwd: cwd, mountpoint: mountpoint)
    } else {
      resolvedPath = nil
    }
    let res = try await services.controlPlane.syncNow(path: resolvedPath, waitForStabilization: true)
    let message = resolvedPath.map { "Synced '\($0)'." } ?? "Synced Outpost Drive."
    let payload = CLISyncControlJSON(
      command: "now",
      paused: false,
      revocationProtectionActive: true,
      signaledContainers: res.signaledContainers,
      stabilized: res.stabilized,
      completedAt: res.completedAt,
      message: message
    )
    if json {
      try writeJSON(payload, to: services.io)
    } else {
      services.io.writeStdout("\(payload.message)\n")
    }
  }

  // MARK: - Open UI

  private static func runOpenUI(
    tab: OpenUITab,
    json: Bool,
    services: OutpostDriveCLIServices
  ) throws {
    let result = try services.controlPlane.openUI(tab: tab)
    let payload = CLIOpenUIJSON(result: result)
    if json {
      try writeJSON(payload, to: services.io)
    } else {
      services.io.writeStdout("Opened Outpost Drive (\(tab.rawValue) tab).\n")
    }
  }

  // MARK: - Diagnostics

  private static func runDiagnostics(json: Bool, services: OutpostDriveCLIServices) async throws -> Bool {
    let report = await services.controlPlane.diagnostics()
    if json {
      try writeJSON(report, to: services.io)
      return report.overallOk
    }

    var lines: [String] = []
    lines.append("Outpost Drive Diagnostics (\(report.overallOk ? "OK" : "FAILED"))")
    lines.append("  App Version:           \(report.appVersion)")
    lines.append("  App Group:             \(report.appGroupId)")
    lines.append("  Keychain Access Group: \(report.keychainAccessGroup)")
    lines.append("  Domain Identifier:     \(report.domainIdentifier)")
    if let trash = report.supportsSyncingTrash {
      lines.append("  supportsSyncingTrash:  \(trash)")
    }
    lines.append("  Checks:")
    for check in report.checks {
      let badge = check.status.rawValue.uppercased()
      let codeSuffix = check.code.map { " (\($0))" } ?? ""
      lines.append("    [\(badge)] \(check.name)\(codeSuffix): \(check.message)")
    }
    services.io.writeStdout(lines.joined(separator: "\n") + "\n")
    return report.overallOk
  }

  // MARK: - Conflicts, Share, Login, Logout (Implemented in Slice 4)

  private static func runConflictsList(json: Bool, services: OutpostDriveCLIServices) throws {
    guard services.isSignedIn() || services.controlStateStore.isLocked() else {
      throw OutpostDriveCLIError.authRequired(
        code: "not_signed_in",
        message: "Not signed in to an Outpost Instance."
      )
    }
    let items = services.conflictService.listConflicts(forAccount: services.currentAccountKey())
    if json {
      try writeJSON(CLIConflictsListJSON(items: items), to: services.io)
      return
    }
    if items.isEmpty {
      services.io.writeStdout("No sync conflicts.\n")
      return
    }
    for item in items {
      let pathLabel = item.itemPath ?? item.itemName
      switch item {
      case .syncConflict(let c):
        let attr = formatConflictAttribution(c)
        let extra = attr.isEmpty ? "" : "  (\(attr))"
        services.io.writeStdout("\(c.conflictId)  \(pathLabel)  [\(c.conflictKind.rawValue)]\(extra)\n")
      case .trashImpactHold(let h):
        services.io.writeStdout(
          "\(h.holdId)  \(pathLabel)  [\(TrashImpactHoldRecord.canonicalKind)]  (\(h.affectedShareCount) active Share Link(s) — use --confirm-trash or --keep-file)\n"
        )
      }
    }
  }

  private static func runConflictsShow(id: String, json: Bool, services: OutpostDriveCLIServices) throws {
    guard services.isSignedIn() || services.controlStateStore.isLocked() else {
      throw OutpostDriveCLIError.authRequired(
        code: "not_signed_in",
        message: "Not signed in to an Outpost Instance."
      )
    }
    guard let item = services.conflictService.conflict(id: id, forAccount: services.currentAccountKey()) else {
      throw OutpostDriveCLIError.notFound("Drive conflict not found: \(id)")
    }
    if json {
      try writeJSON(CLIConflictItemJSON(item: item), to: services.io)
      return
    }

    var lines: [String] = []
    switch item {
    case .syncConflict(let c):
      lines.append("Conflict:          \(c.conflictId)")
      lines.append("  Path:            \(c.itemPath ?? c.itemName)")
      lines.append("  Item ID:         \(c.itemId)")
      lines.append("  Kind:            \(c.conflictKind.rawValue) (\(c.mutationKind.rawValue))")
      lines.append("  Created:         \(c.createdAt)")
      lines.append("  Local modified:  \(c.localModifiedAt)")
      if let localPath = c.localFilePath {
        lines.append("  Local file:      \(localPath)")
      }
      if let size = c.localByteSize {
        lines.append("  Local size:      \(OutpostDriveCLIFormatting.formatBytes(size))")
      }
      if let sha = c.localContentSha256 {
        lines.append("  Local SHA-256:   \(sha)")
      }
      if let serverMod = c.serverModifiedAt {
        lines.append("  Server modified: \(serverMod)")
      }
      if let serverPath = c.serverFilePath {
        lines.append("  Server copy:     \(serverPath)")
      }
      if let size = c.serverByteSize {
        lines.append("  Server size:     \(OutpostDriveCLIFormatting.formatBytes(size))")
      }
      if let sha = c.serverContentSha256 {
        lines.append("  Server SHA-256:  \(sha)")
      }
      let attr = formatConflictAttribution(c)
      if !attr.isEmpty {
        lines.append("  Server device:   \(attr)")
      }
      lines.append("  Resolve with:    outpost-drive conflicts resolve \(c.conflictId) --keep-mine | --keep-server | --keep-both")

    case .trashImpactHold(let h):
      lines.append("Trash Hold:        \(h.holdId)")
      lines.append("  Path:            \(h.itemPath ?? h.itemName)")
      lines.append("  Item ID:         \(h.itemId)")
      lines.append("  Kind:            \(TrashImpactHoldRecord.canonicalKind)")
      lines.append("  Created:         \(h.createdAt)")
      lines.append("  Active shares:   \(h.affectedShareCount)")
      for link in h.activeShareLinks {
        let label = link.label.map { " (\($0))" } ?? ""
        lines.append("    - \(link.shareId)\(label)")
      }
      lines.append("  Resolve with:    outpost-drive conflicts resolve \(h.holdId) --confirm-trash | --keep-file")
    }
    services.io.writeStdout(lines.joined(separator: "\n") + "\n")
  }

  private static func runConflictsOpen(
    id: String,
    side: ConflictOpenSide,
    json: Bool,
    services: OutpostDriveCLIServices
  ) throws {
    guard services.isSignedIn() || services.controlStateStore.isLocked() else {
      throw OutpostDriveCLIError.authRequired(
        code: "not_signed_in",
        message: "Not signed in to an Outpost Instance."
      )
    }
    guard let item = services.conflictService.conflict(id: id, forAccount: services.currentAccountKey()) else {
      throw OutpostDriveCLIError.notFound("Drive conflict not found: \(id)")
    }
    guard case .syncConflict(let summary) = item else {
      throw OutpostDriveCLIError.notFound(
        "Conflict '\(id)' is a Share-Link Trash hold and does not have local/server staged file copies."
      )
    }

    let targetURL: URL
    switch side {
    case .mine:
      guard let url = summary.localFileURL else {
        throw OutpostDriveCLIError.notFound("Local version path is unavailable for conflict '\(id)'.")
      }
      targetURL = url
    case .server:
      guard let url = summary.serverFileURL else {
        throw OutpostDriveCLIError.notFound("Server copy is unavailable for conflict '\(id)'.")
      }
      targetURL = url
    }

    try services.fileOpener.openLocalFile(at: targetURL)
    let payload = CLIConflictOpenJSON(id: id, side: side, path: targetURL.path, opened: true)
    if json {
      try writeJSON(payload, to: services.io)
    } else {
      services.io.writeStdout("Opened \(side.rawValue) version of \(summary.itemPath ?? summary.itemName): \(targetURL.path)\n")
    }
  }

  private static func runConflictsResolve(
    target: ConflictResolveTarget,
    action: DriveUnifiedResolutionAction,
    json: Bool,
    services: OutpostDriveCLIServices
  ) async throws {
    guard services.isSignedIn() else {
      throw OutpostDriveCLIError.authRequired(
        code: "not_signed_in",
        message: "Not signed in to an Outpost Instance."
      )
    }
    let account = services.currentAccountKey()
    switch target {
    case .id(let id):
      let result = try await services.conflictService.resolve(
        id: id,
        action: action,
        by: .cli,
        account: account
      )
      let payload = CLIConflictResolveJSON(action: action, resolved: [result])
      if json {
        try writeJSON(payload, to: services.io)
      } else {
        services.io.writeStdout("Resolved conflict \(result.id) (\(action.rawValue)).\n")
        if let copyName = result.conflictCopyFilename {
          services.io.writeStdout("  Conflict copy: \(copyName)\n")
        }
      }

    case .all:
      let report = await services.conflictService.resolveAll(
        action: action,
        by: .cli,
        account: account
      )
      let payload = CLIConflictResolveJSON(
        action: action,
        resolved: report.resolved,
        failed: report.failures
      )
      if json {
        try writeJSON(payload, to: services.io)
      } else {
        services.io.writeStdout("Resolved \(report.resolved.count) conflict(s).\n")
        for fail in report.failures {
          services.io.writeStderr("  Failed (\(fail.id)): \(fail.message)\n")
        }
      }
      if !report.failures.isEmpty {
        throw OutpostDriveCLIError.blockedByGuard(
          code: "conflict_resolve_failed",
          message: "\(report.failures.count) conflict(s) failed to resolve"
        )
      }
    }
  }

  private static func runShareCreate(
    options: ShareCreateOptions,
    json: Bool,
    services: OutpostDriveCLIServices
  ) async throws {
    guard services.isSignedIn() else {
      throw OutpostDriveCLIError.authRequired(
        code: "not_signed_in",
        message: "Not signed in to an Outpost Instance."
      )
    }
    let mountpoint = try await resolveMountpointForPaths([options.path], services: services)
    let cwd = services.currentDirectoryProvider()
    let resolvedPath = OutpostDriveCLIFormatting.resolveDrivePath(options.path, cwd: cwd, mountpoint: mountpoint)

    let expiresAt: String?
    if let rawExpires = options.expires {
      expiresAt = try OutpostDriveCLIFormatting.parseShareExpires(rawExpires, now: services.clock())
    } else {
      expiresAt = nil
    }

    let password: String?
    if options.password || options.passwordStdin {
      password = try services.io.readSecret(
        prompt: "Share Link password: ",
        forceStdin: options.passwordStdin
      )
    } else {
      password = nil
    }

    let link = try await services.shareService.createShareLink(
      forPath: resolvedPath,
      label: options.label,
      password: password,
      expiresAt: expiresAt,
      idempotencyKey: UUID().uuidString.lowercased()
    )
    let copyableURL = services.shareService.copyableURL(for: link)

    var copied = false
    if options.copy, let url = copyableURL {
      copied = services.pasteboard.copyString(url)
      if !copied {
        services.io.writeStderr("outpost-drive: warning: could not copy Share Link URL to clipboard\n")
      }
    }

    let payload = CLIShareCreateJSON(share: link, copyableURL: copyableURL, copied: copied)
    if json {
      try writeJSON(payload, to: services.io)
      return
    }

    services.io.writeStdout("Created Share Link \(link.id)\n")
    if let url = copyableURL {
      services.io.writeStdout("  URL:       \(url)\n")
    }
    if link.passwordProtected {
      services.io.writeStdout("  Password:  protected\n")
    }
    if let exp = link.expiresAt {
      services.io.writeStdout("  Expires:   \(exp)\n")
    }
    if !link.label.isEmpty {
      services.io.writeStdout("  Label:     \(link.label)\n")
    }
    if copied {
      services.io.writeStdout("  Clipboard: copied\n")
    }
  }

  private static func runShareList(
    archived: Bool,
    json: Bool,
    services: OutpostDriveCLIServices
  ) async throws {
    let lifecycle: DriveShareLinkLifecycle = archived ? .archived : .current
    let shares = try await services.shareService.listShareLinks(lifecycle: lifecycle)
    if json {
      try writeJSON(CLIShareListJSON(lifecycle: lifecycle, shares: shares), to: services.io)
      return
    }
    if shares.isEmpty {
      services.io.writeStdout("No Share Links found.\n")
      return
    }
    for share in shares {
      let target = share.itemPath ?? share.itemName ?? share.itemId
      let pwFlag = share.passwordProtected ? " [password]" : ""
      let urlStr = services.shareService.copyableURL(for: share) ?? share.url ?? "-"
      services.io.writeStdout("\(share.id)  \(target)\(pwFlag)  \(urlStr)\n")
    }
  }

  private static func runShareRevoke(
    id: String,
    json: Bool,
    services: OutpostDriveCLIServices
  ) async throws {
    try await services.shareService.revokeShareLink(id: id)
    if json {
      try writeJSON(CLIShareRevokeJSON(shareId: id, revoked: true), to: services.io)
    } else {
      services.io.writeStdout("Revoked Share Link \(id)\n")
    }
  }

  private static func runLogin(
    options: LoginCommandOptions,
    json: Bool,
    services: OutpostDriveCLIServices
  ) async throws {
    // Block early if already signed in (unlocked) so we never launch a browser needlessly.
    let isLocked = services.controlStateStore.isLocked()
    if !isLocked, let existing = services.currentAccountKey() {
      throw OutpostDriveCLIError.blockedByGuard(
        code: "already_signed_in",
        message: "Already signed in to \(existing.instanceUrl) (account \(existing.userId)); run 'outpost-drive logout' before signing in to another account."
      )
    }

    // Resolve server URL from --server, locked account, or interactive prompt.
    let serverRaw: String
    if let explicit = options.server?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
      serverRaw = explicit
    } else if let lockedURL = services.controlStateStore.load()?.lockState.instanceUrl, !lockedURL.isEmpty {
      serverRaw = lockedURL
    } else if !json && services.io.isStdinTTY {
      services.io.writeStderr("Outpost Instance URL (e.g. https://cloud.example.com): ")
      let line = services.io.readLine()?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      guard !line.isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("Instance URL is required (--server <url>)")
      }
      serverRaw = line
    } else {
      throw OutpostDriveCLIError.invalidArgument("--server <url> is required to sign in")
    }

    let normalizedServer = try DriveOAuthService.normalizeInstanceURLWithPath(serverRaw)

    // Pre-validate explicit --user-id before starting OAuth.
    let expectedUserId: String?
    if let rawUser = options.userId {
      let trimmed = rawUser.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("--user-id must not be empty")
      }
      expectedUserId = trimmed
    } else {
      expectedUserId = nil
    }

    // Validate and import custom CA PEM file BEFORE starting OAuth so token exchange trusts it,
    // snapshotting any prior CA so a failed/cancelled login rolls back cleanly.
    var importedCustomCA = false
    let previousCustomCA = services.customCAStore.load()
    if let rawCAPath = options.caCertPath {
      let caURL = OutpostDriveCLIFormatting.absolutizePath(
        rawCAPath,
        cwd: services.currentDirectoryProvider(),
        homeDirectory: services.homeDirectoryURL.path
      )
      guard FileManager.default.fileExists(atPath: caURL.path) else {
        throw OutpostDriveCLIError.invalidArgument("CA certificate file not found: \(caURL.path)")
      }
      _ = try services.customCAStore.importPEMFile(
        at: caURL,
        now: OutpostISO8601.format(services.clock())
      )
      importedCustomCA = true
    }

    func restoreCustomCAIfNeeded() {
      guard importedCustomCA else { return }
      if let prev = previousCustomCA {
        _ = try? services.customCAStore.importPEMString(
          prev.pem,
          sourceFilename: prev.sourceFilename,
          now: prev.importedAt
        )
      } else {
        try? services.customCAStore.clear()
      }
    }

    let loginOpts = DriveOAuthLoginOptions(
      instanceUrl: normalizedServer,
      loopback: options.ipv6 ? .ipv6 : .ipv4,
      noBrowser: options.noBrowser,
      expectedUserId: expectedUserId,
      deviceName: options.deviceName ?? Host.current().localizedName,
      appVersion: services.appVersion
    )

    let loginResult: DriveOAuthLoginResult
    let reconBox = ReconciliationBox()
    do {
      let pending = try await services.oauthService.startLogin(options: loginOpts)
      let authNotice = "Open this URL in your browser to sign in to Outpost Drive:\n  \(pending.authorizationURL.absoluteString)\n"
      if json {
        services.io.writeStderr(authNotice)
      } else {
        services.io.writeStdout(authNotice)
      }

      let reconcileHook: @Sendable (OutpostDriveAccountKey) async throws -> Void = { account in
        let recon = try await services.revocationCoordinator.reconcileAccountOnSignIn(account)
        reconBox.set(recon)
      }

      let timeoutSeconds = TimeInterval(max(5, options.timeoutSecs))
      if options.callbackURLStdin {
        let callbackLine = try services.io.readSecret(
          prompt: "Paste redirect callback URL: ",
          forceStdin: true
        )
        loginResult = try await services.oauthService.completeLogin(
          pending,
          callbackURLString: callbackLine,
          onBeforeSaveAccount: reconcileHook
        )
      } else if options.noBrowser && services.io.isStdinTTY {
        // Race loopback callback against a pasted redirect URL on interactive SSH (Wave 1 parity).
        services.io.writeStderr("Waiting for sign-in callback (or paste the redirect URL and press Enter):\n")
        loginResult = try await completeLoginRacingLoopbackAndStdin(
          pending: pending,
          timeoutSeconds: timeoutSeconds,
          reconcileHook: reconcileHook,
          services: services
        )
      } else {
        loginResult = try await services.oauthService.completeLoginWaitingForCallback(
          pending,
          timeoutSeconds: timeoutSeconds,
          onBeforeSaveAccount: reconcileHook
        )
      }
    } catch {
      restoreCustomCAIfNeeded()
      throw error
    }

    do {
      _ = try await services.domainController.registerDomain()
    } catch {
      // Roll back saved credentials and custom CA if domain registration failed so the
      // user is never stuck in an already_signed_in + unmounted state.
      if case .ok(let saved) = services.authStore.readCredentials() {
        try? await services.oauthService.revokeToken(
          instanceUrl: saved.instanceUrl,
          token: saved.refreshToken
        )
      }
      try? services.authStore.clearCredentials()
      restoreCustomCAIfNeeded()
      throw error
    }

    let mountpoint = (try? await services.domainController.mountpointURL())?.path
    let recon = reconBox.get()

    var restoredFiles: [String] = []
    var remainingPreservedPath = services.controlStateStore.load()?.lockState.preservedDirtyPath
      ?? recon?.preservedDirtyPath
    var restoreWarning: String?

    if let preservedPath = remainingPreservedPath, !preservedPath.isEmpty {
      if let mp = mountpoint {
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: mp, isDirectory: &isDir), isDir.boolValue {
          do {
            let restoreResult = try await services.revocationCoordinator.restorePreservedDirtyFiles(
              intoMountpoint: URL(fileURLWithPath: mp, isDirectory: true)
            )
            restoredFiles = restoreResult.restoredRelativePaths
            remainingPreservedPath = restoreResult.remainingPreservedPath
          } catch {
            restoreWarning = error.localizedDescription
          }
        }
      }
    }

    _ = await services.controlPlane.status()

    let payload = CLILoginJSON(
      signedIn: true,
      instanceUrl: loginResult.account.instanceUrl,
      userId: loginResult.account.userId,
      familyId: loginResult.familyId,
      scope: loginResult.scope,
      mountpoint: mountpoint,
      unlockedPreviousAccount: recon?.unlockedSameUser ?? false,
      preservedDirtyPath: remainingPreservedPath,
      restoredFiles: restoredFiles.isEmpty ? nil : restoredFiles
    )

    if json {
      try writeJSON(payload, to: services.io)
      return
    }

    services.io.writeStdout("Signed in to Outpost Drive at \(payload.instanceUrl)\n")
    services.io.writeStdout("  Account:    \(payload.userId)\n")
    services.io.writeStdout("  Device ID:  \(payload.familyId)\n")
    if let mp = payload.mountpoint {
      services.io.writeStdout("  Mountpoint: \(mp)\n")
    }
    if payload.unlockedPreviousAccount {
      services.io.writeStdout("  Unlocked previous account state (Available Offline marks preserved).\n")
    }
    if !restoredFiles.isEmpty {
      let noun = restoredFiles.count == 1 ? "file" : "files"
      services.io.writeStdout("  Restored \(restoredFiles.count) unsaved \(noun) to Outpost Drive:\n")
      for path in restoredFiles {
        services.io.writeStdout("    - \(path)\n")
      }
    } else if let preservedPath = payload.preservedDirtyPath, !preservedPath.isEmpty {
      if let restoreWarning {
        services.io.writeStderr("outpost-drive: warning: could not restore unsaved edits automatically (\(restoreWarning)); preserved at \(preservedPath)\n")
      } else {
        services.io.writeStdout("  Preserved unsaved edits (pending mount): \(preservedPath)\n")
      }
    }
  }

  private static func completeLoginRacingLoopbackAndStdin(
    pending: PendingDriveOAuthLogin,
    timeoutSeconds: TimeInterval,
    reconcileHook: @escaping @Sendable (OutpostDriveAccountKey) async throws -> Void,
    services: OutpostDriveCLIServices
  ) async throws -> DriveOAuthLoginResult {
    enum RaceWinner: Sendable {
      case loopback(DriveOAuthLoginResult)
      case pastedURL(String)
    }

    // Use a once-gated CheckedContinuation instead of `withThrowingTaskGroup` so a
    // blocking `readLine()` on an interactive TTY never blocks returning once the
    // RFC 8252 loopback callback succeeds first.
    final class RaceOnceGate: @unchecked Sendable {
      private let lock = NSLock()
      private var finished = false

      var isFinished: Bool {
        lock.withLock { finished }
      }

      func finish(_ body: () -> Void) {
        let shouldRun = lock.withLock { () -> Bool in
          if finished { return false }
          finished = true
          return true
        }
        if shouldRun {
          body()
        }
      }
    }

    let loopbackTaskBox = LockedTaskBox()
    let winner: RaceWinner = try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        let gate = RaceOnceGate()

        let task = Task {
          do {
            let res = try await services.oauthService.completeLoginWaitingForCallback(
              pending,
              timeoutSeconds: timeoutSeconds,
              onBeforeSaveAccount: reconcileHook
            )
            gate.finish {
              continuation.resume(returning: .loopback(res))
            }
          } catch {
            gate.finish {
              continuation.resume(throwing: error)
            }
          }
        }
        loopbackTaskBox.set(task)

        DispatchQueue.global(qos: .userInitiated).async {
          while !gate.isFinished {
            guard let raw = services.io.readLine() else {
              return
            }
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty {
              continue
            }
            gate.finish {
              pending.cancel()
              loopbackTaskBox.cancel()
              continuation.resume(returning: .pastedURL(line))
            }
            return
          }
        }
      }
    } onCancel: {
      pending.cancel()
      loopbackTaskBox.cancel()
    }

    switch winner {
    case .loopback(let result):
      return result
    case .pastedURL(let callbackURL):
      return try await services.oauthService.completeLogin(
        pending,
        callbackURLString: callbackURL,
        onBeforeSaveAccount: reconcileHook
      )
    }
  }

  private static func runLogout(
    options: LogoutCommandOptions,
    json: Bool,
    services: OutpostDriveCLIServices
  ) async throws {
    let hasPendingHold = (try? services.signOutCoordinator.pendingDirtyHold()) != nil
    let isLocked = services.controlStateStore.isLocked()
    guard services.isSignedIn() || isLocked || hasPendingHold else {
      throw OutpostDriveCLIError.authRequired(
        code: "not_signed_in",
        message: "Not currently signed in to Outpost Drive."
      )
    }

    let mountpoint = (try? await services.domainController.mountpointURL())?.path
      ?? services.controlPlane.statusSnapshotStore.load()?.mountpoint
    let forbiddenExportPaths = [
      (try? services.signOutCoordinator.pendingDirtyHold())?.stagedDirectoryPath,
      services.controlStateStore.load()?.lockState.preservedDirtyPath,
    ].compactMap { $0 }

    let validatedExportURL: URL?
    if options.wantsExport {
      let rawDest: URL
      if let explicit = options.exportUnsavedDir, !explicit.isEmpty {
        rawDest = OutpostDriveCLIFormatting.absolutizePath(
          explicit,
          cwd: services.currentDirectoryProvider(),
          homeDirectory: services.homeDirectoryURL.path
        )
      } else {
        rawDest = DriveSignOutCoordinator.defaultCLIUnsavedBackupURL(
          homeDirectory: services.homeDirectoryURL
        )
      }
      validatedExportURL = try OutpostDriveCLIFormatting.validateExportDirectory(
        rawDest,
        mountpoint: mountpoint,
        appGroupContainerURL: services.layout.containerURL,
        additionalForbiddenPaths: forbiddenExportPaths
      )
    } else {
      validatedExportURL = nil
    }

    let mode: DriveSignOutMode
    if let dest = validatedExportURL {
      mode = .exportAndSignOut(destinationDirectoryURL: dest)
    } else if options.discard {
      mode = .discard
    } else {
      mode = .interactive(bypassPreflight: false)
    }

    let firstOutcome = try await services.signOutCoordinator.signOut(mode: mode)
    let finalOutcome: DriveSignOutResult

    switch firstOutcome {
    case .completed:
      finalOutcome = firstOutcome

    case .blockedPendingWork(let preflight):
      let summary = formatPreflightSummary(preflight)
      guard !json && services.io.isStdinTTY else {
        throw OutpostDriveCLIError.blockedByGuard(
          code: "unsaved_changes",
          message: "Cannot sign out: \(summary) detected; wait to sync, pass --export-unsaved [DIR], or pass --discard."
        )
      }
      let defaultDirURL = DriveSignOutCoordinator.defaultCLIUnsavedBackupURL(homeDirectory: services.homeDirectoryURL)
      switch promptLogoutChoice(
        summary: summary,
        defaultBackupDir: defaultDirURL,
        io: services.io
      ) {
      case .waitToSync:
        throw OutpostDriveCLIError.blockedByGuard(
          code: "unsaved_changes",
          message: "Sign-out cancelled to wait for pending changes to finish syncing."
        )
      case .exportAndSignOut:
        let safeDefaultDir = try OutpostDriveCLIFormatting.validateExportDirectory(
          defaultDirURL,
          mountpoint: mountpoint,
          appGroupContainerURL: services.layout.containerURL,
          additionalForbiddenPaths: forbiddenExportPaths
        )
        finalOutcome = try await services.signOutCoordinator.signOut(
          mode: .exportAndSignOut(destinationDirectoryURL: safeDefaultDir)
        )
      case .discardAndSignOut:
        finalOutcome = try await services.signOutCoordinator.signOut(mode: .discard)
      }

    case .dirtyFilesRequireDecision(let hold):
      let holdForbidden = forbiddenExportPaths + [hold.stagedDirectoryPath].compactMap { $0 }
      let holdSummary = formatDirtyHoldSummary(hold)
      guard !json && services.io.isStdinTTY else {
        // Re-register domain cleanly while restoring or preserving staged dirty files
        // so non-interactive callers are never left with a detached drive and no undo path!
        do {
          try await services.signOutCoordinator.cancelDirtyHoldAndReconnect()
          let restoreNote = await attemptCLIRestoreAfterReconnect(services: services)
          throw OutpostDriveCLIError.blockedByGuard(
            code: "dirty_files_held",
            message: "Cannot sign out: \(holdSummary) discovered during detach (drive reconnected; \(restoreNote)); re-run with --export-unsaved [DIR] or --discard."
          )
        } catch let cliErr as OutpostDriveCLIError {
          throw cliErr
        } catch {
          throw OutpostDriveCLIError.blockedByGuard(
            code: "dirty_files_held",
            message: "Sign-out paused to protect \(holdSummary) (drive is detached; reconnect failed: \(error.localizedDescription)); re-run with --export-unsaved [DIR] or --discard."
          )
        }
      }
      let defaultDirURL = DriveSignOutCoordinator.defaultCLIUnsavedBackupURL(homeDirectory: services.homeDirectoryURL)
      switch promptLogoutChoice(
        summary: holdSummary,
        defaultBackupDir: defaultDirURL,
        io: services.io
      ) {
      case .waitToSync:
        try await services.signOutCoordinator.cancelDirtyHoldAndReconnect()
        let restoreNote = await attemptCLIRestoreAfterReconnect(services: services)
        throw OutpostDriveCLIError.blockedByGuard(
          code: "unsaved_changes",
          message: "Sign-out cancelled; reconnected Outpost Drive (\(restoreNote))."
        )
      case .exportAndSignOut:
        let safeDefaultDir = try OutpostDriveCLIFormatting.validateExportDirectory(
          defaultDirURL,
          mountpoint: mountpoint,
          appGroupContainerURL: services.layout.containerURL,
          additionalForbiddenPaths: holdForbidden
        )
        finalOutcome = try await services.signOutCoordinator.completeDirtyHold(
          decision: .export(destinationDirectoryURL: safeDefaultDir)
        )
      case .discardAndSignOut:
        finalOutcome = try await services.signOutCoordinator.completeDirtyHold(decision: .discard)
      }
    }

    guard case .completed(let exportedURL, let revokedOnServer) = finalOutcome else {
      throw OutpostDriveCLIError.blockedByGuard(
        code: "unsaved_changes",
        message: "Sign-out requires an explicit --export-unsaved [DIR] or --discard choice."
      )
    }

    let payload = CLILogoutJSON(
      signedOut: true,
      unmounted: true,
      tokenRevoked: revokedOnServer,
      exportedDir: exportedURL?.path
    )
    if json {
      try writeJSON(payload, to: services.io)
    } else {
      services.io.writeStdout("Signed out of Outpost Drive.\n")
      if let dir = payload.exportedDir {
        services.io.writeStdout("  Exported unsaved copies to \(dir)\n")
      }
      if payload.tokenRevoked {
        services.io.writeStdout("  OAuth token revoked on Instance.\n")
      } else {
        services.io.writeStderr(
          "outpost-drive: warning: could not confirm remote OAuth token revocation (local data wiped).\n"
        )
      }
    }
  }

  // MARK: - Formatting & Prompt Helpers

  private static func attemptCLIRestoreAfterReconnect(
    services: OutpostDriveCLIServices
  ) async -> String {
    let preservedPath = services.controlStateStore.load()?.lockState.preservedDirtyPath
    guard let preservedPath, !preservedPath.isEmpty else {
      return "no preserved unsaved files pending"
    }
    if let mpURL = try? await services.domainController.mountpointURL() {
      var isDir: ObjCBool = false
      if FileManager.default.fileExists(atPath: mpURL.path, isDirectory: &isDir), isDir.boolValue {
        do {
          let result = try await services.revocationCoordinator.restorePreservedDirtyFiles(
            intoMountpoint: mpURL
          )
          if result.didRestoreFiles {
            let noun = result.restoredCount == 1 ? "file" : "files"
            let listing = result.restoredRelativePaths.joined(separator: ", ")
            return "restored \(result.restoredCount) unsaved \(noun): \(listing)"
          }
          return "preserved folder was empty and cleared"
        } catch {
          return "unsaved files preserved at \(preservedPath) (restore deferred: \(error.localizedDescription))"
        }
      }
    }
    return "unsaved files preserved at \(preservedPath) (pending mount)"
  }

  private static func formatPreflightSummary(_ preflight: DriveSignOutPreflight) -> String {
    let pendingCount = max(preflight.queuedMutationsCount, preflight.enumeratorPendingHintCount) +
      preflight.preservedDirtyFilesCount
    var parts: [String] = []
    if pendingCount > 0 {
      parts.append("\(pendingCount) Pending Change(s)")
    }
    if preflight.inFlightTransfersCount > 0 {
      parts.append("\(preflight.inFlightTransfersCount) active transfer(s)")
    }
    if preflight.conflictsCount > 0 {
      parts.append("\(preflight.conflictsCount) unresolved conflict(s)")
    }
    if preflight.trashHoldsCount > 0 {
      parts.append("\(preflight.trashHoldsCount) Trash hold(s)")
    }
    if parts.isEmpty {
      return "unsaved local work"
    }
    return parts.joined(separator: ", ")
  }

  private static func formatDirtyHoldSummary(_ hold: SignOutDirtyHoldDocument) -> String {
    var parts: [String] = []
    let unsentCount = hold.dirtyRelativePaths.count + hold.queuedMutationPayloadsCount
    if unsentCount > 0 {
      parts.append("\(unsentCount) unsent file(s)")
    }
    if hold.conflictsCount > 0 {
      parts.append("\(hold.conflictsCount) unresolved conflict(s)")
    }
    if parts.isEmpty {
      return "unsaved local work"
    }
    return parts.joined(separator: ", ")
  }

  private enum LogoutPromptChoice {
    case waitToSync
    case exportAndSignOut
    case discardAndSignOut
  }

  private static func promptLogoutChoice(
    summary: String,
    defaultBackupDir: URL,
    io: CLIStandardIO
  ) -> LogoutPromptChoice {
    io.writeStderr("Unsaved local work detected: \(summary).\n")
    io.writeStderr("  [1] Wait to sync (cancel sign-out)\n")
    io.writeStderr("  [2] Export unsent copies to \(defaultBackupDir.path)/ and sign out\n")
    io.writeStderr("  [3] Discard & sign out\n")

    for _ in 0..<3 {
      io.writeStderr("Choose [1/2/3] (default 1): ")
      guard let raw = io.readLine() else {
        return .waitToSync
      }
      switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
      case "", "1", "w", "wait":
        return .waitToSync
      case "2", "e", "export":
        return .exportAndSignOut
      case "3", "d", "discard":
        return .discardAndSignOut
      default:
        io.writeStderr("Please enter 1, 2, or 3.\n")
      }
    }
    return .waitToSync
  }

  private static func formatConflictAttribution(_ c: DriveSyncConflictSummary) -> String {
    switch (c.serverLastModifiedDeviceName, c.serverLastModifiedSource) {
    case (let dev?, let src?) where !dev.isEmpty && !src.isEmpty:
      return "\(dev) via \(src)"
    case (let dev?, _) where !dev.isEmpty:
      return dev
    case (_, let src?) where !src.isEmpty:
      return src
    default:
      return ""
    }
  }

  private static func writeJSON<T: Encodable>(_ value: T, to io: CLIStandardIO) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    let data = try encoder.encode(value)
    guard let text = String(data: data, encoding: .utf8) else {
      throw OutpostDriveCLIError.generalError(code: "json_error", message: "Failed to encode UTF-8 JSON.")
    }
    io.writeStdout(text + "\n")
  }

  private static func writeError(_ error: OutpostDriveCLIError, json: Bool, io: CLIStandardIO) {
    if json {
      let envelope = OutpostDriveCLIErrorEnvelope(cliError: error)
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys]
      if let data = try? encoder.encode(envelope),
         let text = String(data: data, encoding: .utf8) {
        io.writeStderr(text + "\n")
        return
      }
    }
    io.writeStderr("outpost-drive: \(error.localizedDescription)\n")
  }
}

private final class ExitCodeBox: @unchecked Sendable {
  private let lock = NSLock()
  private var code: Int32 = 1

  func set(_ value: Int32) {
    lock.withLock { code = value }
  }

  func get() -> Int32 {
    lock.withLock { code }
  }
}

private final class ReconciliationBox: @unchecked Sendable {
  private let lock = NSLock()
  private var value: DriveSignInReconciliation?

  func set(_ next: DriveSignInReconciliation) {
    lock.withLock { value = next }
  }

  func get() -> DriveSignInReconciliation? {
    lock.withLock { value }
  }
}

private final class LockedTaskBox: @unchecked Sendable {
  private let lock = NSLock()
  private var task: Task<Void, Never>?
  private var cancelled = false

  func set(_ next: Task<Void, Never>) {
    let shouldCancel = lock.withLock { () -> Bool in
      task = next
      return cancelled
    }
    if shouldCancel {
      next.cancel()
    }
  }

  func cancel() {
    let existing = lock.withLock { () -> Task<Void, Never>? in
      cancelled = true
      return task
    }
    existing?.cancel()
  }
}
