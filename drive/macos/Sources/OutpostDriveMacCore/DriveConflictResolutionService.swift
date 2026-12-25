import CryptoKit
import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostFileProviderCore
import OutpostTusCore

// MARK: - Conflict Copy Naming (Wave 1 Parity)

/// Canonical conflict copy filename formatter matching Wave 1 (`drive/crates/outpost-drive-core/src/offline.rs`):
/// `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>` with collision counter ` (2)`, ` (3)`, ...
/// and UTF-8-safe 255-byte APFS/POSIX filename length cap.
public enum DriveConflictCopyNaming {
  public static let maxFilenameUTF8Bytes = 255
  public static let defaultDeviceName = "This Mac"

  public static func format(
    originalName: String,
    deviceName: String?,
    dateYYYYMMDD: String,
    attempt: Int = 0
  ) -> String {
    let safeDevice = sanitizeDeviceName(deviceName)
    let cleanDate = dateYYYYMMDD.trimmingCharacters(in: .whitespacesAndNewlines)
    let suffix: String
    if attempt <= 0 {
      suffix = " (Conflict from \(safeDevice) \(cleanDate))"
    } else {
      suffix = " (Conflict from \(safeDevice) \(cleanDate)) (\(attempt + 1))"
    }

    let (rawStem, rawExt) = splitFilenameExtension(originalName)
    let effectiveExt = (rawExt.utf8.count + suffix.utf8.count >= maxFilenameUTF8Bytes) ? "" : rawExt
    let effectiveStem = effectiveExt.isEmpty ? originalName : rawStem
    let maxStemBytes = max(0, maxFilenameUTF8Bytes - suffix.utf8.count - effectiveExt.utf8.count)
    let truncatedStem = truncateUTF8Bytes(effectiveStem, maxBytes: maxStemBytes)
    return "\(truncatedStem)\(suffix)\(effectiveExt)"
  }

  public static func format(
    originalName: String,
    deviceName: String?,
    modifiedAtISO8601: String?,
    fallbackDate: Date = Date(),
    attempt: Int = 0
  ) -> String {
    let parsedDate = modifiedAtISO8601.flatMap(OutpostISO8601.parse) ?? fallbackDate
    let dateString = formatUTCDateYYYYMMDD(parsedDate)
    return format(
      originalName: originalName,
      deviceName: deviceName,
      dateYYYYMMDD: dateString,
      attempt: attempt
    )
  }

  public static func formatUTCDateYYYYMMDD(_ date: Date) -> String {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .gmt
    let comps = calendar.dateComponents([.year, .month, .day], from: date)
    let y = comps.year ?? 1970
    let m = comps.month ?? 1
    let d = comps.day ?? 1
    return String(format: "%04d-%02d-%02d", y, m, d)
  }

  public static func sanitizeDeviceName(_ raw: String?) -> String {
    let input = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let forbidden: Set<Character> = ["/", "\\", ":", "*", "?", "\"", "<", ">", "|"]
    var out = ""
    var prevSpace = false
    for ch in input {
      let isControl = ch.unicodeScalars.contains { scalar in
        CharacterSet.controlCharacters.contains(scalar)
      }
      let safe: Character = (isControl || forbidden.contains(ch)) ? " " : ch
      if safe.isWhitespace {
        if !prevSpace && !out.isEmpty {
          out.append(" ")
          prevSpace = true
        }
      } else {
        out.append(safe)
        prevSpace = false
      }
    }
    let trimmed = out.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty {
      return defaultDeviceName
    }
    return truncateUTF8Bytes(trimmed, maxBytes: 48).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Splits `"budget.xlsx"` -> `("budget", ".xlsx")`, `"Makefile"` -> `("Makefile", "")`,
  /// `".env"` -> `(".env", "")`, `".eslintrc.json"` -> `(".eslintrc", ".json")`.
  static func splitFilenameExtension(_ name: String) -> (stem: String, ext: String) {
    guard let dotIndex = name.lastIndex(of: "."), dotIndex != name.startIndex else {
      return (name, "")
    }
    let afterDot = name.index(after: dotIndex)
    if afterDot == name.endIndex {
      return (name, "")
    }
    return (String(name[..<dotIndex]), String(name[dotIndex...]))
  }

  static func truncateUTF8Bytes(_ text: String, maxBytes: Int) -> String {
    guard text.utf8.count > maxBytes else { return text }
    var out = ""
    var count = 0
    for ch in text {
      let bytes = ch.utf8.count
      if count + bytes > maxBytes {
        break
      }
      out.append(ch)
      count += bytes
    }
    return out
  }
}

// MARK: - Unified Conflict & Trash-Hold View Models

public enum DriveUnifiedResolutionAction: String, Codable, Equatable, Sendable {
  case keepMine = "keep_mine"
  case keepServer = "keep_server"
  case keepBoth = "keep_both"
  case confirmTrashAndRevokeShares = "confirm_trash_and_revoke_shares"
  case keepFile = "keep_file"
}

public struct DriveSyncConflictSummary: Codable, Equatable, Sendable {
  public let conflictId: String
  public let itemId: String
  public let itemKind: DriveItemKind
  public let itemName: String
  public let itemPath: String?
  public let parentId: String?
  public let destinationId: String?
  public let previousName: String?
  public let conflictKind: FileProviderConflictKind
  public let mutationKind: FileProviderConflictMutationKind
  public let allowedActions: [DriveUnifiedResolutionAction]
  public let mimeType: String?
  public let createdAt: String
  public let localModifiedAt: String
  public let localByteSize: Int64?
  public let localContentSha256: String?
  public let localTextPreview: String?
  public let localDeviceName: String?
  public let localFilePath: String?
  public let serverModifiedAt: String?
  public let serverByteSize: Int64?
  public let serverContentSha256: String?
  public let serverTextPreview: String?
  public let serverWriteEtag: String?
  public let serverLastModifiedDeviceName: String?
  public let serverLastModifiedSource: String?
  public let serverFilePath: String?

  public enum CodingKeys: String, CodingKey {
    case conflictId = "conflict_id"
    case itemId = "item_id"
    case itemKind = "item_kind"
    case itemName = "item_name"
    case itemPath = "item_path"
    case parentId = "parent_id"
    case destinationId = "destination_id"
    case previousName = "previous_name"
    case conflictKind = "conflict_kind"
    case mutationKind = "mutation_kind"
    case allowedActions = "allowed_actions"
    case mimeType = "mime_type"
    case createdAt = "created_at"
    case localModifiedAt = "local_modified_at"
    case localByteSize = "local_byte_size"
    case localContentSha256 = "local_content_sha256"
    case localTextPreview = "local_text_preview"
    case localDeviceName = "local_device_name"
    case localFilePath = "local_file_path"
    case serverModifiedAt = "server_modified_at"
    case serverByteSize = "server_byte_size"
    case serverContentSha256 = "server_content_sha256"
    case serverTextPreview = "server_text_preview"
    case serverWriteEtag = "server_write_etag"
    case serverLastModifiedDeviceName = "server_last_modified_device_name"
    case serverLastModifiedSource = "server_last_modified_source"
    case serverFilePath = "server_file_path"
  }

  public var localFileURL: URL? {
    localFilePath.map { URL(fileURLWithPath: $0, isDirectory: false) }
  }

  public var serverFileURL: URL? {
    serverFilePath.map { URL(fileURLWithPath: $0, isDirectory: false) }
  }

  public static func allowedActions(for mutationKind: FileProviderConflictMutationKind) -> [DriveUnifiedResolutionAction] {
    switch mutationKind {
    case .fileCreate, .fileEdit, .folderCreate, .itemRename:
      return [.keepMine, .keepServer, .keepBoth]
    case .itemMove, .itemTrash:
      return [.keepMine, .keepServer]
    }
  }
}

public enum DriveUnifiedConflictItem: Codable, Equatable, Sendable {
  case syncConflict(DriveSyncConflictSummary)
  case trashImpactHold(TrashImpactHoldRecord)

  public var id: String {
    switch self {
    case .syncConflict(let c): return c.conflictId
    case .trashImpactHold(let h): return h.holdId
    }
  }

  public var itemId: String {
    switch self {
    case .syncConflict(let c): return c.itemId
    case .trashImpactHold(let h): return h.itemId
    }
  }

  public var itemName: String {
    switch self {
    case .syncConflict(let c): return c.itemName
    case .trashImpactHold(let h): return h.itemName
    }
  }

  public var itemPath: String? {
    switch self {
    case .syncConflict(let c): return c.itemPath
    case .trashImpactHold(let h): return h.itemPath
    }
  }

  public var createdAt: String {
    switch self {
    case .syncConflict(let c): return c.createdAt
    case .trashImpactHold(let h): return h.createdAt
    }
  }

  public var isTrashImpactHold: Bool {
    if case .trashImpactHold = self { return true }
    return false
  }

  public var allowedActions: [DriveUnifiedResolutionAction] {
    switch self {
    case .syncConflict(let c):
      return c.allowedActions
    case .trashImpactHold:
      return [.confirmTrashAndRevokeShares, .keepFile]
    }
  }
}

public struct DriveConflictResolutionResult: Codable, Equatable, Sendable {
  public let id: String
  public let itemId: String
  public let action: DriveUnifiedResolutionAction
  public let conflictCopyFilename: String?
  public let newWriteEtag: String?
  public let resolvedAt: String

  public enum CodingKeys: String, CodingKey {
    case id
    case itemId = "item_id"
    case action
    case conflictCopyFilename = "conflict_copy_filename"
    case newWriteEtag = "new_write_etag"
    case resolvedAt = "resolved_at"
  }

  public init(
    id: String,
    itemId: String,
    action: DriveUnifiedResolutionAction,
    conflictCopyFilename: String? = nil,
    newWriteEtag: String? = nil,
    resolvedAt: String
  ) {
    self.id = id
    self.itemId = itemId
    self.action = action
    self.conflictCopyFilename = conflictCopyFilename
    self.newWriteEtag = newWriteEtag
    self.resolvedAt = resolvedAt
  }
}

public struct DriveConflictResolutionFailure: Codable, Equatable, Sendable {
  public let id: String
  public let itemId: String?
  public let message: String

  public enum CodingKeys: String, CodingKey {
    case id
    case itemId = "item_id"
    case message
  }

  public init(id: String, itemId: String? = nil, message: String) {
    self.id = id
    self.itemId = itemId
    self.message = message
  }
}

public struct DriveBulkConflictResolutionReport: Codable, Equatable, Sendable {
  public let action: DriveUnifiedResolutionAction
  public let resolved: [DriveConflictResolutionResult]
  public let failures: [DriveConflictResolutionFailure]

  public init(
    action: DriveUnifiedResolutionAction,
    resolved: [DriveConflictResolutionResult],
    failures: [DriveConflictResolutionFailure]
  ) {
    self.action = action
    self.resolved = resolved
    self.failures = failures
  }
}

public enum DriveConflictResolutionError: Error, Equatable, LocalizedError, Sendable {
  case conflictNotFound(String)
  case accountMismatch(expected: OutpostDriveAccountKey, signedIn: OutpostDriveAccountKey?)
  case incompatibleAction(id: String, action: DriveUnifiedResolutionAction)
  case missingStagedLocalFile(conflictId: String)
  case invalidStagedFilePath(String)
  case serverVersionChangedAgain(itemId: String, currentETag: String?)
  case newShareLinksDetected(holdId: String, itemId: String, activeShareCount: Int)
  case conflictCopyCollisionExhausted(itemName: String)
  case asyncJobFailed(jobId: String, message: String)
  case asyncJobTimedOut(jobId: String)
  case apiError(DriveAPIError)

  public var errorDescription: String? {
    switch self {
    case .conflictNotFound(let id):
      return "Conflict or Trash hold '\(id)' was not found."
    case .accountMismatch(let expected, let signedIn):
      if let signedIn {
        return "Refused conflict action because this conflict belongs to '\(expected.userId)' on \(expected.instanceUrl), while signed in as '\(signedIn.userId)' on \(signedIn.instanceUrl)."
      }
      return "Refused conflict action because Outpost Drive is not signed in to '\(expected.userId)' on \(expected.instanceUrl)."
    case .incompatibleAction(let id, let action):
      return "Action '\(action.rawValue)' is not valid for item '\(id)'."
    case .missingStagedLocalFile(let conflictId):
      return "Staged local file bytes are missing for conflict '\(conflictId)'."
    case .invalidStagedFilePath(let path):
      return "Refused unsafe staged conflict file path '\(path)'."
    case .serverVersionChangedAgain:
      return "The file changed again on your Outpost server while resolving the conflict. Review the latest version and try again."
    case .newShareLinksDetected(_, _, let count):
      return "Active Share Links changed (\(count) active Share Link\(count == 1 ? "" : "s") now affected). Review the updated hold and confirm again before moving to Trash."
    case .conflictCopyCollisionExhausted(let name):
      return "Could not pick a free conflict copy filename for '\(name)'."
    case .asyncJobFailed(_, let message):
      return "Server Drive job failed: \(message)"
    case .asyncJobTimedOut(let jobId):
      return "Timed out waiting for server Drive job '\(jobId)' to complete."
    case .apiError(let err):
      return err.localizedDescription
    }
  }
}

// MARK: - Unified Conflict & Trash-Impact Resolution Service

/// Unified conflict and Share-Link Trash-impact resolution service powering both the
/// Offline Manager Conflicts tab (#1355) and `outpost-drive conflicts` CLI (#1356).
public final class DriveConflictResolutionService: @unchecked Sendable {
  private static let maxConflictCopyAttempts = 25
  private static let maxJobPollAttempts = 40
  private static let maxListingPages = 200

  public let httpClient: DriveAuthenticatedHTTPClient
  public let conflictHandoffStore: FileProviderConflictHandoffStore
  public let conflictResolutionIntentStore: ConflictResolutionIntentStore
  public let trashHoldStore: TrashHoldStore
  public let domainController: DriveDomainLifecycleController
  public let xpcClient: DriveExtensionXPCClient?
  public let simpleUploadThresholdBytes: Int64
  public let tusChunkSizeBytes: Int

  private let defaultLocalDeviceNameProvider: @Sendable () -> String
  private let jobPollWaiter: @Sendable (Int) async throws -> Void
  private let clock: @Sendable () -> Date

  public init(
    httpClient: DriveAuthenticatedHTTPClient,
    conflictHandoffStore: FileProviderConflictHandoffStore,
    conflictResolutionIntentStore: ConflictResolutionIntentStore,
    trashHoldStore: TrashHoldStore,
    domainController: DriveDomainLifecycleController,
    xpcClient: DriveExtensionXPCClient? = nil,
    simpleUploadThresholdBytes: Int64 = FileProviderConstants.simpleUploadThresholdBytes,
    tusChunkSizeBytes: Int = StreamingTusUploadRequest.defaultChunkSizeBytes,
    defaultLocalDeviceNameProvider: @escaping @Sendable () -> String = {
      Host.current().localizedName ?? DriveConflictCopyNaming.defaultDeviceName
    },
    jobPollWaiter: @escaping @Sendable (Int) async throws -> Void = { attempt in
      let delayMs: Int = attempt == 0 ? 250 : (attempt == 1 ? 500 : 1_000)
      try await Task.sleep(for: .milliseconds(delayMs))
    },
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.httpClient = httpClient
    self.conflictHandoffStore = conflictHandoffStore
    self.conflictResolutionIntentStore = conflictResolutionIntentStore
    self.trashHoldStore = trashHoldStore
    self.domainController = domainController
    self.xpcClient = xpcClient
    self.simpleUploadThresholdBytes = simpleUploadThresholdBytes
    self.tusChunkSizeBytes = tusChunkSizeBytes
    self.defaultLocalDeviceNameProvider = defaultLocalDeviceNameProvider
    self.jobPollWaiter = jobPollWaiter
    self.clock = clock
  }

  // MARK: - Unified Listing & Inspection

  /// Lists all unresolved Sync Conflicts and Share-Link Trash-impact holds with timestamps,
  /// byte sizes, text previews, last-modified device attribution, and allowed resolution actions.
  public func listConflicts(
    forAccount account: OutpostDriveAccountKey? = nil
  ) -> [DriveUnifiedConflictItem] {
    let effectiveAccount = account ?? httpClient.currentAuthenticatedAccount()
    let envelopes = conflictHandoffStore.listConflictEnvelopes().filter { env in
      guard let effectiveAccount else { return true }
      return OutpostDriveAccountKey(instanceUrl: env.instanceUrl, userId: env.userId) == effectiveAccount
    }
    let syncItems: [DriveUnifiedConflictItem] = envelopes.map { env in
      .syncConflict(makeSummary(from: env))
    }
    let holdItems: [DriveUnifiedConflictItem] = trashHoldStore.allHolds(forAccount: effectiveAccount).map {
      .trashImpactHold($0)
    }

    return (syncItems + holdItems).sorted { lhs, rhs in
      let lDate = OutpostISO8601.parse(lhs.createdAt)
      let rDate = OutpostISO8601.parse(rhs.createdAt)
      if let lDate, let rDate, lDate != rDate {
        return lDate < rDate
      }
      if lhs.createdAt != rhs.createdAt {
        return lhs.createdAt < rhs.createdAt
      }
      return lhs.id < rhs.id
    }
  }

  public func conflict(
    id: String,
    forAccount account: OutpostDriveAccountKey? = nil
  ) -> DriveUnifiedConflictItem? {
    listConflicts(forAccount: account).first { $0.id == id }
  }

  // MARK: - Per-Item Resolution

  /// Unified per-item entry point dispatching sync conflicts and `trash_impact_hold` items.
  @discardableResult
  public func resolve(
    id: String,
    action: DriveUnifiedResolutionAction,
    by actor: DriveActionActor = .app,
    localDeviceName: String? = nil,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveConflictResolutionResult {
    switch action {
    case .keepMine:
      return try await resolveKeepMine(conflictId: id, by: actor, account: account)
    case .keepServer:
      return try await resolveKeepServer(conflictId: id, by: actor, account: account)
    case .keepBoth:
      return try await resolveKeepBoth(
        conflictId: id,
        by: actor,
        localDeviceName: localDeviceName,
        account: account
      )
    case .confirmTrashAndRevokeShares:
      return try await resolveTrashHoldConfirmDelete(holdId: id, by: actor, account: account)
    case .keepFile:
      return try await resolveTrashHoldKeepFile(holdId: id, by: actor, account: account)
    }
  }

  /// **Keep mine:** verifies signed-in account matches the conflict's `(instance_url, user_id)` (H2),
  /// resolves offline name collisions and all mutation kinds (`file_create`, `file_edit`, `folder_create`,
  /// `item_rename`, `item_move`, `item_trash` — H3/H4), uses current server name/parent and deterministic
  /// `Idempotency-Key` (M3/M5), removes the conflict via `removeConflict(conflictId:)`, and signals
  /// `.workingSet` / `signalErrorResolved`.
  @discardableResult
  public func resolveKeepMine(
    conflictId: String,
    by actor: DriveActionActor = .app,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveConflictResolutionResult {
    let envelope = try requireSyncConflictEnvelope(conflictId: conflictId, requestedAccount: account)
    let accountKey = try verifySignedInAccountMatches(
      expected: OutpostDriveAccountKey(instanceUrl: envelope.instanceUrl, userId: envelope.userId),
      requestedAccount: account
    )

    let resolvedItemId: String
    let resolvedETag: String?

    switch envelope.mutationKind {
    case .fileCreate, .fileEdit:
      let localFileURL = try resolveLocalFileURL(for: envelope)
      let isPendingLocalId = envelope.itemId.hasPrefix(FileProviderConstants.pendingItemPrefix)
      let targetServerItem: FileProviderDriveItem?

      if isPendingLocalId || envelope.conflictKind == .nameCollision {
        targetServerItem = try await findCollidingServerItem(
          parentId: envelope.parentId,
          name: envelope.itemName
        )
      } else {
        targetServerItem = try await fetchServerItemIfPresent(itemId: envelope.itemId)
      }

      let targetName = targetServerItem?.name ?? envelope.itemName
      let targetParentId = targetServerItem != nil ? targetServerItem?.parentId : envelope.parentId
      let latestETag = targetServerItem.flatMap { FileProviderItemMetadata.normalizedStrongETag($0.writeETag) }
      let idempotencyKey = Self.deterministicUUID(
        from: "keep_mine|\(envelope.conflictId)|\(targetServerItem?.id ?? "create")|\(latestETag ?? "none")"
      )
      let uploadOutcome = try await uploadStagedFile(
        fileURL: localFileURL,
        fileName: targetName,
        parentId: targetParentId,
        collision: (targetServerItem != nil && latestETag != nil) ? "replace" : nil,
        ifMatch: targetServerItem != nil ? latestETag : nil,
        idempotencyKey: idempotencyKey
      )
      resolvedItemId = uploadOutcome.itemId.isEmpty ? (targetServerItem?.id ?? envelope.itemId) : uploadOutcome.itemId
      resolvedETag = uploadOutcome.writeETag

    case .folderCreate:
      let idempotencyKey = Self.deterministicUUID(
        from: "keep_mine_folder|\(envelope.conflictId)|\(envelope.parentId ?? "root")|\(envelope.itemName)"
      )
      let folder = try await createServerFolder(
        name: envelope.itemName,
        parentId: envelope.parentId,
        reuseExisting: true,
        idempotencyKey: idempotencyKey
      )
      resolvedItemId = folder.id
      resolvedETag = nil

    case .itemRename:
      let current = try await fetchServerItemIfPresent(itemId: envelope.itemId)
      guard let current else {
        throw DriveConflictResolutionError.apiError(.notFound(message: "Drive item '\(envelope.itemId)' no longer exists on the server."))
      }
      let latestETag = FileProviderItemMetadata.normalizedStrongETag(current.writeETag)
      let idempotencyKey = Self.deterministicUUID(
        from: "keep_mine_rename|\(envelope.conflictId)|\(current.id)|\(latestETag ?? "none")"
      )
      let renamed = try await renameServerItem(
        itemId: current.id,
        newName: envelope.itemName,
        ifMatch: latestETag,
        idempotencyKey: idempotencyKey
      )
      resolvedItemId = renamed.id
      resolvedETag = FileProviderItemMetadata.normalizedStrongETag(renamed.writeETag)

    case .itemMove:
      let current = try await fetchServerItemIfPresent(itemId: envelope.itemId)
      guard let current else {
        throw DriveConflictResolutionError.apiError(.notFound(message: "Drive item '\(envelope.itemId)' no longer exists on the server."))
      }
      let latestETag = FileProviderItemMetadata.normalizedStrongETag(current.writeETag)
      let idempotencyKey = Self.deterministicUUID(
        from: "keep_mine_move|\(envelope.conflictId)|\(current.id)|\(envelope.destinationId ?? "root")|\(latestETag ?? "none")"
      )
      resolvedETag = try await moveServerItem(
        itemId: current.id,
        destinationId: envelope.destinationId,
        expectedWriteEtag: latestETag,
        idempotencyKey: idempotencyKey
      )
      resolvedItemId = current.id

    case .itemTrash:
      let current = try await fetchServerItemIfPresent(itemId: envelope.itemId)
      if let current {
        let latestETag = FileProviderItemMetadata.normalizedStrongETag(current.writeETag)
        let impact = try await fetchTrashImpact(itemIds: [current.id])
        if impact.activeShareCount > 0 {
          let activeLinks = try await fetchCurrentActiveShareLinks(
            itemId: current.id,
            itemKind: current.isFolder ? .folder : .file,
            itemPath: current.path ?? envelope.itemPath
          )
          let holdNow = OutpostISO8601.format(clock())
          let hold = TrashImpactHoldRecord(
            holdId: "hold_\(Self.deterministicUUID(from: "trash_hold|\(envelope.conflictId)|\(current.id)"))",
            itemId: current.id,
            itemKind: current.isFolder ? .folder : .file,
            itemName: current.name,
            itemPath: current.path ?? envelope.itemPath,
            expectedWriteEtag: latestETag,
            activeShareLinks: activeLinks,
            affectedShareCount: max(impact.activeShareCount, activeLinks.count),
            createdAt: holdNow,
            updatedAt: holdNow
          )
          try trashHoldStore.upsertHold(hold, account: accountKey, now: holdNow)
          _ = try conflictHandoffStore.removeConflict(conflictId: envelope.conflictId)
          await signalPostResolution(parentIds: [envelope.parentId, current.parentId])
          throw DriveConflictResolutionError.newShareLinksDetected(
            holdId: hold.holdId,
            itemId: current.id,
            activeShareCount: hold.affectedShareCount
          )
        }
        let idempotencyKey = Self.deterministicUUID(
          from: "keep_mine_trash|\(envelope.conflictId)|\(current.id)|\(latestETag ?? "none")"
        )
        try await executeServerTrash(
          itemId: current.id,
          expectedWriteEtag: latestETag,
          idempotencyKey: idempotencyKey
        )
        resolvedItemId = current.id
        resolvedETag = nil
      } else {
        resolvedItemId = envelope.itemId
        resolvedETag = nil
      }
    }

    let now = OutpostISO8601.format(clock())
    try? conflictResolutionIntentStore.removeIntent(conflictId: envelope.conflictId, forAccount: accountKey, now: now)
    _ = try conflictHandoffStore.removeConflict(conflictId: envelope.conflictId)

    await signalPostResolution(parentIds: [envelope.parentId, envelope.destinationId])

    return DriveConflictResolutionResult(
      id: envelope.conflictId,
      itemId: resolvedItemId,
      action: .keepMine,
      conflictCopyFilename: nil,
      newWriteEtag: resolvedETag,
      resolvedAt: now
    )
  }

  /// **Keep the server's:** verifies account ownership (H2), resolves real server item ID for
  /// `pending:` name collisions (H3), writes the frozen `.pending` `ConflictResolutionIntent`
  /// (`shouldFetchContent = true` for content conflicts) so the File Provider extension replaces
  /// the local disk copy cleanly with the server version, removes the conflict via
  /// `removeConflict(conflictId:)`, and signals `.workingSet` / `signalErrorResolved`.
  @discardableResult
  public func resolveKeepServer(
    conflictId: String,
    by actor: DriveActionActor = .app,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveConflictResolutionResult {
    let envelope = try requireSyncConflictEnvelope(conflictId: conflictId, requestedAccount: account)
    let accountKey = try verifySignedInAccountMatches(
      expected: OutpostDriveAccountKey(instanceUrl: envelope.instanceUrl, userId: envelope.userId),
      requestedAccount: account
    )

    let (targetItemId, targetETag) = await resolveCanonicalServerTargetForIntent(envelope: envelope)
    let needsContentFetch: Bool
    switch envelope.mutationKind {
    case .fileCreate, .fileEdit:
      needsContentFetch = true
    case .folderCreate, .itemRename, .itemMove, .itemTrash:
      needsContentFetch = false
    }

    let now = OutpostISO8601.format(clock())
    let intent = ConflictResolutionIntent(
      intentId: UUID().uuidString.lowercased(),
      conflictId: envelope.conflictId,
      itemId: targetItemId,
      strategy: .keepServer,
      shouldFetchContent: needsContentFetch,
      targetServerWriteEtag: targetETag,
      expectedLocalContentSha256: envelope.localVersion.contentSha256,
      conflictCopyFilename: nil,
      state: .pending,
      requestedAt: now,
      updatedAt: now,
      requestedBy: actor
    )
    try conflictResolutionIntentStore.upsertIntent(intent, account: accountKey, now: now)
    _ = try conflictHandoffStore.removeConflict(conflictId: envelope.conflictId)

    await signalPostResolution(parentIds: [envelope.parentId, envelope.destinationId])

    return DriveConflictResolutionResult(
      id: envelope.conflictId,
      itemId: targetItemId,
      action: .keepServer,
      conflictCopyFilename: nil,
      newWriteEtag: targetETag,
      resolvedAt: now
    )
  }

  /// **Keep both:** verifies account ownership (H2), supports `file_create`/`file_edit` (uploading
  /// local staged copy under `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>` with deterministic
  /// `Idempotency-Key` — M3), `folder_create` (creating conflict-named folder), and `item_rename`
  /// (renaming to conflict-named sibling), writes the frozen `.pending` `ConflictResolutionIntent`
  /// (`shouldFetchContent = true` for file conflicts against the real server item ID — H3), removes
  /// the conflict via `removeConflict(conflictId:)`, and signals `.workingSet` / `signalErrorResolved`.
  @discardableResult
  public func resolveKeepBoth(
    conflictId: String,
    by actor: DriveActionActor = .app,
    localDeviceName: String? = nil,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveConflictResolutionResult {
    let envelope = try requireSyncConflictEnvelope(conflictId: conflictId, requestedAccount: account)
    guard DriveSyncConflictSummary.allowedActions(for: envelope.mutationKind).contains(.keepBoth) else {
      throw DriveConflictResolutionError.incompatibleAction(id: conflictId, action: .keepBoth)
    }
    let accountKey = try verifySignedInAccountMatches(
      expected: OutpostDriveAccountKey(instanceUrl: envelope.instanceUrl, userId: envelope.userId),
      requestedAccount: account
    )

    let effectiveDevice = envelope.localVersion.deviceName
      ?? localDeviceName
      ?? defaultLocalDeviceNameProvider()

    var createdFilename: String?
    var resultingETag: String?
    var targetServerItemId = envelope.itemId
    var targetServerETag = envelope.serverVersion?.writeEtag
    var needsContentFetch = true

    switch envelope.mutationKind {
    case .fileCreate, .fileEdit:
      let localFileURL = try resolveLocalFileURL(for: envelope)
      let resolved = await resolveCanonicalServerTargetForIntent(envelope: envelope)
      targetServerItemId = resolved.itemId
      targetServerETag = resolved.writeETag

      for attempt in 0..<Self.maxConflictCopyAttempts {
        let candidateName = DriveConflictCopyNaming.format(
          originalName: envelope.itemName,
          deviceName: effectiveDevice,
          modifiedAtISO8601: envelope.localVersion.modifiedAt,
          fallbackDate: clock(),
          attempt: attempt
        )
        let idempotencyKey = Self.deterministicUUID(
          from: "keep_both|\(envelope.conflictId)|\(envelope.parentId ?? "root")|\(candidateName)"
        )
        do {
          let outcome = try await uploadStagedFile(
            fileURL: localFileURL,
            fileName: candidateName,
            parentId: envelope.parentId,
            collision: nil,
            ifMatch: nil,
            idempotencyKey: idempotencyKey
          )
          createdFilename = candidateName
          resultingETag = outcome.writeETag
          break
        } catch DriveConflictResolutionError.apiError(.filenameCollision) {
          continue
        }
      }

    case .folderCreate:
      needsContentFetch = false
      let resolved = await resolveCanonicalServerTargetForIntent(envelope: envelope)
      targetServerItemId = resolved.itemId
      targetServerETag = resolved.writeETag
      for attempt in 0..<Self.maxConflictCopyAttempts {
        let candidateName = DriveConflictCopyNaming.format(
          originalName: envelope.itemName,
          deviceName: effectiveDevice,
          modifiedAtISO8601: envelope.localVersion.modifiedAt,
          fallbackDate: clock(),
          attempt: attempt
        )
        let idempotencyKey = Self.deterministicUUID(
          from: "keep_both_folder|\(envelope.conflictId)|\(envelope.parentId ?? "root")|\(candidateName)"
        )
        do {
          _ = try await createServerFolder(
            name: candidateName,
            parentId: envelope.parentId,
            reuseExisting: false,
            idempotencyKey: idempotencyKey
          )
          createdFilename = candidateName
          break
        } catch DriveConflictResolutionError.apiError(.filenameCollision) {
          continue
        }
      }

    case .itemRename:
      needsContentFetch = false
      let current = try await fetchServerItemIfPresent(itemId: envelope.itemId)
      guard let current else {
        throw DriveConflictResolutionError.apiError(.notFound(message: "Drive item '\(envelope.itemId)' no longer exists on the server."))
      }
      targetServerItemId = current.id
      let latestETag = FileProviderItemMetadata.normalizedStrongETag(current.writeETag)
      for attempt in 0..<Self.maxConflictCopyAttempts {
        let candidateName = DriveConflictCopyNaming.format(
          originalName: envelope.itemName,
          deviceName: effectiveDevice,
          modifiedAtISO8601: envelope.localVersion.modifiedAt,
          fallbackDate: clock(),
          attempt: attempt
        )
        let idempotencyKey = Self.deterministicUUID(
          from: "keep_both_rename|\(envelope.conflictId)|\(current.id)|\(candidateName)"
        )
        do {
          let renamed = try await renameServerItem(
            itemId: current.id,
            newName: candidateName,
            ifMatch: latestETag,
            idempotencyKey: idempotencyKey
          )
          createdFilename = candidateName
          resultingETag = FileProviderItemMetadata.normalizedStrongETag(renamed.writeETag)
          break
        } catch DriveConflictResolutionError.apiError(.filenameCollision) {
          continue
        }
      }

    case .itemMove, .itemTrash:
      throw DriveConflictResolutionError.incompatibleAction(id: conflictId, action: .keepBoth)
    }

    guard let finalCopyName = createdFilename else {
      throw DriveConflictResolutionError.conflictCopyCollisionExhausted(itemName: envelope.itemName)
    }

    let now = OutpostISO8601.format(clock())
    let intent = ConflictResolutionIntent(
      intentId: UUID().uuidString.lowercased(),
      conflictId: envelope.conflictId,
      itemId: targetServerItemId,
      strategy: .keepBoth,
      shouldFetchContent: needsContentFetch,
      targetServerWriteEtag: targetServerETag,
      expectedLocalContentSha256: envelope.localVersion.contentSha256,
      conflictCopyFilename: finalCopyName,
      state: .pending,
      requestedAt: now,
      updatedAt: now,
      requestedBy: actor
    )
    try conflictResolutionIntentStore.upsertIntent(intent, account: accountKey, now: now)
    _ = try conflictHandoffStore.removeConflict(conflictId: envelope.conflictId)

    await signalPostResolution(parentIds: [envelope.parentId, envelope.destinationId])

    return DriveConflictResolutionResult(
      id: envelope.conflictId,
      itemId: targetServerItemId,
      action: .keepBoth,
      conflictCopyFilename: finalCopyName,
      newWriteEtag: resultingETag,
      resolvedAt: now
    )
  }

  /// **Move to Trash & revoke Share Links** for a `trash_impact_hold`:
  /// 1. Verifies signed-in account matches the hold's account (H2).
  /// 2. Re-checks `POST /api/v1/drive/trash/impact` AND active `GET /api/v1/shares?lifecycle=current`
  ///    so any newly created Share Link since the hold was staged blocks deletion and refreshes the
  ///    hold for explicit confirmation (H6 / ADR-0039).
  /// 3. Persists confirmation intent, calls `POST /api/v1/drive/trash` with `expected_write_etag`
  ///    + deterministic `Idempotency-Key` (polling `GET /api/v1/jobs/{id}` on S3 `202`).
  /// 4. Clears the armed confirmation intent on any definite error (M7); consumes hold on success
  ///    and signals `.workingSet`.
  @discardableResult
  public func resolveTrashHoldConfirmDelete(
    holdId: String,
    by actor: DriveActionActor = .app,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveConflictResolutionResult {
    let (hold, signedInAccount) = try requireTrashHoldForSignedInAccount(
      holdId: holdId,
      requestedAccount: account
    )

    // H6: Re-verify active Share Links immediately before trashing so newly created
    // links (on another device or tab) are NEVER revoked silently!
    let impact = try await fetchTrashImpact(itemIds: [hold.itemId])
    let liveActiveLinks = try await fetchCurrentActiveShareLinks(
      itemId: hold.itemId,
      itemKind: hold.itemKind,
      itemPath: hold.itemPath
    )
    let confirmedShareIds = Set(hold.activeShareLinks.map(\.shareId))
    let liveShareIds = Set(liveActiveLinks.map(\.shareId))
    let hasUnconfirmedShareId = !liveShareIds.isSubset(of: confirmedShareIds)
    let countIncreased = impact.activeShareCount > hold.affectedShareCount ||
      impact.activeShareCount > hold.activeShareLinks.count
    if hasUnconfirmedShareId || countIncreased {
      let updatedAt = OutpostISO8601.format(clock())
      let mergedLinks = liveActiveLinks.isEmpty ? hold.activeShareLinks : liveActiveLinks
      let updatedHold = TrashImpactHoldRecord(
        holdId: hold.holdId,
        itemId: hold.itemId,
        itemKind: hold.itemKind,
        itemName: hold.itemName,
        itemPath: hold.itemPath,
        expectedWriteEtag: hold.expectedWriteEtag,
        activeShareLinks: mergedLinks,
        affectedShareCount: max(impact.activeShareCount, mergedLinks.count),
        createdAt: hold.createdAt,
        updatedAt: updatedAt
      )
      try trashHoldStore.upsertHold(updatedHold, account: signedInAccount, now: updatedAt)
      throw DriveConflictResolutionError.newShareLinksDetected(
        holdId: updatedHold.holdId,
        itemId: updatedHold.itemId,
        activeShareCount: updatedHold.affectedShareCount
      )
    }

    let now = OutpostISO8601.format(clock())
    let intentId = UUID().uuidString.lowercased()
    let intent = TrashHoldConfirmationIntent(
      intentId: intentId,
      holdId: hold.holdId,
      itemId: hold.itemId,
      action: .confirmTrashAndRevokeShares,
      expectedWriteEtag: hold.expectedWriteEtag,
      confirmedShareIds: hold.activeShareLinks.map(\.shareId),
      requestedAt: now,
      requestedBy: actor
    )
    try trashHoldStore.setConfirmationIntent(intent, account: signedInAccount, now: now)

    let idempotencyKey = Self.deterministicUUID(
      from: "trash_hold_confirm|\(hold.holdId)|\(hold.itemId)|\(hold.expectedWriteEtag ?? "none")"
    )
    do {
      try await executeServerTrash(
        itemId: hold.itemId,
        expectedWriteEtag: hold.expectedWriteEtag,
        idempotencyKey: idempotencyKey
      )
    } catch let err as DriveConflictResolutionError {
      // M7: Clear armed confirmation intent on definite errors (leave armed ONLY when an
      // S3 job timed out and may still finish server-side).
      if case .asyncJobTimedOut = err {
        // Keep intent armed while job may still be running.
      } else {
        _ = try? trashHoldStore.clearConfirmationIntent(
          itemId: hold.itemId,
          intentId: intentId,
          forAccount: signedInAccount,
          now: OutpostISO8601.format(clock())
        )
      }
      throw err
    } catch {
      _ = try? trashHoldStore.clearConfirmationIntent(
        itemId: hold.itemId,
        intentId: intentId,
        forAccount: signedInAccount,
        now: OutpostISO8601.format(clock())
      )
      throw error
    }

    let finishedAt = OutpostISO8601.format(clock())
    _ = try trashHoldStore.consumeConfirmation(
      itemId: hold.itemId,
      intentId: intentId,
      expectedWriteEtag: hold.expectedWriteEtag,
      forAccount: signedInAccount,
      now: finishedAt
    )
    await signalPostResolution(parentIds: [])

    return DriveConflictResolutionResult(
      id: hold.holdId,
      itemId: hold.itemId,
      action: .confirmTrashAndRevokeShares,
      resolvedAt: finishedAt
    )
  }

  /// **Keep file** for a `trash_impact_hold`: cancels the pending deletion hold cleanly
  /// without revoking any Share Links and refreshes Finder state.
  @discardableResult
  public func resolveTrashHoldKeepFile(
    holdId: String,
    by actor: DriveActionActor = .app,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveConflictResolutionResult {
    let (hold, signedInAccount) = try requireTrashHoldForSignedInAccount(
      holdId: holdId,
      requestedAccount: account
    )

    let now = OutpostISO8601.format(clock())
    try trashHoldStore.removeHold(holdId: hold.holdId, forAccount: signedInAccount, now: now)
    await signalPostResolution(parentIds: [])

    return DriveConflictResolutionResult(
      id: hold.holdId,
      itemId: hold.itemId,
      action: .keepFile,
      resolvedAt: now
    )
  }

  // MARK: - Bulk Resolution

  /// Bulk-resolves every matching item (Sync Conflicts for `.keepMine`/`.keepServer`/`.keepBoth`,
  /// or Trash-impact holds for `.confirmTrashAndRevokeShares`/`.keepFile`), continuing past
  /// per-item errors so one failed item never blocks the rest of the batch.
  @discardableResult
  public func resolveAll(
    action: DriveUnifiedResolutionAction,
    by actor: DriveActionActor = .app,
    localDeviceName: String? = nil,
    account: OutpostDriveAccountKey? = nil
  ) async -> DriveBulkConflictResolutionReport {
    let items = listConflicts(forAccount: account)
    let targets = items.filter { $0.allowedActions.contains(action) }

    var resolved: [DriveConflictResolutionResult] = []
    var failures: [DriveConflictResolutionFailure] = []
    for item in targets {
      do {
        let result = try await resolve(
          id: item.id,
          action: action,
          by: actor,
          localDeviceName: localDeviceName,
          account: account
        )
        resolved.append(result)
      } catch {
        failures.append(
          DriveConflictResolutionFailure(
            id: item.id,
            itemId: item.itemId,
            message: error.localizedDescription
          )
        )
      }
    }

    return DriveBulkConflictResolutionReport(
      action: action,
      resolved: resolved,
      failures: failures
    )
  }

  // MARK: - Account Verification & Lookup Helpers

  private func verifySignedInAccountMatches(
    expected: OutpostDriveAccountKey,
    requestedAccount: OutpostDriveAccountKey?
  ) throws -> OutpostDriveAccountKey {
    guard let signedIn = httpClient.currentAuthenticatedAccount() else {
      throw DriveConflictResolutionError.accountMismatch(expected: expected, signedIn: nil)
    }
    if signedIn != expected {
      throw DriveConflictResolutionError.accountMismatch(expected: expected, signedIn: signedIn)
    }
    if let requestedAccount, requestedAccount != signedIn {
      throw DriveConflictResolutionError.accountMismatch(expected: requestedAccount, signedIn: signedIn)
    }
    return signedIn
  }

  private func requireSyncConflictEnvelope(
    conflictId: String,
    requestedAccount: OutpostDriveAccountKey?
  ) throws -> FileProviderConflictEnvelope {
    let all = conflictHandoffStore.listConflictEnvelopes()
    guard let match = all.first(where: { $0.conflictId == conflictId }) else {
      throw DriveConflictResolutionError.conflictNotFound(conflictId)
    }
    let envelopeAccount = OutpostDriveAccountKey(instanceUrl: match.instanceUrl, userId: match.userId)
    if let requestedAccount, requestedAccount != envelopeAccount {
      throw DriveConflictResolutionError.accountMismatch(
        expected: envelopeAccount,
        signedIn: httpClient.currentAuthenticatedAccount()
      )
    }
    return match
  }

  private func requireTrashHoldForSignedInAccount(
    holdId: String,
    requestedAccount: OutpostDriveAccountKey?
  ) throws -> (hold: TrashImpactHoldRecord, signedInAccount: OutpostDriveAccountKey) {
    guard let doc = trashHoldStore.load(forAccount: nil),
          let hold = doc.holds.values.first(where: { $0.holdId == holdId }) else {
      throw DriveConflictResolutionError.conflictNotFound(holdId)
    }
    guard let signedIn = httpClient.currentAuthenticatedAccount() else {
      throw DriveConflictResolutionError.accountMismatch(
        expected: doc.account ?? requestedAccount ?? OutpostDriveAccountKey(instanceUrl: "", userId: ""),
        signedIn: nil
      )
    }
    if let docAccount = doc.account, docAccount != signedIn {
      throw DriveConflictResolutionError.accountMismatch(expected: docAccount, signedIn: signedIn)
    }
    if let requestedAccount, requestedAccount != signedIn {
      throw DriveConflictResolutionError.accountMismatch(expected: requestedAccount, signedIn: signedIn)
    }
    return (hold, signedIn)
  }

  private func makeSummary(from env: FileProviderConflictEnvelope) -> DriveSyncConflictSummary {
    let localPath = env.localVersion.relativePath.flatMap { try? validatedStagedURL(relativePath: $0).path }
    let serverPath = env.serverVersion?.relativePath.flatMap { try? validatedStagedURL(relativePath: $0).path }
    return DriveSyncConflictSummary(
      conflictId: env.conflictId,
      itemId: env.itemId,
      itemKind: env.itemKind == .folder ? .folder : .file,
      itemName: env.itemName,
      itemPath: env.itemPath,
      parentId: env.parentId,
      destinationId: env.destinationId,
      previousName: env.previousName,
      conflictKind: env.conflictKind,
      mutationKind: env.mutationKind,
      allowedActions: DriveSyncConflictSummary.allowedActions(for: env.mutationKind),
      mimeType: env.mimeType,
      createdAt: env.createdAt,
      localModifiedAt: env.localVersion.modifiedAt,
      localByteSize: env.localVersion.byteSize,
      localContentSha256: env.localVersion.contentSha256,
      localTextPreview: env.localVersion.contentText,
      localDeviceName: env.localVersion.deviceName,
      localFilePath: localPath,
      serverModifiedAt: env.serverVersion?.modifiedAt,
      serverByteSize: env.serverVersion?.byteSize,
      serverContentSha256: env.serverVersion?.contentSha256,
      serverTextPreview: env.serverVersion?.contentText,
      serverWriteEtag: env.serverVersion?.writeEtag,
      serverLastModifiedDeviceName: env.serverVersion?.lastModifiedDeviceName,
      serverLastModifiedSource: env.serverVersion?.lastModifiedSource,
      serverFilePath: serverPath
    )
  }

  private func resolveLocalFileURL(for env: FileProviderConflictEnvelope) throws -> URL {
    guard let rel = env.localVersion.relativePath else {
      throw DriveConflictResolutionError.missingStagedLocalFile(conflictId: env.conflictId)
    }
    let resolved = try validatedStagedURL(relativePath: rel)
    guard FileManager.default.fileExists(atPath: resolved.path) else {
      throw DriveConflictResolutionError.missingStagedLocalFile(conflictId: env.conflictId)
    }
    return resolved
  }

  private func validatedStagedURL(relativePath: String) throws -> URL {
    let root = conflictHandoffStore.rootDirectoryURL.standardizedFileURL.resolvingSymlinksInPath()
    let candidate = root.appendingPathComponent(relativePath, isDirectory: false)
      .standardizedFileURL.resolvingSymlinksInPath()
    let rootPrefix = root.path.hasSuffix("/") ? root.path : "\(root.path)/"
    guard candidate.path.hasPrefix(rootPrefix) else {
      throw DriveConflictResolutionError.invalidStagedFilePath(relativePath)
    }
    return candidate
  }

  private func resolveCanonicalServerTargetForIntent(
    envelope: FileProviderConflictEnvelope
  ) async -> (itemId: String, writeETag: String?) {
    if envelope.itemId.hasPrefix(FileProviderConstants.pendingItemPrefix),
       let colliding = try? await findCollidingServerItem(parentId: envelope.parentId, name: envelope.itemName) {
      return (
        colliding.id,
        FileProviderItemMetadata.normalizedStrongETag(colliding.writeETag) ?? envelope.serverVersion?.writeEtag
      )
    }
    return (envelope.itemId, envelope.serverVersion?.writeEtag)
  }

  // MARK: - Server Drive API Helpers

  private func fetchServerItemIfPresent(itemId: String) async throws -> FileProviderDriveItem? {
    do {
      let (resp, _) = try await httpClient.send(
        method: "GET",
        apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(itemId))"
      )
      if (200...299).contains(resp.statusCode) {
        let decoded = try JSONDecoder().decode(FileProviderDriveItem.self, from: resp.body)
        let headerETag = FileProviderItemMetadata.normalizedStrongETag(resp.headerValue("ETag"))
        if decoded.writeETag == nil, let headerETag {
          return FileProviderDriveItem(
            id: decoded.id,
            parentId: decoded.parentId,
            name: decoded.name,
            kind: decoded.kind,
            sizeBytes: decoded.sizeBytes,
            modifiedAt: decoded.modifiedAt,
            path: decoded.path,
            mimeType: decoded.mimeType,
            writeETag: headerETag,
            contentSha256: decoded.contentSha256,
            lastModifiedDeviceName: decoded.lastModifiedDeviceName,
            lastModifiedSource: decoded.lastModifiedSource,
            starred: decoded.starred,
            hidden: decoded.hidden
          )
        }
        return decoded
      }
      if resp.statusCode == 404 {
        return nil
      }
      throw DriveConflictResolutionError.apiError(httpClient.mapErrorResponse(resp))
    } catch let err as DriveConflictResolutionError {
      throw err
    } catch let apiErr as DriveAPIError {
      throw DriveConflictResolutionError.apiError(apiErr)
    } catch {
      throw DriveConflictResolutionError.apiError(.invalidResponse(error.localizedDescription))
    }
  }

  private func findCollidingServerItem(
    parentId: String?,
    name: String
  ) async throws -> FileProviderDriveItem? {
    var cursor: String? = nil
    var seenCursors = Set<String>()
    let normalizedTarget = name.precomposedStringWithCanonicalMapping.lowercased()

    for _ in 0..<Self.maxListingPages {
      var queryItems = [
        URLQueryItem(name: "show_hidden", value: "true"),
        URLQueryItem(name: "limit", value: "200"),
      ]
      if let parentId, !parentId.isEmpty {
        queryItems.append(URLQueryItem(name: "parent_id", value: parentId))
      }
      if let cursor, !cursor.isEmpty {
        queryItems.append(URLQueryItem(name: "cursor", value: cursor))
      }

      let resp: FileProviderHttpResponse
      do {
        let (r, _) = try await httpClient.send(
          method: "GET",
          apiPath: "/api/v1/drive/items",
          queryItems: queryItems
        )
        resp = r
      } catch let apiErr as DriveAPIError {
        throw DriveConflictResolutionError.apiError(apiErr)
      }

      if resp.statusCode == 404 {
        return nil
      }
      guard (200...299).contains(resp.statusCode) else {
        throw DriveConflictResolutionError.apiError(httpClient.mapErrorResponse(resp))
      }

      struct ListingPage: Decodable {
        let items: [FileProviderDriveItem]?
        let nextCursor: String?
        let hasMore: Bool?
        enum CodingKeys: String, CodingKey {
          case items
          case nextCursor = "next_cursor"
          case hasMore = "has_more"
        }
      }
      let page: ListingPage
      do {
        page = try JSONDecoder().decode(ListingPage.self, from: resp.body)
      } catch {
        throw DriveConflictResolutionError.apiError(.invalidResponse(error.localizedDescription))
      }

      let items = page.items ?? []
      if let exact = items.first(where: { $0.name == name }) {
        return exact
      }
      if let caseFolded = items.first(where: { $0.name.precomposedStringWithCanonicalMapping.lowercased() == normalizedTarget }) {
        return caseFolded
      }

      guard page.hasMore == true,
            let next = page.nextCursor?.trimmingCharacters(in: .whitespacesAndNewlines),
            !next.isEmpty,
            seenCursors.insert(next).inserted else {
        return nil
      }
      cursor = next
    }
    return nil
  }

  private func createServerFolder(
    name: String,
    parentId: String?,
    reuseExisting: Bool,
    idempotencyKey: String
  ) async throws -> FileProviderDriveItem {
    var payload: [String: Any] = [
      "name": name,
      "reuse_existing": reuseExisting,
    ]
    if let parentId, !parentId.isEmpty {
      payload["parent_id"] = parentId
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    let resp: FileProviderHttpResponse
    do {
      let (r, _) = try await httpClient.send(
        method: "POST",
        apiPath: "/api/v1/drive/items/folders",
        headers: [
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        ],
        body: body
      )
      resp = r
    } catch let apiErr as DriveAPIError {
      throw DriveConflictResolutionError.apiError(apiErr)
    }

    guard (200...299).contains(resp.statusCode) else {
      throw DriveConflictResolutionError.apiError(httpClient.mapErrorResponse(resp))
    }
    do {
      return try JSONDecoder().decode(FileProviderDriveItem.self, from: resp.body)
    } catch {
      throw DriveConflictResolutionError.apiError(.invalidResponse(error.localizedDescription))
    }
  }

  private func renameServerItem(
    itemId: String,
    newName: String,
    ifMatch: String?,
    idempotencyKey: String
  ) async throws -> FileProviderDriveItem {
    let body = try JSONSerialization.data(withJSONObject: ["name": newName], options: [.sortedKeys])
    var headers: [String: String] = [
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    ]
    if let ifMatch, let strong = FileProviderItemMetadata.normalizedStrongETag(ifMatch) {
      headers["If-Match"] = strong
    }
    let resp: FileProviderHttpResponse
    do {
      let (r, _) = try await httpClient.send(
        method: "PATCH",
        apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(itemId))",
        headers: headers,
        body: body
      )
      resp = r
    } catch let apiErr as DriveAPIError {
      throw DriveConflictResolutionError.apiError(apiErr)
    }

    guard (200...299).contains(resp.statusCode) else {
      let mapped = httpClient.mapErrorResponse(resp)
      if case .versionConflict(let currentETag, _) = mapped {
        throw DriveConflictResolutionError.serverVersionChangedAgain(itemId: itemId, currentETag: currentETag)
      }
      throw DriveConflictResolutionError.apiError(mapped)
    }
    do {
      return try JSONDecoder().decode(FileProviderDriveItem.self, from: resp.body)
    } catch {
      throw DriveConflictResolutionError.apiError(.invalidResponse(error.localizedDescription))
    }
  }

  private func moveServerItem(
    itemId: String,
    destinationId: String?,
    expectedWriteEtag: String?,
    idempotencyKey: String
  ) async throws -> String? {
    var payload: [String: Any] = [
      "item_ids": [itemId],
      "operation": "move",
    ]
    if let destinationId, !destinationId.isEmpty {
      payload["destination_id"] = destinationId
    }
    if let expectedWriteEtag, let strong = FileProviderItemMetadata.normalizedStrongETag(expectedWriteEtag) {
      payload["expected_write_etag"] = [itemId: strong]
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    let resp: FileProviderHttpResponse
    do {
      let (r, _) = try await httpClient.send(
        method: "POST",
        apiPath: "/api/v1/drive/items/transfer",
        headers: [
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        ],
        body: body
      )
      resp = r
    } catch let apiErr as DriveAPIError {
      throw DriveConflictResolutionError.apiError(apiErr)
    }

    if resp.statusCode == 202 {
      let jobObj = (try? JSONSerialization.jsonObject(with: resp.body)) as? [String: Any]
      guard let jobId = (jobObj?["job_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !jobId.isEmpty else {
        throw DriveConflictResolutionError.apiError(.invalidResponse("202 Accepted missing job_id"))
      }
      try await waitForAsyncJobCompletion(jobId: jobId)
      return nil
    }

    guard (200...299).contains(resp.statusCode) else {
      let mapped = httpClient.mapErrorResponse(resp)
      if case .versionConflict(let currentETag, _) = mapped {
        throw DriveConflictResolutionError.serverVersionChangedAgain(itemId: itemId, currentETag: currentETag)
      }
      throw DriveConflictResolutionError.apiError(mapped)
    }

    struct TransferResp: Decodable {
      let items: [FileProviderDriveItem]?
    }
    let decoded = try? JSONDecoder().decode(TransferResp.self, from: resp.body)
    return decoded?.items?.first(where: { $0.id == itemId })?.writeETag
  }

  private func fetchTrashImpact(itemIds: [String]) async throws -> (activeShareCount: Int, affectedItemCount: Int) {
    let body = try JSONSerialization.data(withJSONObject: ["item_ids": itemIds], options: [.sortedKeys])
    let resp: FileProviderHttpResponse
    do {
      let (r, _) = try await httpClient.send(
        method: "POST",
        apiPath: "/api/v1/drive/trash/impact",
        headers: ["Content-Type": "application/json"],
        body: body
      )
      resp = r
    } catch let apiErr as DriveAPIError {
      throw DriveConflictResolutionError.apiError(apiErr)
    }

    if resp.statusCode == 404 {
      return (0, 0)
    }
    guard (200...299).contains(resp.statusCode) else {
      throw DriveConflictResolutionError.apiError(httpClient.mapErrorResponse(resp))
    }
    let obj = (try? JSONSerialization.jsonObject(with: resp.body)) as? [String: Any]
    let activeCount = (obj?["active_share_count"] as? NSNumber)?.intValue ?? 0
    let affectedCount = (obj?["affected_item_count"] as? NSNumber)?.intValue ?? 0
    return (activeCount, affectedCount)
  }

  private func fetchCurrentActiveShareLinks(
    itemId: String,
    itemKind: DriveItemKind,
    itemPath: String?
  ) async throws -> [TrashImpactShareLinkSummary] {
    let shareService = DriveShareLinkService(httpClient: httpClient)
    let links: [DriveShareLink]
    do {
      if itemKind == .file {
        links = try await shareService.listShareLinks(lifecycle: .current, itemId: itemId)
      } else {
        // For folders, list workspace current shares and include the folder itself plus any
        // descendant share matching the folder path prefix.
        let allCurrent = try await shareService.listShareLinks(lifecycle: .current, itemId: nil)
        let folderPrefix = itemPath?.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        links = allCurrent.filter { link in
          if link.itemId == itemId { return true }
          guard let folderPrefix, !folderPrefix.isEmpty,
                let linkPath = link.itemPath?.trimmingCharacters(in: CharacterSet(charactersIn: "/")) else {
            return false
          }
          return linkPath == folderPrefix || linkPath.hasPrefix("\(folderPrefix)/")
        }
      }
    } catch DriveShareLinkError.itemNotFound {
      return []
    } catch let err as DriveShareLinkError {
      if case .apiError(let apiErr) = err {
        throw DriveConflictResolutionError.apiError(apiErr)
      }
      throw DriveConflictResolutionError.apiError(.networkError(err.localizedDescription))
    }

    return links
      .filter { $0.status.isActive }
      .map { link in
        TrashImpactShareLinkSummary(
          shareId: link.id,
          label: link.label.isEmpty ? nil : link.label,
          itemId: link.itemId,
          itemPath: link.itemPath,
          expiresAt: link.expiresAt
        )
      }
  }

  private func executeServerTrash(
    itemId: String,
    expectedWriteEtag: String?,
    idempotencyKey: String
  ) async throws {
    var payload: [String: Any] = ["item_ids": [itemId]]
    if let etag = FileProviderItemMetadata.normalizedStrongETag(expectedWriteEtag) {
      payload["expected_write_etag"] = [itemId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])

    let response: FileProviderHttpResponse
    do {
      let (resp, _) = try await httpClient.send(
        method: "POST",
        apiPath: "/api/v1/drive/trash",
        headers: [
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        ],
        body: body
      )
      response = resp
    } catch let apiErr as DriveAPIError {
      throw DriveConflictResolutionError.apiError(apiErr)
    }

    if response.statusCode == 204 || response.statusCode == 404 {
      return
    }
    if response.statusCode == 202 {
      let jobObj = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
      guard let jobId = (jobObj?["job_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !jobId.isEmpty else {
        throw DriveConflictResolutionError.apiError(.invalidResponse("202 Accepted missing job_id"))
      }
      try await waitForAsyncJobCompletion(jobId: jobId)
      return
    }
    let mapped = httpClient.mapErrorResponse(response)
    if case .versionConflict(let currentETag, _) = mapped {
      throw DriveConflictResolutionError.serverVersionChangedAgain(itemId: itemId, currentETag: currentETag)
    }
    throw DriveConflictResolutionError.apiError(mapped)
  }

  private func uploadStagedFile(
    fileURL: URL,
    fileName: String,
    parentId: String?,
    collision: String?,
    ifMatch: String?,
    idempotencyKey: String
  ) async throws -> (itemId: String, writeETag: String?) {
    let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
    let fileSize = (attrs[.size] as? NSNumber)?.int64Value ?? 0

    if fileSize > simpleUploadThresholdBytes {
      do {
        let result = try await httpClient.uploadFileViaTus(
          sourceURL: fileURL,
          fileName: fileName,
          parentId: parentId,
          collision: collision,
          ifMatch: ifMatch,
          idempotencyKey: idempotencyKey,
          chunkSizeBytes: tusChunkSizeBytes
        )
        return (result.itemId, result.etag)
      } catch let apiErr as DriveAPIError {
        if case .versionConflict(let currentETag, _) = apiErr {
          throw DriveConflictResolutionError.serverVersionChangedAgain(
            itemId: fileName,
            currentETag: currentETag
          )
        }
        throw DriveConflictResolutionError.apiError(apiErr)
      }
    }

    var queryItems = [URLQueryItem(name: "name", value: fileName)]
    if let parentId, !parentId.isEmpty {
      queryItems.append(URLQueryItem(name: "parent_id", value: parentId))
    }
    if let collision, !collision.isEmpty {
      queryItems.append(URLQueryItem(name: "collision", value: collision))
    }
    var headers: [String: String] = [
      "Idempotency-Key": idempotencyKey,
    ]
    if let ifMatch, let strong = FileProviderItemMetadata.normalizedStrongETag(ifMatch) {
      headers["If-Match"] = strong
    }

    let response: FileProviderHttpResponse
    do {
      let (resp, _) = try await httpClient.uploadFile(
        apiPath: "/api/v1/drive/items/upload",
        queryItems: queryItems,
        headers: headers,
        fileURL: fileURL
      )
      response = resp
    } catch let apiErr as DriveAPIError {
      throw DriveConflictResolutionError.apiError(apiErr)
    }

    guard (200...299).contains(response.statusCode) else {
      let mapped = httpClient.mapErrorResponse(response)
      if case .versionConflict(let currentETag, _) = mapped {
        throw DriveConflictResolutionError.serverVersionChangedAgain(
          itemId: fileName,
          currentETag: currentETag
        )
      }
      throw DriveConflictResolutionError.apiError(mapped)
    }

    let obj = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
    let itemId = (obj?["id"] as? String) ?? ""
    let etag = FileProviderItemMetadata.normalizedStrongETag(obj?["write_etag"] as? String)
      ?? FileProviderItemMetadata.normalizedStrongETag(obj?["etag"] as? String)
      ?? FileProviderItemMetadata.normalizedStrongETag(response.headerValue("ETag"))
    return (itemId, etag)
  }

  private func waitForAsyncJobCompletion(jobId: String) async throws {
    for attempt in 0..<Self.maxJobPollAttempts {
      let response: FileProviderHttpResponse
      do {
        let (resp, _) = try await httpClient.send(
          method: "GET",
          apiPath: "/api/v1/jobs/\(percentEncodePathSegment(jobId))"
        )
        response = resp
      } catch let apiErr as DriveAPIError {
        throw DriveConflictResolutionError.apiError(apiErr)
      }

      guard (200...299).contains(response.statusCode) else {
        throw DriveConflictResolutionError.apiError(httpClient.mapErrorResponse(response))
      }

      let obj = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
      let status = ((obj?["status"] as? String) ?? "").lowercased()
      if status == "succeeded" || status == "completed" {
        return
      }
      if status == "failed" || status == "cancelled" || status == "canceled" {
        let errMsg = (obj?["last_error"] as? String)
          ?? (obj?["error"] as? String)
          ?? "Job ended with status '\(status)'."
        throw DriveConflictResolutionError.asyncJobFailed(jobId: jobId, message: errMsg)
      }
      try await jobPollWaiter(attempt)
    }
    throw DriveConflictResolutionError.asyncJobTimedOut(jobId: jobId)
  }

  private func signalPostResolution(parentIds: [String?]) async {
    _ = try? await xpcClient?.notifyControlStateChanged()
    try? await domainController.signalErrorResolved(NSFileProviderError(.cannotSynchronize))
    var seen = Set<String>()
    for rawParent in parentIds {
      guard let parentId = rawParent, !parentId.isEmpty, seen.insert(parentId).inserted else { continue }
      try? await domainController.signalContainer(NSFileProviderItemIdentifier(parentId))
    }
    try? await domainController.signalWorkingSet()
  }

  private func percentEncodePathSegment(_ raw: String) -> String {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "/")
    return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
  }

  /// Derives a deterministic RFC 4122 v5-shaped UUID from `seed` so retrying Keep Both /
  /// Keep Mine / Trash after a lost response or partial failure sends the same valid UUID
  /// `Idempotency-Key` instead of creating duplicate server copies (M3).
  static func deterministicUUID(from seed: String) -> String {
    var bytes = Array(SHA256.hash(data: Data(seed.utf8)).prefix(16))
    bytes[6] = (bytes[6] & 0x0F) | 0x50 // version 5
    bytes[8] = (bytes[8] & 0x3F) | 0x80 // RFC 4122 variant
    let hex = bytes.map { String(format: "%02x", $0) }.joined()
    let i1 = hex.index(hex.startIndex, offsetBy: 8)
    let i2 = hex.index(i1, offsetBy: 4)
    let i3 = hex.index(i2, offsetBy: 4)
    let i4 = hex.index(i3, offsetBy: 4)
    return "\(hex[..<i1])-\(hex[i1..<i2])-\(hex[i2..<i3])-\(hex[i3..<i4])-\(hex[i4...])"
  }
}
