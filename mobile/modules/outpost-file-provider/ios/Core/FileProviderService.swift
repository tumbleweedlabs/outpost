import Foundation
import UniformTypeIdentifiers

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

/// Core pure-Swift engine backing `OutpostFileProvider` (`NSFileProviderReplicatedExtension`).
///
/// Self-contained (`ADR-0036` / `ADR-0039`): never opens app-private SQLite databases;
/// talks directly to the signed-in Outpost `Instance` using `OutpostAuthStoreCore`,
/// streams downloads and uploads via file URLs within the ~15–20 MB Jetsam budget, uses
/// `OutpostTus` for large (`>5 MiB`) uploads, queues unified offline Drive mutations
/// (file creates, file edits, folder creates, renames, moves, and Trash-only deletes with
/// `POST /api/v1/drive/trash/impact` active Share-Link holds) in causal dependency order
/// with `write_etag` and temp-ID chaining, polls S3 `202 Accepted` jobs with bounded
/// backoff, self-heals identical `412`/`409` edits via `content_sha256` (or streaming
/// byte comparison fallback), hands off genuine conflicts to the main app via the shared
/// `outpost-files-provider-conflicts` App Group channel, and preserves capability
/// fallbacks (`drive_mutation_preconditions` and `drive_write_etag`) on older `Instance`s.
public final class FileProviderService: @unchecked Sendable {
  public let profile: OutpostClientProfile
  public let protocolRevision: Int
  public let authStore: OutpostAuthStoreCore
  public let httpClient: FileProviderHttpClient
  public let stateStore: FileProviderStateStore
  public let conflictHandoffStore: FileProviderConflictHandoffStore
  public let trashHoldCoordinator: FileProviderTrashHoldCoordinating?
  public let backgroundUploader: FileProviderBackgroundUploader
  public let simpleUploadThresholdBytes: Int64
  public let tusChunkSizeBytes: Int
  public let jobPollMaxDurationSeconds: TimeInterval
  public let jobPollScheduleSeconds: [TimeInterval]
  private let localDeviceName: @Sendable () -> String
  private let clock: @Sendable () -> Date
  private let sleep: @Sendable (TimeInterval) -> Void
  private let generateId: @Sendable () -> String
  private let onParentRefreshNeeded: (@Sendable (String?) -> Void)?
  private let onAuthRevoked: (@Sendable (DriveRevocationAction) -> Void)?
  private let replayLock = NSLock()

  public init(
    authStore: OutpostAuthStoreCore,
    httpClient: FileProviderHttpClient = URLSessionFileProviderHttpClient(),
    stateStore: FileProviderStateStore,
    conflictHandoffStore: FileProviderConflictHandoffStore? = nil,
    trashHoldCoordinator: FileProviderTrashHoldCoordinating? = nil,
    backgroundUploader: FileProviderBackgroundUploader = UnavailableFileProviderUploader(),
    profile: OutpostClientProfile? = nil,
    protocolRevision: Int = FileProviderConstants.defaultProtocolRevision,
    simpleUploadThresholdBytes: Int64 = FileProviderConstants.simpleUploadThresholdBytes,
    tusChunkSizeBytes: Int = FileProviderTusUploadRequest.defaultChunkSizeBytes,
    jobPollMaxDurationSeconds: TimeInterval = FileProviderConstants.jobPollMaxDurationSeconds,
    jobPollScheduleSeconds: [TimeInterval] = FileProviderConstants.jobPollScheduleSeconds,
    localDeviceName: (@Sendable () -> String)? = nil,
    clock: @escaping @Sendable () -> Date = { Date() },
    sleep: @escaping @Sendable (TimeInterval) -> Void = { interval in
      if interval > 0 {
        Thread.sleep(forTimeInterval: interval)
      }
    },
    generateId: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() },
    onParentRefreshNeeded: (@Sendable (String?) -> Void)? = nil,
    onAuthRevoked: (@Sendable (DriveRevocationAction) -> Void)? = nil
  ) {
    let resolvedProfile = profile ?? authStore.profile
    self.profile = resolvedProfile
    self.protocolRevision = protocolRevision
    self.authStore = authStore
    self.httpClient = httpClient
    self.stateStore = stateStore
    self.conflictHandoffStore = conflictHandoffStore ?? FileProviderConflictHandoffStore(
      rootDirectoryURL: stateStore.rootDirectoryURL
        .deletingLastPathComponent()
        .appendingPathComponent(FileProviderConstants.conflictHandoffDirectoryName, isDirectory: true)
    )
    if let trashHoldCoordinator {
      self.trashHoldCoordinator = trashHoldCoordinator
    } else if resolvedProfile == .drive {
      self.trashHoldCoordinator = FileProviderTrashHoldStore(
        rootDirectoryURL: stateStore.rootDirectoryURL
          .deletingLastPathComponent()
          .appendingPathComponent(FileProviderTrashHoldStore.subdirectoryName, isDirectory: true)
      )
    } else {
      self.trashHoldCoordinator = nil
    }
    self.backgroundUploader = backgroundUploader
    self.simpleUploadThresholdBytes = simpleUploadThresholdBytes
    self.tusChunkSizeBytes = max(1, tusChunkSizeBytes)
    self.jobPollMaxDurationSeconds = jobPollMaxDurationSeconds
    self.jobPollScheduleSeconds = jobPollScheduleSeconds
    self.localDeviceName = localDeviceName ?? {
      FileProviderService.defaultLocalDeviceName(profile: resolvedProfile)
    }
    self.clock = clock
    self.sleep = sleep
    self.generateId = generateId
    self.onParentRefreshNeeded = onParentRefreshNeeded
    self.onAuthRevoked = onAuthRevoked
  }

  public static func fromBundle(
    _ bundle: Bundle = .main,
    profile: OutpostClientProfile = .mobile,
    sessionFactory: OutpostURLSessionFactoring = OutpostURLSessionFactory(),
    backgroundUploader: FileProviderBackgroundUploader? = nil,
    trashHoldCoordinator: FileProviderTrashHoldCoordinating? = nil,
    onParentRefreshNeeded: (@Sendable (String?) -> Void)? = nil,
    onAuthRevoked: (@Sendable (DriveRevocationAction) -> Void)? = nil
  ) -> FileProviderService {
    let authStore = OutpostAuthStoreCore.fromBundle(
      bundle,
      profile: profile,
      sessionFactory: sessionFactory
    )
    let transferMode: FileProviderTransferMode = (profile == .drive) ? .drive : .mobile
    let httpClient = URLSessionFileProviderHttpClient(
      mode: transferMode,
      sessionFactory: sessionFactory
    )
    let resolvedUploader: FileProviderBackgroundUploader
    if let backgroundUploader {
      resolvedUploader = backgroundUploader
    } else if profile == .drive {
      let tokenProvider = AuthStoreStreamingTusTokenProvider(authStore: authStore)
      resolvedUploader = StreamingTusFileProviderUploader(
        tokenProvider: tokenProvider,
        protocolHeaderName: profile.protocolHeaderName,
        sessionFactory: sessionFactory
      )
    } else {
      resolvedUploader = UnavailableFileProviderUploader()
    }
    let resolvedTrashHoldCoordinator: FileProviderTrashHoldCoordinating? = trashHoldCoordinator
      ?? (profile == .drive ? FileProviderTrashHoldStore.fromBundle(bundle, profile: .drive) : nil)
    return FileProviderService(
      authStore: authStore,
      httpClient: httpClient,
      stateStore: FileProviderStateStore.fromBundle(bundle, profile: profile),
      conflictHandoffStore: FileProviderConflictHandoffStore.fromBundle(bundle, profile: profile),
      trashHoldCoordinator: resolvedTrashHoldCoordinator,
      backgroundUploader: resolvedUploader,
      profile: profile,
      onParentRefreshNeeded: onParentRefreshNeeded,
      onAuthRevoked: onAuthRevoked
    )
  }

  public static func defaultLocalDeviceName(
    profile: OutpostClientProfile = .mobile,
    hostName: String = ProcessInfo.processInfo.hostName
  ) -> String {
    let host = hostName.trimmingCharacters(in: .whitespacesAndNewlines)
    if !host.isEmpty {
      return host
    }
    return profile.defaultFallbackDeviceName
  }

  // MARK: - Capabilities & Auth

  private func matchedSharedCapabilities() -> SharedCapabilitiesMetadata? {
    let marker = authStore.getSignInMarker()
    guard marker.signedIn,
          let markerUrl = marker.instanceUrl,
          let normalizedMarkerOrigin = FileProviderInstanceURLResolver.normalizeOrigin(markerUrl),
          let caps = authStore.getSharedCapabilities(),
          let normalizedCapsOrigin = FileProviderInstanceURLResolver.normalizeOrigin(caps.instanceUrl),
          normalizedMarkerOrigin == normalizedCapsOrigin else {
      return nil
    }
    return caps
  }

  /// Write operations are enabled strictly when signed in AND the shared server
  /// capability snapshot for the signed-in Instance advertises `drive_write_etag` (ADR-0037).
  public func isWriteEnabled() -> Bool {
    matchedSharedCapabilities()?.hasCapability(FileProviderConstants.driveWriteETagCapability) ?? false
  }

  /// Offline structural Drive mutations (rename, move, Trash delete) and per-item
  /// precondition headers/payloads require `drive_mutation_preconditions` (ADR-0037 / ADR-0039).
  public func supportsMutationPreconditions() -> Bool {
    guard let caps = matchedSharedCapabilities() else {
      return false
    }
    return caps.hasCapability(FileProviderConstants.driveWriteETagCapability)
      && caps.hasCapability(FileProviderConstants.driveMutationPreconditionsCapability)
  }

  public func clearState() throws {
    var firstError: Error?
    do {
      try stateStore.clearAll()
    } catch {
      firstError = error
    }
    do {
      try conflictHandoffStore.clearAll()
    } catch {
      if firstError == nil {
        firstError = error
      }
    }
    if let firstError {
      throw firstError
    }
  }

  /// Signals enumerator refresh. In `.drive` mode (macOS replicated extension),
  /// signals target `.workingSet` exclusively; in `.mobile` mode, preserves per-parent
  /// refresh signaling.
  private func signalEnumeratorRefresh(parentId: String?) {
    if profile == .drive {
      onParentRefreshNeeded?(FileProviderConstants.workingSetIdentifier)
    } else {
      onParentRefreshNeeded?(parentId)
    }
  }

  private func asServerUnreachable(_ error: Error) -> FileProviderError {
    if let fpError = error as? FileProviderError, case .serverUnreachable = fpError {
      return fpError
    }
    return .serverUnreachable(error.localizedDescription)
  }

  /// Clears local File Provider state on auth failure strictly in `.mobile` mode
  /// (iOS single-wipe). In `.drive` mode, durable state and unresolved conflicts must
  /// survive `lock` and transient auth mismatches until explicit teardown (`ADR-0039`).
  private func clearStateIfMobile() {
    if profile == .mobile {
      try? clearState()
    }
  }

  private func routeDriveRevocation(_ action: DriveRevocationAction) {
    if profile == .drive {
      onAuthRevoked?(action)
    }
  }

  private func notifyPendingDriveRevocationIfPresent() throws {
    guard profile == .drive else { return }
    switch authStore.readPendingRevocationMarkerStatus() {
    case .present(let pending):
      onAuthRevoked?(pending.action)
    case .corrupted(let detail):
      throw FileProviderError.configurationError(detail)
    case .none:
      break
    }
  }

  private func appTooOldDefaultMessage() -> String {
    profile == .drive
      ? "Update Outpost Drive to connect to this Outpost server."
      : "Update Outpost to connect to this Outpost server."
  }

  private func requireAuthenticated() throws -> FileProviderAuthHelper.AuthenticatedContext {
    switch FileProviderAuthHelper.acquireAccessToken(
      authStore: authStore,
      now: clock(),
      protocolRevision: protocolRevision
    ) {
    case .ready(let context):
      return context
    case .unauthenticated:
      clearStateIfMobile()
      throw FileProviderError.notAuthenticated
    case .revoked(let action):
      routeDriveRevocation(action)
      throw FileProviderError.notAuthenticated
    case .appTooOld(let minRev, let serverVersion):
      throw FileProviderError.appTooOld(
        minProtocolRevision: minRev,
        serverVersion: serverVersion,
        message: appTooOldDefaultMessage()
      )
    case .configurationError(let message):
      throw FileProviderError.configurationError(message)
    case .transientFailure(let message):
      throw FileProviderError.serverUnreachable(message)
    }
  }

  private func requireWriteEnabled() throws -> FileProviderAuthHelper.AuthenticatedContext {
    let context = try requireAuthenticated()
    guard isWriteEnabled() else {
      throw FileProviderError.readOnlyServer
    }
    return context
  }

  /// Acquires an authenticated write context, falling back to an offline-only signed-in
  /// context when the access token has expired while disconnected (iOS `.mobile` only).
  /// In `.drive` mode, transient/offline failures always throw `.serverUnreachable`.
  private func acquireWriteContextAllowingOffline() throws -> (
    context: FileProviderAuthHelper.AuthenticatedContext,
    offlineOnly: Bool
  ) {
    let marker = authStore.getSignInMarker()
    guard marker.signedIn else {
      try notifyPendingDriveRevocationIfPresent()
      clearStateIfMobile()
      throw FileProviderError.notAuthenticated
    }
    guard isWriteEnabled() else {
      throw FileProviderError.readOnlyServer
    }
    switch FileProviderAuthHelper.acquireAccessToken(
      authStore: authStore,
      now: clock(),
      protocolRevision: protocolRevision
    ) {
    case .ready(let context):
      return (context, false)
    case .unauthenticated:
      clearStateIfMobile()
      throw FileProviderError.notAuthenticated
    case .revoked(let action):
      routeDriveRevocation(action)
      throw FileProviderError.notAuthenticated
    case .appTooOld(let minRev, let serverVersion):
      if profile == .mobile, case .ok(let record) = authStore.readCredentials() {
        return (
          FileProviderAuthHelper.AuthenticatedContext(
            instanceUrl: record.instanceUrl,
            accessToken: "",
            userId: marker.userId
          ),
          true
        )
      }
      throw FileProviderError.appTooOld(
        minProtocolRevision: minRev,
        serverVersion: serverVersion,
        message: appTooOldDefaultMessage()
      )
    case .configurationError(let message):
      throw FileProviderError.configurationError(message)
    case .transientFailure(let message):
      if profile == .drive {
        throw FileProviderError.serverUnreachable(message)
      }
      if case .ok(let record) = authStore.readCredentials() {
        return (
          FileProviderAuthHelper.AuthenticatedContext(
            instanceUrl: record.instanceUrl,
            accessToken: "",
            userId: marker.userId
          ),
          true
        )
      }
      throw FileProviderError.serverUnreachable(message)
    }
  }

  // MARK: - Browse & Item Lookup

  public func fetchItem(identifier: String) throws -> FileProviderItemMetadata {
    let writeEnabled = isWriteEnabled()
    if identifier == FileProviderConstants.rootIdentifier {
      _ = try requireAuthenticated()
      return FileProviderItemMetadata.rootItem(writeEnabled: writeEnabled)
    }

    let resolvedId = (profile == .drive) ? identifier : stateStore.resolveServerId(for: identifier)
    if profile == .mobile, Self.isPendingLocalId(resolvedId) {
      let marker = authStore.getSignInMarker()
      guard marker.signedIn else {
        clearStateIfMobile()
        throw FileProviderError.notAuthenticated
      }
      if let metadata = buildPendingMetadata(for: resolvedId, writeEnabled: writeEnabled) {
        return metadata
      }
      throw FileProviderError.noSuchItem(identifier)
    }

    let context = try requireAuthenticated()
    let item = try fetchDriveItem(id: resolvedId, context: context)
    stateStore.saveWriteETags(from: [item], updatedAt: clock())
    return FileProviderItemMetadata.fromDriveItem(item, writeEnabled: writeEnabled)
  }

  public func enumerateItems(
    parentIdentifier: String,
    cursor: String? = nil,
    limit: Int = FileProviderConstants.defaultPageLimit
  ) throws -> FileProviderEnumerationPage {
    let writeEnabled = isWriteEnabled()
    let resolvedParent = (profile == .drive) ? parentIdentifier : stateStore.resolveServerId(for: parentIdentifier)

    // Offline-created folders have no server ID yet: serve their queued local children directly (iOS .mobile only).
    if profile == .mobile, Self.isPendingLocalId(resolvedParent) {
      let marker = authStore.getSignInMarker()
      guard marker.signedIn else {
        clearStateIfMobile()
        throw FileProviderError.notAuthenticated
      }
      let localChildren = stateStore.listPendingCreates(inParent: resolvedParent)
        .compactMap { buildPendingMetadata(for: $0.itemId, writeEnabled: writeEnabled) }
      return FileProviderEnumerationPage(
        items: localChildren,
        nextCursor: nil,
        hasMore: false,
        latestSeq: nil
      )
    }

    let context = try requireAuthenticated()

    var queryItems: [URLQueryItem] = [
      URLQueryItem(name: "limit", value: String(min(max(limit, 1), FileProviderConstants.defaultPageLimit))),
    ]
    let serverParentFilter: String?
    if resolvedParent != FileProviderConstants.rootIdentifier,
       resolvedParent != FileProviderConstants.workingSetIdentifier,
       !resolvedParent.isEmpty {
      queryItems.append(URLQueryItem(name: "parent_id", value: resolvedParent))
      serverParentFilter = resolvedParent
    } else {
      serverParentFilter = nil
    }
    if let cursor, !cursor.isEmpty {
      queryItems.append(URLQueryItem(name: "cursor", value: cursor))
    }

    let response = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/drive/items",
      queryItems: queryItems
    )

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: resolvedParent)
    }

    let listing: DriveListingResponseDTO
    do {
      listing = try JSONDecoder().decode(DriveListingResponseDTO.self, from: response.body)
    } catch {
      throw FileProviderError.httpError(
        statusCode: response.statusCode,
        code: "malformed_response",
        message: "Failed to decode Drive folder listing."
      )
    }

    stateStore.saveWriteETags(from: listing.items, updatedAt: clock())
    let latestSeq = response.headerValue("X-Outpost-Latest-Seq").flatMap(Int64.init)
    var metadataItems = listing.items.map {
      FileProviderItemMetadata.fromDriveItem($0, writeEnabled: writeEnabled)
    }

    // Merge un-synced local pending creates for this folder on page 1 so offline items remain visible (iOS .mobile only).
    if profile == .mobile, cursor == nil, resolvedParent != FileProviderConstants.workingSetIdentifier {
      let existingIds = Set(metadataItems.map(\.itemIdentifier))
      let pendingChildren = stateStore.listPendingCreates(inParent: serverParentFilter)
      for pending in pendingChildren where !existingIds.contains(pending.itemId) {
        if let meta = buildPendingMetadata(for: pending.itemId, writeEnabled: writeEnabled) {
          metadataItems.append(meta)
        }
      }
    }

    return FileProviderEnumerationPage(
      items: metadataItems,
      nextCursor: listing.hasMore ? listing.nextCursor : nil,
      hasMore: listing.hasMore && (listing.nextCursor?.isEmpty == false),
      latestSeq: latestSeq
    )
  }

  private func buildPendingMetadata(for localId: String, writeEnabled: Bool) -> FileProviderItemMetadata? {
    if let cached = stateStore.cachedItem(for: localId) {
      let modDate = FileProviderDateParser.parseISO8601(cached.updatedAt) ?? clock()
      let pendingMut = stateStore.listPendingMutations().first(where: { $0.itemId == localId })
      if cached.isFolder {
        return FileProviderItemMetadata.pendingFolderPlaceholder(
          mutationId: pendingMut?.id ?? localId,
          itemId: localId,
          parentId: cached.parentId,
          folderName: cached.name,
          modifiedAt: modDate,
          writeEnabled: writeEnabled
        )
      }
      return FileProviderItemMetadata.pendingUploadPlaceholder(
        saveId: pendingMut?.id ?? localId,
        itemId: localId,
        parentId: cached.parentId,
        fileName: cached.name,
        byteSize: pendingMut?.byteSize ?? 0,
        modifiedAt: modDate,
        writeETag: cached.writeETag,
        writeEnabled: writeEnabled
      )
    }
    let saveId = String(localId.dropFirst(FileProviderConstants.pendingItemPrefix.count))
    if let pending = stateStore.listPendingMutations().first(where: { $0.id == saveId || $0.itemId == localId }) {
      let createdDate = FileProviderDateParser.parseISO8601(pending.createdAt) ?? clock()
      if pending.isFolder {
        return FileProviderItemMetadata.pendingFolderPlaceholder(
          mutationId: pending.id,
          itemId: pending.itemId,
          parentId: pending.parentId,
          folderName: pending.name,
          modifiedAt: createdDate,
          writeEnabled: writeEnabled
        )
      }
      return FileProviderItemMetadata.pendingUploadPlaceholder(
        saveId: pending.id,
        itemId: pending.itemId,
        parentId: pending.parentId,
        fileName: pending.name,
        byteSize: pending.byteSize ?? 0,
        modifiedAt: createdDate,
        writeETag: pending.baseWriteETag,
        writeEnabled: writeEnabled
      )
    }
    return nil
  }

  // MARK: - Delta Enumeration (/api/v1/sync/changes)

  public func currentSyncAnchor() throws -> FileProviderSyncAnchor {
    let context = try requireAuthenticated()
    let listResponse = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/drive/items",
      queryItems: [URLQueryItem(name: "limit", value: "1")]
    )
    if (200...299).contains(listResponse.statusCode),
       let seqStr = listResponse.headerValue("X-Outpost-Latest-Seq"),
       let latestSeq = Int64(seqStr) {
      return FileProviderSyncAnchor(seq: latestSeq)
    }

    let syncResponse = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/sync/changes",
      queryItems: [
        URLQueryItem(name: "since", value: "0"),
        URLQueryItem(name: "pillars", value: "drive"),
        URLQueryItem(name: "limit", value: "1"),
      ]
    )
    if (200...299).contains(syncResponse.statusCode),
       let decoded = try? JSONDecoder().decode(SyncChangesResponseDTO.self, from: syncResponse.body) {
      return FileProviderSyncAnchor(seq: decoded.latestSeq)
    }
    if syncResponse.statusCode == 410,
       let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: syncResponse.body),
       let latestSeq = problem.latestSeq {
      return FileProviderSyncAnchor(seq: latestSeq)
    }
    throw mapHttpError(syncResponse)
  }

  public func enumerateChanges(
    since anchor: FileProviderSyncAnchor,
    limit: Int = FileProviderConstants.defaultPageLimit
  ) throws -> FileProviderChangesPage {
    let context = try requireAuthenticated()
    let writeEnabled = isWriteEnabled()

    let response = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/sync/changes",
      queryItems: [
        URLQueryItem(name: "since", value: String(anchor.seq)),
        URLQueryItem(name: "pillars", value: "drive"),
        URLQueryItem(name: "limit", value: String(min(max(limit, 1), FileProviderConstants.defaultPageLimit))),
      ]
    )

    if response.statusCode == 410 {
      throw FileProviderError.syncAnchorExpired
    }
    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response)
    }

    let decoded: SyncChangesResponseDTO
    do {
      decoded = try JSONDecoder().decode(SyncChangesResponseDTO.self, from: response.body)
    } catch {
      throw FileProviderError.httpError(
        statusCode: response.statusCode,
        code: "malformed_response",
        message: "Failed to decode sync changes response."
      )
    }

    var latestOpById: [String: String] = [:]
    var orderedIds: [String] = []
    var maxSeq = anchor.seq
    for change in decoded.items {
      if change.seq > maxSeq {
        maxSeq = change.seq
      }
      guard change.pillar.lowercased() == "drive",
            change.resourceType.lowercased() == "item" else { continue }
      if latestOpById[change.resourceId] == nil {
        orderedIds.append(change.resourceId)
      }
      latestOpById[change.resourceId] = change.op.lowercased()
    }

    var updatedItems: [FileProviderItemMetadata] = []
    var deletedIds: [String] = []

    for resourceId in orderedIds {
      let op = latestOpById[resourceId] ?? "upsert"
      if op == "delete" {
        stateStore.removeWriteETag(for: resourceId)
        deletedIds.append(resourceId)
      } else {
        do {
          let item = try fetchDriveItem(id: resourceId, context: context)
          stateStore.saveWriteETags(from: [item], updatedAt: clock())
          updatedItems.append(FileProviderItemMetadata.fromDriveItem(item, writeEnabled: writeEnabled))
        } catch FileProviderError.noSuchItem {
          stateStore.removeWriteETag(for: resourceId)
          deletedIds.append(resourceId)
        }
      }
    }

    let nextSeq = decoded.hasMore ? maxSeq : max(maxSeq, decoded.latestSeq)
    return FileProviderChangesPage(
      updatedItems: updatedItems,
      deletedItemIdentifiers: deletedIds,
      nextAnchor: FileProviderSyncAnchor(seq: nextSeq),
      hasMore: decoded.hasMore
    )
  }

  // MARK: - Streaming Download (Materialize)

  public func fetchContents(
    itemIdentifier: String,
    destinationURL: URL,
    progress: Progress? = nil
  ) throws -> FileProviderDownloadOutcome {
    let context = try requireAuthenticated()
    let writeEnabled = isWriteEnabled()
    let resolvedId = stateStore.resolveServerId(for: itemIdentifier)

    let item = try fetchDriveItem(id: resolvedId, context: context)
    if item.isFolder {
      throw FileProviderError.invalidOperation("Folders cannot be downloaded as file contents.")
    }

    let download = try downloadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(resolvedId))/download",
      destinationURL: destinationURL,
      progress: progress
    )

    guard (200...299).contains(download.statusCode), let fileURL = download.fileURL else {
      throw mapHttpError(
        FileProviderHttpResponse(
          statusCode: download.statusCode,
          headers: download.headers,
          body: download.errorBody
        ),
        itemId: resolvedId
      )
    }

    let headerWriteETag = FileProviderItemMetadata.normalizedStrongETag(
      download.headerValue("X-Outpost-Write-ETag")
    )
    let effectiveWriteETag = headerWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(item.writeETag)
    stateStore.saveWriteETags(from: [item], updatedAt: clock())
    if let effectiveWriteETag {
      stateStore.saveWriteETag(
        effectiveWriteETag,
        for: item.id,
        name: item.name,
        parentId: item.parentId,
        clearParentIfNil: true,
        contentSha256: item.contentSha256,
        updatedAt: clock()
      )
    }

    let metadata = FileProviderItemMetadata.fromDriveItem(
      item,
      writeEnabled: writeEnabled,
      overrideWriteETag: effectiveWriteETag
    )
    return FileProviderDownloadOutcome(
      fileURL: fileURL,
      item: metadata,
      writeETag: effectiveWriteETag
    )
  }

  /// Partial `Range` download against `/api/v1/drive/items/{id}/download` (`NSFileProviderPartialContentFetching`).
  ///
  /// Sends `Range: bytes=<start>-<end>` and `If-Range` (when provided), verifies
  /// `X-Outpost-Write-ETag` on every `206 Partial Content` and `200 OK` response,
  /// aligns ranges cleanly, and throws `FileProviderError.versionNoLongerAvailable`
  /// on `strictVersioning` ETag mismatch or `412`/`416` responses.
  public func fetchPartialContents(
    itemIdentifier: String,
    requestedRange: FileProviderByteRange,
    minimalRange: FileProviderByteRange? = nil,
    aligningTo alignment: Int64 = 1,
    expectedWriteETag: String? = nil,
    ifRangeETag: String? = nil,
    strictVersioning: Bool = false,
    destinationURL: URL,
    progress: Progress? = nil
  ) throws -> FileProviderPartialDownloadOutcome {
    let context = try requireAuthenticated()
    let writeEnabled = isWriteEnabled()
    let resolvedId = (profile == .drive) ? itemIdentifier : stateStore.resolveServerId(for: itemIdentifier)

    let item = try fetchDriveItem(id: resolvedId, context: context)
    if item.isFolder {
      throw FileProviderError.invalidOperation("Folders cannot be downloaded as file contents.")
    }

    let normalizedExpectedWriteETag = FileProviderItemMetadata.normalizedStrongETag(expectedWriteETag)
    let normalizedItemWriteETag = FileProviderItemMetadata.normalizedStrongETag(item.writeETag)
    if strictVersioning,
       let expected = normalizedExpectedWriteETag,
       let current = normalizedItemWriteETag,
       current != expected {
      throw FileProviderError.versionNoLongerAvailable(currentETag: current)
    }

    guard let alignedRange = FileProviderByteRange.aligned(
      requested: requestedRange,
      minimalRange: minimalRange,
      alignment: alignment,
      totalSize: item.sizeBytes
    ) else {
      throw FileProviderError.versionNoLongerAvailable(currentETag: normalizedItemWriteETag)
    }

    // Empty file fast-path: create zero-byte destination file cleanly without an invalid Range header.
    if item.sizeBytes == 0 {
      let fm = FileManager.default
      try fm.createDirectory(at: destinationURL.deletingLastPathComponent(), withIntermediateDirectories: true)
      if fm.fileExists(atPath: destinationURL.path) {
        try fm.removeItem(at: destinationURL)
      }
      try Data().write(to: destinationURL)
      let metadata = FileProviderItemMetadata.fromDriveItem(
        item,
        writeEnabled: writeEnabled,
        overrideWriteETag: normalizedItemWriteETag
      )
      return FileProviderPartialDownloadOutcome(
        fileURL: destinationURL,
        item: metadata,
        retrievedRange: FileProviderByteRange(location: 0, length: 0),
        writeETag: normalizedItemWriteETag,
        contentETag: nil,
        wasFullResponseFallback: false
      )
    }

    guard let rangeHeader = alignedRange.httpRangeHeaderValue else {
      throw FileProviderError.invalidOperation("Partial download requires a non-empty byte range.")
    }

    // Only send `If-Range` when an explicit HTTP content `ETag` (`ifRangeETag`) is provided.
    // On Local Disk storage, `X-Outpost-Write-ETag` differs from HTTP `ETag`; sending the
    // write ETag as `If-Range` would force a full `200 OK` fallback on every range read.
    // `X-Outpost-Write-ETag` is still verified strictly on every `206` and `200` response.
    var extraHeaders: [String: String] = ["Range": rangeHeader]
    if let ifRange = FileProviderItemMetadata.normalizedStrongETag(ifRangeETag) {
      extraHeaders["If-Range"] = ifRange
    }

    let rawPartURL = destinationURL
      .deletingLastPathComponent()
      .appendingPathComponent(".\(destinationURL.lastPathComponent).\(generateId()).part", isDirectory: false)
    let cleanupFiles = {
      try? FileManager.default.removeItem(at: rawPartURL)
      try? FileManager.default.removeItem(at: destinationURL)
    }

    let download = try downloadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(resolvedId))/download",
      extraHeaders: extraHeaders,
      destinationURL: rawPartURL,
      progress: progress
    )

    if download.statusCode == 412 || download.statusCode == 416 {
      cleanupFiles()
      let currentTag = FileProviderItemMetadata.normalizedStrongETag(download.headerValue("X-Outpost-Write-ETag"))
        ?? FileProviderItemMetadata.normalizedStrongETag(download.headerValue("ETag"))
        ?? normalizedItemWriteETag
      throw FileProviderError.versionNoLongerAvailable(currentETag: currentTag)
    }

    guard (download.statusCode == 206 || download.statusCode == 200), let downloadedPartURL = download.fileURL else {
      cleanupFiles()
      throw mapHttpError(
        FileProviderHttpResponse(
          statusCode: download.statusCode,
          headers: download.headers,
          body: download.errorBody
        ),
        itemId: resolvedId
      )
    }

    let headerWriteETag = FileProviderItemMetadata.normalizedStrongETag(
      download.headerValue("X-Outpost-Write-ETag")
    )
    let headerContentETag = FileProviderItemMetadata.normalizedStrongETag(
      download.headerValue("ETag")
    )
    let effectiveWriteETag = headerWriteETag ?? normalizedItemWriteETag

    if strictVersioning {
      if let expected = normalizedExpectedWriteETag {
        if effectiveWriteETag != expected {
          cleanupFiles()
          throw FileProviderError.versionNoLongerAvailable(currentETag: effectiveWriteETag)
        }
      } else if let expectedIfRange = FileProviderItemMetadata.normalizedStrongETag(ifRangeETag),
                let actualContentETag = headerContentETag,
                actualContentETag != expectedIfRange {
        cleanupFiles()
        throw FileProviderError.versionNoLongerAvailable(currentETag: effectiveWriteETag ?? actualContentETag)
      }
    }

    let actualFileSize = try fileSize(at: downloadedPartURL)
    let retrievedRange: FileProviderByteRange
    let wasFullResponseFallback: Bool
    var updatedSizeBytes = item.sizeBytes

    if download.statusCode == 206 {
      guard let contentRangeHeader = download.headerValue("Content-Range"),
            let parsed = FileProviderByteRange.parseContentRange(contentRangeHeader) else {
        cleanupFiles()
        throw FileProviderError.httpError(
          statusCode: 502,
          code: "malformed_response",
          message: "206 Partial Content response did not include a valid Content-Range header."
        )
      }
      let expectedLength = parsed.end - parsed.start + 1
      guard actualFileSize == expectedLength else {
        cleanupFiles()
        throw FileProviderError.httpError(
          statusCode: 502,
          code: "malformed_response",
          message: "206 Partial Content body length (\(actualFileSize)) did not match Content-Range (\(expectedLength))."
        )
      }
      let effectiveTotal = parsed.totalSize ?? item.sizeBytes
      let requiredEnd = min(requestedRange.exclusiveEnd - 1, max(0, effectiveTotal - 1))
      guard parsed.start <= requestedRange.location && parsed.end >= requiredEnd else {
        cleanupFiles()
        throw FileProviderError.httpError(
          statusCode: 502,
          code: "malformed_response",
          message: "206 Partial Content range (\(parsed.start)-\(parsed.end)) did not cover requested range."
        )
      }
      if let total = parsed.totalSize {
        updatedSizeBytes = total
      }
      do {
        try materializeRangeFileAtOffset(
          sourcePartURL: downloadedPartURL,
          destinationURL: destinationURL,
          byteOffset: parsed.start
        )
      } catch {
        cleanupFiles()
        throw FileProviderError.localIOError(error.localizedDescription)
      }
      retrievedRange = FileProviderByteRange(location: parsed.start, length: expectedLength)
      wasFullResponseFallback = false
    } else {
      // 200 OK full-body response (e.g. If-Range fell back to full file while X-Outpost-Write-ETag stayed valid).
      if requestedRange.location >= actualFileSize && actualFileSize > 0 {
        cleanupFiles()
        throw FileProviderError.versionNoLongerAvailable(currentETag: effectiveWriteETag)
      }
      do {
        try materializeRangeFileAtOffset(
          sourcePartURL: downloadedPartURL,
          destinationURL: destinationURL,
          byteOffset: 0
        )
      } catch {
        cleanupFiles()
        throw FileProviderError.localIOError(error.localizedDescription)
      }
      updatedSizeBytes = actualFileSize
      retrievedRange = FileProviderByteRange(location: 0, length: actualFileSize)
      wasFullResponseFallback = true
    }

    let fileURL = destinationURL

    let updatedDriveItem = FileProviderDriveItem(
      id: item.id,
      parentId: item.parentId,
      name: item.name,
      kind: item.kind,
      sizeBytes: updatedSizeBytes,
      modifiedAt: item.modifiedAt,
      path: item.path,
      mimeType: item.mimeType,
      writeETag: effectiveWriteETag ?? item.writeETag,
      contentSha256: item.contentSha256,
      lastModifiedDeviceName: item.lastModifiedDeviceName,
      lastModifiedSource: item.lastModifiedSource,
      starred: item.starred,
      hidden: item.hidden
    )
    stateStore.saveWriteETags(from: [updatedDriveItem], updatedAt: clock())
    if let effectiveWriteETag {
      stateStore.saveWriteETag(
        effectiveWriteETag,
        for: item.id,
        name: item.name,
        parentId: item.parentId,
        clearParentIfNil: true,
        contentSha256: item.contentSha256,
        updatedAt: clock()
      )
    }

    let metadata = FileProviderItemMetadata.fromDriveItem(
      updatedDriveItem,
      writeEnabled: writeEnabled,
      overrideWriteETag: effectiveWriteETag
    )
    return FileProviderPartialDownloadOutcome(
      fileURL: fileURL,
      item: metadata,
      retrievedRange: retrievedRange,
      writeETag: effectiveWriteETag,
      contentETag: headerContentETag,
      wasFullResponseFallback: wasFullResponseFallback
    )
  }

  /// Places downloaded range bytes at their exact `byteOffset` in `destinationURL`
  /// (required by Apple's `NSFileProviderPartialContentFetching`) using streaming 64 KiB
  /// chunks so APFS sparse files allocate zero extra RAM and zero leading blocks.
  private func materializeRangeFileAtOffset(
    sourcePartURL: URL,
    destinationURL: URL,
    byteOffset: Int64
  ) throws {
    let fm = FileManager.default
    try fm.createDirectory(at: destinationURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    if fm.fileExists(atPath: destinationURL.path) {
      try fm.removeItem(at: destinationURL)
    }
    if byteOffset <= 0 {
      try fm.moveItem(at: sourcePartURL, to: destinationURL)
      return
    }
    guard fm.createFile(atPath: destinationURL.path, contents: nil, attributes: nil) else {
      throw FileProviderError.localIOError("Could not create partial-download destination file.")
    }
    defer { try? fm.removeItem(at: sourcePartURL) }
    let reader = try FileHandle(forReadingFrom: sourcePartURL)
    defer { try? reader.close() }
    let writer = try FileHandle(forWritingTo: destinationURL)
    defer { try? writer.close() }
    try writer.seek(toOffset: UInt64(byteOffset))
    while true {
      let chunk = try reader.read(upToCount: FileProviderByteComparator.chunkSize) ?? Data()
      if chunk.isEmpty {
        break
      }
      try writer.write(contentsOf: chunk)
    }
  }

  // MARK: - Create Item (Save/Copy into Drive or Create Folder)

  public func createItem(
    parentIdentifier: String,
    filename: String,
    isFolder: Bool,
    contentsURL: URL?,
    mayAlreadyExist: Bool = false,
    temporaryDirectoryURL: URL? = nil,
    progress: Progress? = nil
  ) throws -> FileProviderMutationOutcome {
    let (context, offlineOnly) = try acquireWriteContextAllowingOffline()
    let trimmedName = filename.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedName.isEmpty else {
      throw FileProviderError.invalidName("Filename must not be empty.")
    }

    let rawParentId: String? = (parentIdentifier == FileProviderConstants.rootIdentifier || parentIdentifier.isEmpty)
      ? nil
      : parentIdentifier
    let remoteParentId = (profile == .drive)
      ? rawParentId
      : rawParentId.map { stateStore.resolveServerId(for: $0) }
    let parentIsPendingLocal = (profile == .mobile) && (remoteParentId.map(Self.isPendingLocalId) ?? false)

    if isFolder {
      if profile == .mobile, (offlineOnly || parentIsPendingLocal) {
        return try enqueueOfflineFolderCreate(
          parentId: remoteParentId,
          name: trimmedName,
          idempotencyKey: generateId(),
          context: context
        )
      }
      return try createFolder(
        parentId: remoteParentId,
        name: trimmedName,
        mayAlreadyExist: mayAlreadyExist,
        context: context
      )
    }

    guard let contentsURL else {
      throw FileProviderError.invalidOperation("File contents URL is required to create a Drive file.")
    }

    let idempotencyKey = generateId()
    if profile == .mobile, (offlineOnly || parentIsPendingLocal) {
      return try enqueueOfflineFileCreate(
        parentId: remoteParentId,
        fileName: trimmedName,
        sourceURL: contentsURL,
        idempotencyKey: idempotencyKey,
        context: context
      )
    }

    let tempDir = temporaryDirectoryURL ?? FileManager.default.temporaryDirectory
    do {
      let result = try uploadNewFile(
        parentId: remoteParentId,
        fileName: trimmedName,
        sourceURL: contentsURL,
        collision: profile == .drive ? nil : "keep_both",
        idempotencyKey: idempotencyKey,
        transferId: nil,
        mayAlreadyExist: mayAlreadyExist,
        temporaryDirectoryURL: tempDir,
        progress: progress,
        context: context
      )
      return FileProviderMutationOutcome(
        item: result.item,
        queuedOffline: result.tusScheduledTransferId != nil,
        tusScheduledTransferId: result.tusScheduledTransferId,
        conflictResolution: result.conflictResolution
      )
    } catch let error where isOfflineError(error) {
      if profile == .drive {
        throw asServerUnreachable(error)
      }
      return try enqueueOfflineFileCreate(
        parentId: remoteParentId,
        fileName: trimmedName,
        sourceURL: contentsURL,
        idempotencyKey: idempotencyKey,
        context: context
      )
    }
  }

  private func enqueueOfflineFolderCreate(
    parentId: String?,
    name: String,
    idempotencyKey: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let mutationId = generateId()
    let localFolderId = "\(FileProviderConstants.pendingItemPrefix)\(mutationId)"
    let now = clock()
    let pending = try stateStore.enqueuePendingMutation(
      mutationId: mutationId,
      kind: .folderCreate,
      itemId: localFolderId,
      isFolder: true,
      parentId: parentId,
      destinationId: nil,
      name: name,
      previousName: nil,
      mimeType: nil,
      baseWriteETag: nil,
      sourceFileURL: nil,
      idempotencyKey: idempotencyKey,
      instanceUrl: context.instanceUrl,
      userId: context.userId,
      now: now
    )
    let placeholder = FileProviderItemMetadata.pendingFolderPlaceholder(
      mutationId: pending.id,
      itemId: pending.itemId,
      parentId: pending.parentId,
      folderName: pending.name,
      modifiedAt: now,
      writeEnabled: true
    )
    return FileProviderMutationOutcome(item: placeholder, queuedOffline: true)
  }

  private func enqueueOfflineFileCreate(
    parentId: String?,
    fileName: String,
    sourceURL: URL,
    idempotencyKey: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let saveId = generateId()
    let localFileId = "\(FileProviderConstants.pendingItemPrefix)\(saveId)"
    let now = clock()
    let pending = try stateStore.enqueuePendingMutation(
      mutationId: saveId,
      kind: .fileCreate,
      itemId: localFileId,
      isFolder: false,
      parentId: parentId,
      destinationId: nil,
      name: fileName,
      previousName: nil,
      mimeType: nil,
      baseWriteETag: nil,
      sourceFileURL: sourceURL,
      idempotencyKey: idempotencyKey,
      instanceUrl: context.instanceUrl,
      userId: context.userId,
      now: now
    )
    let placeholder = FileProviderItemMetadata.pendingUploadPlaceholder(
      saveId: pending.id,
      itemId: pending.itemId,
      parentId: pending.parentId,
      fileName: pending.name,
      byteSize: pending.byteSize ?? 0,
      modifiedAt: now,
      writeETag: nil,
      writeEnabled: true
    )
    return FileProviderMutationOutcome(item: placeholder, queuedOffline: true)
  }

  private func createFolder(
    parentId: String?,
    name: String,
    mayAlreadyExist: Bool = false,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let idempotencyKey = generateId()
    var payload: [String: Any] = ["name": name]
    if let parentId {
      payload["parent_id"] = parentId
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])

    let response: FileProviderHttpResponse
    do {
      response = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/items/folders",
        extraHeaders: [
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        ],
        body: body
      )
    } catch let error where isOfflineError(error) {
      if profile == .drive {
        throw asServerUnreachable(error)
      }
      return try enqueueOfflineFolderCreate(
        parentId: parentId,
        name: name,
        idempotencyKey: idempotencyKey,
        context: context
      )
    }

    guard (200...299).contains(response.statusCode) else {
      if response.statusCode == 409,
         let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body),
         problem.code == "already_exists" {
        if profile == .drive, mayAlreadyExist {
          let remoteItem = try findRemoteItemByName(
            parentId: parentId,
            name: name,
            existingNameHint: problem.existingName,
            context: context
          )
          if let remoteItem, remoteItem.isFolder {
            stateStore.saveWriteETags(from: [remoteItem], updatedAt: clock())
            clearActiveNonHoldConflicts(forItemId: remoteItem.id, context: context)
            let meta = FileProviderItemMetadata.fromDriveItem(remoteItem, writeEnabled: true)
            return FileProviderMutationOutcome(
              item: meta,
              conflictResolution: .matchedRemoteNoDuplicate(item: meta)
            )
          }
          let conflictItemId = remoteItem?.id ?? "\(parentId ?? FileProviderConstants.rootIdentifier)/\(name)"
          let written = try handOffStructuralConflict(
            conflictKind: .nameCollision,
            mutationKind: .folderCreate,
            itemId: conflictItemId,
            isFolder: true,
            itemName: name,
            parentId: parentId,
            destinationId: nil,
            previousName: nil,
            baseWriteETag: nil,
            idempotencyKey: idempotencyKey,
            localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
            remoteItem: remoteItem,
            context: context
          )
          signalEnumeratorRefresh(parentId: parentId)
          throw FileProviderError.cannotSynchronize(
            reason: "A file named \"\(remoteItem?.name ?? name)\" already exists on your Outpost server.",
            conflictId: written.envelope.conflictId
          )
        }
        throw buildFilenameCollisionError(
          parentId: parentId,
          name: name,
          existingNameHint: problem.existingName,
          context: context
        )
      }
      throw mapHttpError(response)
    }
    let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
    stateStore.saveWriteETags(from: [item], updatedAt: clock())
    clearActiveNonHoldConflicts(forItemId: item.id, context: context)
    return FileProviderMutationOutcome(
      item: FileProviderItemMetadata.fromDriveItem(item, writeEnabled: true)
    )
  }

  // MARK: - Modify Item (Edit in place, Rename, Move)

  public func modifyItem(
    itemIdentifier: String,
    parentIdentifier: String?,
    filename: String?,
    parentChanged: Bool,
    filenameChanged: Bool,
    contentsChanged: Bool,
    baseWriteETag: String?,
    contentsURL: URL?,
    temporaryDirectoryURL: URL,
    progress: Progress? = nil
  ) throws -> FileProviderMutationOutcome {
    let (context, offlineOnly) = try acquireWriteContextAllowingOffline()
    let preconditionsSupported = supportsMutationPreconditions()
    let resolvedItemId = (profile == .drive) ? itemIdentifier : stateStore.resolveServerId(for: itemIdentifier)
    let resolvedDestId: String? = {
      guard let parentIdentifier,
            !parentIdentifier.isEmpty,
            parentIdentifier != FileProviderConstants.rootIdentifier else {
        return nil
      }
      return (profile == .drive) ? parentIdentifier : stateStore.resolveServerId(for: parentIdentifier)
    }()

    let cachedItem = stateStore.cachedItem(for: resolvedItemId)
    let cachedETagRec = stateStore.writeETagRecord(for: resolvedItemId)
    let isFolder = contentsChanged ? false : (cachedItem?.isFolder ?? false)
    let itemIsPendingLocal = (profile == .mobile) && Self.isPendingLocalId(resolvedItemId)
    let destIsPendingLocal = (profile == .mobile) && parentChanged && (resolvedDestId.map(Self.isPendingLocalId) ?? false)
    let hasQueuedForItem = (profile == .mobile) && stateStore.hasPendingMutations(for: resolvedItemId)

    let originalName = cachedItem?.name ?? cachedETagRec?.name
    let originalParentId = cachedItem?.parentId ?? cachedETagRec?.parentId
    var effectiveName = filename?.trimmingCharacters(in: .whitespacesAndNewlines)
    if effectiveName?.isEmpty != false {
      effectiveName = originalName
    }
    var effectiveParentId = parentChanged ? resolvedDestId : (resolvedDestId ?? originalParentId)
    var effectiveWriteETag: String? = isFolder
      ? nil
      : (FileProviderItemMetadata.normalizedStrongETag(baseWriteETag) ?? cachedItem?.writeETag ?? cachedETagRec?.writeETag)

    // If offline, targeting a local pending item/destination, OR this server item already
    // has queued mutations waiting to replay, queue behind them in strict causal order so
    // an online write can never overtake and self-conflict with the user's own older change (iOS .mobile only).
    if profile == .mobile, (offlineOnly || itemIsPendingLocal || destIsPendingLocal || hasQueuedForItem) {
      return try queueOfflineModifySteps(
        itemId: resolvedItemId,
        isFolder: isFolder,
        previousName: originalName ?? effectiveName ?? resolvedItemId,
        currentParentId: originalParentId,
        targetName: effectiveName,
        destinationId: resolvedDestId,
        filenameChanged: filenameChanged,
        parentChanged: parentChanged,
        contentsChanged: contentsChanged,
        baseWriteETag: effectiveWriteETag,
        baseContentSha256: matchingCachedContentSha256(for: cachedItem, expectedWriteETag: effectiveWriteETag),
        contentsURL: contentsURL,
        preconditionsSupported: preconditionsSupported,
        context: context
      )
    }

    var jobStillRunning = false
    var currentItem: FileProviderDriveItem?
    var lastConflictResolution: FileProviderConflictResolution?
    var activeNameForContent = originalName ?? effectiveName
    var activeParentForContent = originalParentId ?? effectiveParentId

    // 1. Rename (`PATCH /api/v1/drive/items/{id}`)
    if filenameChanged, let newName = filename?.trimmingCharacters(in: .whitespacesAndNewlines), !newName.isEmpty {
      let previousName = originalName ?? newName
      let renameKey = generateId()
      do {
        let renameOutcome = try performRename(
          itemId: resolvedItemId,
          isFolder: isFolder,
          newName: newName,
          previousName: previousName,
          parentId: originalParentId,
          expectedWriteETag: preconditionsSupported && !isFolder ? effectiveWriteETag : nil,
          cachedContentSha256: matchingCachedContentSha256(for: cachedItem, expectedWriteETag: effectiveWriteETag),
          sendPreconditions: preconditionsSupported,
          idempotencyKey: renameKey,
          localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
          context: context
        )
        if let renamed = renameOutcome.item {
          currentItem = renamed
          effectiveName = renamed.name
          activeNameForContent = renamed.name
          effectiveParentId = renamed.parentId
          activeParentForContent = renamed.parentId
          if !renamed.isFolder, let nextETag = FileProviderItemMetadata.normalizedStrongETag(renamed.writeETag) {
            effectiveWriteETag = nextETag
          }
          stateStore.saveWriteETags(from: [renamed], updatedAt: clock())
          if !parentChanged && !contentsChanged {
            clearActiveNonHoldConflicts(forItemId: renamed.id, context: context)
          }
        }
        if let stillRunningJobId = renameOutcome.stillRunningJobId {
          if profile == .drive {
            throw FileProviderError.serverUnreachable("Background storage job \(stillRunningJobId) is still running.")
          }
          jobStillRunning = true
          // If move or contentsChanged were requested in the same call, persist this in-flight
          // S3 rename job and queue remaining steps behind it so they wait for the updated ETag!
          if (parentChanged || contentsChanged) && preconditionsSupported {
            return try queueRemainingStepsBehindInFlightJob(
              inFlightKind: .itemRename,
              inFlightJobId: stillRunningJobId,
              inFlightIdempotencyKey: renameKey,
              itemId: resolvedItemId,
              isFolder: isFolder,
              name: newName,
              previousName: previousName,
              parentId: originalParentId,
              destinationId: resolvedDestId,
              queueMove: parentChanged,
              queueContents: contentsChanged,
              baseWriteETag: effectiveWriteETag,
              baseContentSha256: matchingCachedContentSha256(for: cachedItem, expectedWriteETag: effectiveWriteETag),
              contentsURL: contentsURL,
              context: context
            )
          }
        }
        if let conflictRes = renameOutcome.conflictResolution {
          if profile == .drive, case .handedOffConflict(let conflictId, _) = conflictRes {
            // Never drop newly edited contents requested in the same call when rename hits 412!
            if contentsChanged, let contentsURL {
              _ = try resolve412Conflict(
                itemId: resolvedItemId,
                parentId: parentChanged ? resolvedDestId : originalParentId,
                fileName: newName,
                ifMatch: effectiveWriteETag,
                idempotencyKey: generateId(),
                localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
                localURL: contentsURL,
                temporaryDirectoryURL: temporaryDirectoryURL,
                context: context
              )
            }
            throw FileProviderError.cannotSynchronize(
              reason: "This item changed on your Outpost server before it could be renamed.",
              conflictId: conflictId
            )
          }
          lastConflictResolution = conflictRes
          // Never drop new contents or a move requested in the same call when rename hits 412!
          if !parentChanged && !contentsChanged {
            return FileProviderMutationOutcome(
              item: buildLocalFallbackMetadata(
                itemId: resolvedItemId,
                isFolder: isFolder,
                parentId: effectiveParentId,
                name: newName,
                writeETag: effectiveWriteETag
              ),
              queuedOffline: false,
              jobStillRunning: jobStillRunning,
              conflictResolution: conflictRes
            )
          }
        }
      } catch let error where isOfflineError(error) {
        if profile == .drive {
          throw asServerUnreachable(error)
        }
        return try queueOfflineModifySteps(
          itemId: resolvedItemId,
          isFolder: isFolder,
          previousName: previousName,
          currentParentId: originalParentId,
          targetName: newName,
          destinationId: resolvedDestId,
          filenameChanged: true,
          parentChanged: parentChanged,
          contentsChanged: contentsChanged,
          baseWriteETag: effectiveWriteETag,
          baseContentSha256: matchingCachedContentSha256(for: cachedItem, expectedWriteETag: effectiveWriteETag),
          contentsURL: contentsURL,
          renameIdempotencyKey: renameKey,
          preconditionsSupported: preconditionsSupported,
          context: context
        )
      }
    }

    // 2. Move (`POST /api/v1/drive/items/transfer`)
    if parentChanged {
      let moveKey = generateId()
      let itemNameForMove = activeNameForContent ?? effectiveName ?? currentItem?.name ?? resolvedItemId
      do {
        let moveOutcome = try performMove(
          itemId: resolvedItemId,
          isFolder: isFolder,
          itemName: itemNameForMove,
          sourceParentId: activeParentForContent,
          destinationId: resolvedDestId,
          expectedWriteETag: preconditionsSupported && !isFolder ? effectiveWriteETag : nil,
          cachedContentSha256: matchingCachedContentSha256(for: cachedItem, expectedWriteETag: effectiveWriteETag),
          sendPreconditions: preconditionsSupported,
          idempotencyKey: moveKey,
          localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
          context: context
        )
        if let moved = moveOutcome.item {
          currentItem = moved
          effectiveName = moved.name
          activeNameForContent = moved.name
          effectiveParentId = moved.parentId
          activeParentForContent = moved.parentId
          if !moved.isFolder, let nextETag = FileProviderItemMetadata.normalizedStrongETag(moved.writeETag) {
            effectiveWriteETag = nextETag
          }
          stateStore.saveWriteETags(from: [moved], updatedAt: clock())
          if !contentsChanged {
            clearActiveNonHoldConflicts(forItemId: moved.id, context: context)
          }
        }
        if let stillRunningJobId = moveOutcome.stillRunningJobId {
          if profile == .drive {
            throw FileProviderError.serverUnreachable("Background storage job \(stillRunningJobId) is still running.")
          }
          jobStillRunning = true
          if contentsChanged && preconditionsSupported {
            return try queueRemainingStepsBehindInFlightJob(
              inFlightKind: .itemMove,
              inFlightJobId: stillRunningJobId,
              inFlightIdempotencyKey: moveKey,
              itemId: resolvedItemId,
              isFolder: isFolder,
              name: itemNameForMove,
              previousName: nil,
              parentId: activeParentForContent,
              destinationId: resolvedDestId,
              queueMove: false,
              queueContents: true,
              baseWriteETag: effectiveWriteETag,
              baseContentSha256: matchingCachedContentSha256(for: cachedItem, expectedWriteETag: effectiveWriteETag),
              contentsURL: contentsURL,
              context: context
            )
          }
        }
        if let conflictRes = moveOutcome.conflictResolution {
          if profile == .drive, case .handedOffConflict(let conflictId, _) = conflictRes {
            // Never drop newly edited contents requested in the same call when move hits 412!
            if contentsChanged, let contentsURL {
              _ = try resolve412Conflict(
                itemId: resolvedItemId,
                parentId: resolvedDestId,
                fileName: itemNameForMove,
                ifMatch: effectiveWriteETag,
                idempotencyKey: generateId(),
                localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
                localURL: contentsURL,
                temporaryDirectoryURL: temporaryDirectoryURL,
                context: context
              )
            }
            throw FileProviderError.cannotSynchronize(
              reason: "This item changed on your Outpost server before it could be moved.",
              conflictId: conflictId
            )
          }
          lastConflictResolution = conflictRes
          if !contentsChanged {
            return FileProviderMutationOutcome(
              item: buildLocalFallbackMetadata(
                itemId: resolvedItemId,
                isFolder: isFolder,
                parentId: resolvedDestId,
                name: itemNameForMove,
                writeETag: effectiveWriteETag
              ),
              queuedOffline: false,
              jobStillRunning: jobStillRunning,
              conflictResolution: conflictRes
            )
          }
        }
      } catch let error where isOfflineError(error) {
        if profile == .drive {
          throw asServerUnreachable(error)
        }
        return try queueOfflineModifySteps(
          itemId: resolvedItemId,
          isFolder: isFolder,
          previousName: itemNameForMove,
          currentParentId: activeParentForContent,
          targetName: itemNameForMove,
          destinationId: resolvedDestId,
          filenameChanged: false,
          parentChanged: true,
          contentsChanged: contentsChanged,
          baseWriteETag: effectiveWriteETag,
          baseContentSha256: matchingCachedContentSha256(for: cachedItem, expectedWriteETag: effectiveWriteETag),
          contentsURL: contentsURL,
          moveIdempotencyKey: moveKey,
          preconditionsSupported: preconditionsSupported,
          context: context
        )
      }
    }

    // 3. Content update (`POST /api/v1/drive/items/upload` with `If-Match` / `tus`)
    if contentsChanged {
      guard let contentsURL else {
        throw FileProviderError.invalidOperation("File contents URL is required for content modifications.")
      }

      var resolvedName = activeNameForContent ?? effectiveName ?? currentItem?.name
      var resolvedParent = activeParentForContent ?? effectiveParentId ?? currentItem?.parentId
      var resolvedWriteETag = effectiveWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(currentItem?.writeETag)

      if resolvedName == nil || (profile == .mobile && resolvedWriteETag == nil) {
        do {
          let fetched = try fetchDriveItem(id: resolvedItemId, context: context)
          currentItem = fetched
          stateStore.saveWriteETags(from: [fetched], updatedAt: clock())
          if resolvedName == nil { resolvedName = fetched.name }
          if parentIdentifier == nil && lastConflictResolution == nil { resolvedParent = fetched.parentId }
          if profile == .mobile && resolvedWriteETag == nil {
            resolvedWriteETag = FileProviderItemMetadata.normalizedStrongETag(fetched.writeETag)
          }
        } catch let error where isOfflineError(error) {
          if resolvedName == nil {
            throw FileProviderError.serverUnreachable(error.localizedDescription)
          }
        }
      }

      guard let finalName = resolvedName, !finalName.isEmpty else {
        throw FileProviderError.noSuchItem(resolvedItemId)
      }

      let idempotencyKey = generateId()
      let editTimestamp = FileProviderDateParser.formatISO8601(clock())
      do {
        // In `.drive` mode, a missing base write_etag MUST NOT fetch and blindly adopt the
        // server's current ETag (which would overwrite a remote edit); instead run safe
        // conflict check (auto-healing if identical, or staging a conflict + `.cannotSynchronize`).
        if profile == .drive, resolvedWriteETag == nil {
          let resolved = try resolve412Conflict(
            itemId: resolvedItemId,
            parentId: resolvedParent,
            fileName: finalName,
            ifMatch: nil,
            idempotencyKey: idempotencyKey,
            localModifiedAt: editTimestamp,
            localURL: contentsURL,
            temporaryDirectoryURL: temporaryDirectoryURL,
            context: context
          )
          return FileProviderMutationOutcome(
            item: resolved.item,
            queuedOffline: false,
            jobStillRunning: jobStillRunning,
            conflictResolution: resolved.conflictResolution ?? lastConflictResolution
          )
        }
        guard let etagForMatch = resolvedWriteETag else {
          throw FileProviderError.invalidOperation("Missing strong write ETag for edit-in-place replacement.")
        }
        let outcome = try replaceFileWithConflictHandling(
          itemId: resolvedItemId,
          parentId: resolvedParent,
          fileName: finalName,
          ifMatch: etagForMatch,
          sourceURL: contentsURL,
          idempotencyKey: idempotencyKey,
          transferId: nil,
          localModifiedAt: editTimestamp,
          temporaryDirectoryURL: temporaryDirectoryURL,
          progress: progress,
          context: context
        )
        return FileProviderMutationOutcome(
          item: outcome.item,
          queuedOffline: outcome.queuedOffline,
          jobStillRunning: jobStillRunning || outcome.jobStillRunning,
          tusScheduledTransferId: outcome.tusScheduledTransferId,
          conflictResolution: outcome.conflictResolution ?? lastConflictResolution
        )
      } catch let error where isOfflineError(error) {
        if profile == .drive {
          throw asServerUnreachable(error)
        }
        let saveId = generateId()
        let now = clock()
        let pending = try stateStore.enqueuePendingMutation(
          mutationId: saveId,
          kind: .fileEdit,
          itemId: resolvedItemId,
          isFolder: false,
          parentId: resolvedParent,
          destinationId: nil,
          name: finalName,
          previousName: nil,
          mimeType: cachedItem?.mimeType,
          baseWriteETag: resolvedWriteETag,
          baseContentSha256: matchingCachedContentSha256(for: cachedItem, expectedWriteETag: resolvedWriteETag),
          sourceFileURL: contentsURL,
          idempotencyKey: idempotencyKey,
          instanceUrl: context.instanceUrl,
          userId: context.userId,
          now: now
        )
        let placeholder = FileProviderItemMetadata.pendingUploadPlaceholder(
          saveId: pending.id,
          itemId: resolvedItemId,
          parentId: resolvedParent,
          fileName: finalName,
          byteSize: pending.byteSize ?? 0,
          modifiedAt: now,
          writeETag: resolvedWriteETag,
          writeEnabled: true
        )
        return FileProviderMutationOutcome(
          item: placeholder,
          queuedOffline: true,
          jobStillRunning: jobStillRunning
        )
      }
    }

    if let currentItem {
      stateStore.saveWriteETags(from: [currentItem], updatedAt: clock())
      return FileProviderMutationOutcome(
        item: FileProviderItemMetadata.fromDriveItem(currentItem, writeEnabled: true),
        jobStillRunning: jobStillRunning,
        conflictResolution: lastConflictResolution
      )
    }

    let refreshed = try fetchDriveItem(id: resolvedItemId, context: context)
    stateStore.saveWriteETags(from: [refreshed], updatedAt: clock())
    return FileProviderMutationOutcome(
      item: FileProviderItemMetadata.fromDriveItem(refreshed, writeEnabled: true),
      jobStillRunning: jobStillRunning,
      conflictResolution: lastConflictResolution
    )
  }

  private func queueRemainingStepsBehindInFlightJob(
    inFlightKind: PendingDriveMutationKind,
    inFlightJobId: String,
    inFlightIdempotencyKey: String,
    itemId: String,
    isFolder: Bool,
    name: String,
    previousName: String?,
    parentId: String?,
    destinationId: String?,
    queueMove: Bool,
    queueContents: Bool,
    baseWriteETag: String?,
    baseContentSha256: String?,
    contentsURL: URL?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let now = clock()
    let jobMutId = generateId()
    let inFlightMut = try stateStore.enqueuePendingMutation(
      mutationId: jobMutId,
      kind: inFlightKind,
      itemId: itemId,
      isFolder: isFolder,
      parentId: parentId,
      destinationId: inFlightKind == .itemMove ? destinationId : nil,
      name: name,
      previousName: previousName,
      mimeType: nil,
      baseWriteETag: isFolder ? nil : baseWriteETag,
      baseContentSha256: baseContentSha256,
      sourceFileURL: nil,
      idempotencyKey: inFlightIdempotencyKey,
      instanceUrl: context.instanceUrl,
      userId: context.userId,
      now: now
    )
    _ = try stateStore.updatePendingMutation(id: inFlightMut.id) { $0.withPendingJobId(inFlightJobId) }

    var lastDepId = inFlightMut.id
    var activeParentId = inFlightKind == .itemMove ? destinationId : parentId
    var lastByteSize: Int64 = 0

    if queueMove {
      let moveMut = try stateStore.enqueuePendingMutation(
        mutationId: generateId(),
        kind: .itemMove,
        itemId: itemId,
        isFolder: isFolder,
        parentId: activeParentId,
        destinationId: destinationId,
        name: name,
        previousName: nil,
        mimeType: nil,
        baseWriteETag: isFolder ? nil : baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: nil,
        idempotencyKey: generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        dependsOnIds: [lastDepId],
        now: now
      )
      lastDepId = moveMut.id
      activeParentId = destinationId
    }

    if queueContents {
      guard let contentsURL else {
        throw FileProviderError.invalidOperation("File contents URL is required for content modifications.")
      }
      let editMut = try stateStore.enqueuePendingMutation(
        mutationId: generateId(),
        kind: .fileEdit,
        itemId: itemId,
        isFolder: false,
        parentId: activeParentId,
        destinationId: nil,
        name: name,
        previousName: nil,
        mimeType: nil,
        baseWriteETag: baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: contentsURL,
        idempotencyKey: generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        dependsOnIds: [lastDepId],
        now: now
      )
      lastByteSize = editMut.byteSize ?? 0
    }

    let placeholder = buildLocalFallbackMetadata(
      itemId: itemId,
      isFolder: isFolder,
      parentId: activeParentId,
      name: name,
      writeETag: baseWriteETag,
      byteSize: lastByteSize
    )
    return FileProviderMutationOutcome(item: placeholder, queuedOffline: true, jobStillRunning: true)
  }

  private func queueOfflineModifySteps(
    itemId: String,
    isFolder: Bool,
    previousName: String,
    currentParentId: String?,
    targetName: String?,
    destinationId: String?,
    filenameChanged: Bool,
    parentChanged: Bool,
    contentsChanged: Bool,
    baseWriteETag: String?,
    baseContentSha256: String?,
    contentsURL: URL?,
    renameIdempotencyKey: String? = nil,
    moveIdempotencyKey: String? = nil,
    preconditionsSupported: Bool,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    if filenameChanged && !preconditionsSupported {
      throw FileProviderError.offlineMutationNotSupported(operation: "rename items")
    }
    if parentChanged && !preconditionsSupported {
      throw FileProviderError.offlineMutationNotSupported(operation: "move items")
    }

    let now = clock()
    var activeName = previousName
    var activeParentId = currentParentId
    var lastMutationId: String?
    var lastByteSize: Int64 = 0

    if filenameChanged, let newName = targetName?.trimmingCharacters(in: .whitespacesAndNewlines), !newName.isEmpty {
      let mutId = generateId()
      let queued = try stateStore.enqueuePendingMutation(
        mutationId: mutId,
        kind: .itemRename,
        itemId: itemId,
        isFolder: isFolder,
        parentId: activeParentId,
        destinationId: nil,
        name: newName,
        previousName: previousName,
        mimeType: nil,
        baseWriteETag: isFolder ? nil : baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: nil,
        idempotencyKey: renameIdempotencyKey ?? generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        now: now
      )
      activeName = newName
      lastMutationId = queued.id
    }

    if parentChanged {
      let mutId = generateId()
      let queued = try stateStore.enqueuePendingMutation(
        mutationId: mutId,
        kind: .itemMove,
        itemId: itemId,
        isFolder: isFolder,
        parentId: activeParentId,
        destinationId: destinationId,
        name: activeName,
        previousName: nil,
        mimeType: nil,
        baseWriteETag: isFolder ? nil : baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: nil,
        idempotencyKey: moveIdempotencyKey ?? generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        dependsOnIds: lastMutationId.map { [$0] } ?? [],
        now: now
      )
      activeParentId = destinationId
      lastMutationId = queued.id
    }

    if contentsChanged {
      guard let contentsURL else {
        throw FileProviderError.invalidOperation("File contents URL is required for content modifications.")
      }
      let mutId = generateId()
      let queued = try stateStore.enqueuePendingMutation(
        mutationId: mutId,
        kind: .fileEdit,
        itemId: itemId,
        isFolder: false,
        parentId: activeParentId,
        destinationId: nil,
        name: activeName,
        previousName: nil,
        mimeType: nil,
        baseWriteETag: baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: contentsURL,
        idempotencyKey: generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        dependsOnIds: lastMutationId.map { [$0] } ?? [],
        now: now
      )
      lastMutationId = queued.id
      lastByteSize = queued.byteSize ?? 0
    }

    let metadata: FileProviderItemMetadata
    if isFolder {
      metadata = FileProviderItemMetadata.pendingFolderPlaceholder(
        mutationId: lastMutationId ?? itemId,
        itemId: itemId,
        parentId: activeParentId,
        folderName: activeName,
        modifiedAt: now,
        writeEnabled: true
      )
    } else {
      metadata = FileProviderItemMetadata.pendingUploadPlaceholder(
        saveId: lastMutationId ?? itemId,
        itemId: itemId,
        parentId: activeParentId,
        fileName: activeName,
        byteSize: lastByteSize,
        modifiedAt: now,
        writeETag: baseWriteETag,
        writeEnabled: true
      )
    }
    return FileProviderMutationOutcome(item: metadata, queuedOffline: true)
  }

  // MARK: - Delete Item (-> Trash-only with Active Share-Link Hold)

  public func deleteItem(
    itemIdentifier: String,
    baseWriteETag: String? = nil
  ) throws -> FileProviderDeleteOutcome {
    let (context, offlineOnly) = try acquireWriteContextAllowingOffline()
    let preconditionsSupported = supportsMutationPreconditions()
    if profile == .drive {
      return try deleteItemInDriveMode(
        itemIdentifier: itemIdentifier,
        baseWriteETag: baseWriteETag,
        preconditionsSupported: preconditionsSupported,
        context: context
      )
    }

    let resolvedId = stateStore.resolveServerId(for: itemIdentifier)
    let cached = stateStore.cachedItem(for: resolvedId)
    let etagRec = stateStore.writeETagRecord(for: resolvedId)
    let isFolder = cached?.isFolder ?? false
    let itemName = cached?.name ?? etagRec?.name ?? resolvedId
    let parentId = cached?.parentId ?? etagRec?.parentId
    let effectiveWriteETag: String? = isFolder
      ? nil
      : (FileProviderItemMetadata.normalizedStrongETag(baseWriteETag) ?? cached?.writeETag ?? etagRec?.writeETag)

    let hasQueuedForItem = (profile == .mobile)
      && (stateStore.hasPendingMutations(for: resolvedId)
        || (isFolder && stateStore.hasPendingMutationsAffectingFolder(resolvedId)))
    let matchedBaseContentSha = matchingCachedContentSha256(for: cached, expectedWriteETag: effectiveWriteETag)
    if profile == .mobile, (offlineOnly || Self.isPendingLocalId(resolvedId) || hasQueuedForItem) {
      guard preconditionsSupported else {
        throw FileProviderError.offlineMutationNotSupported(operation: "delete items")
      }
      _ = try enqueueOfflineTrash(
        itemId: resolvedId,
        isFolder: isFolder,
        name: itemName,
        parentId: parentId,
        baseWriteETag: effectiveWriteETag,
        baseContentSha256: matchedBaseContentSha,
        context: context
      )
      return FileProviderDeleteOutcome(queuedOffline: true, jobStillRunning: false)
    }

    // 1. Check active Share Links via shared fail-closed `POST /api/v1/drive/trash/impact` helper.
    switch preflightMobileTrashImpact(itemId: resolvedId, context: context) {
    case .proceed(let activeShareCount, _):
      if activeShareCount > 0 {
        throw FileProviderError.activeShareLinkHold(activeShareCount: activeShareCount)
      }
    case .confirmedAlreadyDeleted:
      stateStore.removeWriteETag(for: resolvedId)
      return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
    case .stopUnauthenticated:
      throw FileProviderError.notAuthenticated
    case .stopTransient(let error):
      if isOfflineError(error) {
        guard preconditionsSupported else {
          throw FileProviderError.offlineMutationNotSupported(operation: "delete items")
        }
        _ = try enqueueOfflineTrash(
          itemId: resolvedId,
          isFolder: isFolder,
          name: itemName,
          parentId: parentId,
          baseWriteETag: effectiveWriteETag,
          baseContentSha256: matchedBaseContentSha,
          context: context
        )
        return FileProviderDeleteOutcome(queuedOffline: true, jobStillRunning: false)
      }
      throw error
    case .retainItem(let error):
      throw error
    }

    // 2. Move to Trash via `POST /api/v1/drive/trash` (never permanent delete).
    let idempotencyKey = generateId()
    var trashPayload: [String: Any] = ["item_ids": [resolvedId]]
    if preconditionsSupported, !isFolder, let etag = effectiveWriteETag {
      trashPayload["expected_write_etag"] = [resolvedId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: trashPayload, options: [.sortedKeys])
    var extraHeaders: [String: String] = ["Content-Type": "application/json"]
    if preconditionsSupported {
      extraHeaders["Idempotency-Key"] = idempotencyKey
    }

    let response: FileProviderHttpResponse
    do {
      response = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/trash",
        extraHeaders: extraHeaders,
        body: body
      )
    } catch let error where isOfflineError(error) {
      if profile == .drive {
        throw asServerUnreachable(error)
      }
      guard preconditionsSupported else {
        throw FileProviderError.offlineMutationNotSupported(operation: "delete items")
      }
      _ = try enqueueOfflineTrash(
        itemId: resolvedId,
        isFolder: isFolder,
        name: itemName,
        parentId: parentId,
        baseWriteETag: effectiveWriteETag,
        baseContentSha256: matchedBaseContentSha,
        idempotencyKey: idempotencyKey,
        context: context
      )
      return FileProviderDeleteOutcome(queuedOffline: true, jobStillRunning: false)
    }

    if response.statusCode == 204 || response.statusCode == 200 || response.statusCode == 404 || response.statusCode == 410 {
      stateStore.removeWriteETag(for: resolvedId)
      return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
    }

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      do {
        let pollOutcome = try pollJob(jobId: jobId, context: context)
        stateStore.removeWriteETag(for: resolvedId)
        switch pollOutcome {
        case .succeeded:
          return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
        case .stillRunning(let stillRunningJobId):
          signalEnumeratorRefresh(parentId: nil)
          if profile == .drive {
            throw FileProviderError.serverUnreachable("Background storage job \(stillRunningJobId) is still running.")
          }
          return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: true)
        }
      } catch FileProviderError.jobFailed(let message) {
        do {
          let remoteLookup = try fetchDriveItemAllowingNotFound(id: resolvedId, context: context)
          if remoteLookup == nil {
            stateStore.removeWriteETag(for: resolvedId)
            return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
          }
          if let remoteLookup,
             !isFolder,
             let expectedETag = effectiveWriteETag,
             FileProviderItemMetadata.normalizedStrongETag(remoteLookup.writeETag) != expectedETag {
            _ = try? handOffStructuralConflict(
              conflictKind: .trashConflict,
              mutationKind: .itemTrash,
              itemId: resolvedId,
              isFolder: isFolder,
              itemName: itemName,
              parentId: remoteLookup.parentId ?? parentId,
              destinationId: nil,
              previousName: nil,
              baseWriteETag: effectiveWriteETag,
              idempotencyKey: idempotencyKey,
              localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
              remoteItem: remoteLookup,
              context: context
            )
            signalEnumeratorRefresh(parentId: parentId)
            throw FileProviderError.versionConflict(currentETag: remoteLookup.writeETag)
          }
        } catch let conflictError as FileProviderError {
          if case .versionConflict = conflictError {
            throw conflictError
          }
        } catch {
          // Live-state lookup failed transiently; surface original job failure.
        }
        throw FileProviderError.jobFailed(message)
      }
    }

    if isVersionConflict412(response) {
      let remoteItem = try? fetchDriveItemAllowingNotFound(id: resolvedId, context: context)
      _ = try? handOffStructuralConflict(
        conflictKind: .trashConflict,
        mutationKind: .itemTrash,
        itemId: resolvedId,
        isFolder: isFolder,
        itemName: itemName,
        parentId: remoteItem?.parentId ?? parentId,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: effectiveWriteETag,
        idempotencyKey: idempotencyKey,
        localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
        remoteItem: remoteItem,
        context: context
      )
      signalEnumeratorRefresh(parentId: parentId)
      throw mapHttpError(response, itemId: resolvedId)
    }

    throw mapHttpError(response, itemId: resolvedId)
  }

  /// `.drive`-mode Trash deletion:
  /// 1. Checks `POST /api/v1/drive/trash/impact` first.
  /// 2. If unconfirmed active Share Links exist, stages a `trashImpactHold` record in both
  ///    the frozen `trash-holds.json` coordinator and `FileProviderConflictHandoffStore`,
  ///    signals `.workingSet`, and throws `.activeShareLinkHold` (failing cleanly without retry loops).
  /// 3. When clear or confirmed via the frozen confirmation record, executes
  ///    `POST /api/v1/drive/trash` (`expected_write_etag` + `Idempotency-Key` + S3 `202` job polling)
  ///    and atomically consumes the confirmation + clears holds, never touching iOS's `pending-saves/`.
  private func deleteItemInDriveMode(
    itemIdentifier: String,
    baseWriteETag: String?,
    preconditionsSupported: Bool,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderDeleteOutcome {
    let resolvedId = itemIdentifier
    let cached = stateStore.cachedItem(for: resolvedId)
    let etagRec = stateStore.writeETagRecord(for: resolvedId)
    let userId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

    var remoteItem: FileProviderDriveItem?
    if cached == nil {
      do {
        remoteItem = try fetchDriveItem(id: resolvedId, context: context)
        if let remoteItem {
          stateStore.saveWriteETags(from: [remoteItem], updatedAt: clock())
        }
      } catch FileProviderError.noSuchItem {
        clearTrashHoldAndConflictState(itemId: resolvedId, context: context)
        stateStore.removeWriteETag(for: resolvedId)
        return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
      } catch let error where isOfflineError(error) {
        throw asServerUnreachable(error)
      }
    }

    let isFolder = remoteItem?.isFolder ?? cached?.isFolder ?? false
    let itemName = remoteItem?.name ?? cached?.name ?? etagRec?.name ?? resolvedId
    let itemPath = remoteItem?.path ?? cached?.path
    let parentId = remoteItem?.parentId ?? cached?.parentId ?? etagRec?.parentId
    let effectiveWriteETag: String? = isFolder
      ? nil
      : (FileProviderItemMetadata.normalizedStrongETag(baseWriteETag)
        ?? FileProviderItemMetadata.normalizedStrongETag(remoteItem?.writeETag)
        ?? cached?.writeETag
        ?? etagRec?.writeETag)

    // 1. Check active Share Links via `POST /api/v1/drive/trash/impact`.
    let impactBody = try JSONSerialization.data(
      withJSONObject: ["item_ids": [resolvedId]],
      options: [.sortedKeys]
    )
    let impactResponse: FileProviderHttpResponse
    do {
      impactResponse = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/trash/impact",
        extraHeaders: ["Content-Type": "application/json"],
        body: impactBody
      )
    } catch let error where isOfflineError(error) {
      throw asServerUnreachable(error)
    }

    if impactResponse.statusCode == 404 || impactResponse.statusCode == 410 {
      clearTrashHoldAndConflictState(itemId: resolvedId, context: context)
      stateStore.removeWriteETag(for: resolvedId)
      return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
    }

    var matchedConfirmation: FileProviderTrashHoldConfirmation?
    if (200...299).contains(impactResponse.statusCode) {
      let impact: DriveTrashImpactDTO
      do {
        impact = try JSONDecoder().decode(DriveTrashImpactDTO.self, from: impactResponse.body)
      } catch {
        throw FileProviderError.serverUnreachable("Failed to decode Share-Link Trash impact response.")
      }
      if impact.activeShareCount > 0 {
        if remoteItem == nil {
          remoteItem = try? fetchDriveItemAllowingNotFound(id: resolvedId, context: context)
        }
        let effectiveItemName = remoteItem?.name ?? itemName
        let effectiveItemPath = remoteItem?.path ?? itemPath
        let effectiveIsFolder = remoteItem?.isFolder ?? isFolder
        let effectiveParentId = remoteItem?.parentId ?? parentId

        let activeShareLinks = try fetchActiveShareLinksForTrashImpact(
          itemId: resolvedId,
          isFolder: effectiveIsFolder,
          itemPath: effectiveItemPath,
          context: context
        )
        let activeShareIds = Set(activeShareLinks.map(\.shareId))

        let existingHold = (!userId.isEmpty)
          ? trashHoldCoordinator?.activeHold(forItemId: resolvedId, instanceUrl: context.instanceUrl, userId: userId)
          : nil

        let candidateIntent = (!userId.isEmpty)
          ? trashHoldCoordinator?.pendingConfirmation(
              forItemId: resolvedId,
              holdId: existingHold?.holdId,
              expectedWriteEtag: effectiveWriteETag,
              activeShareIds: activeShareIds,
              instanceUrl: context.instanceUrl,
              userId: userId
            )
          : nil

        let isConfirmed: Bool
        if let candidateIntent, candidateIntent.action == .confirmTrashAndRevokeShares {
          if !activeShareIds.isEmpty {
            isConfirmed = activeShareIds.isSubset(of: Set(candidateIntent.confirmedShareIds))
              && candidateIntent.confirmedShareIds.count >= impact.activeShareCount
          } else if let existingHold,
                    existingHold.activeShareLinks.isEmpty,
                    impact.activeShareCount <= existingHold.affectedShareCount {
            isConfirmed = true
          } else {
            isConfirmed = false
          }
        } else {
          isConfirmed = false
        }

        if isConfirmed, let candidateIntent {
          matchedConfirmation = candidateIntent
        } else {
          let holdId = try stageDriveTrashImpactHold(
            itemId: resolvedId,
            isFolder: effectiveIsFolder,
            itemName: effectiveItemName,
            itemPath: effectiveItemPath,
            parentId: effectiveParentId,
            expectedWriteETag: effectiveWriteETag,
            activeShareLinks: activeShareLinks,
            activeShareCount: impact.activeShareCount,
            affectedItemCount: impact.affectedItemCount,
            existingHold: existingHold,
            remoteItem: remoteItem,
            context: context
          )
          signalEnumeratorRefresh(parentId: effectiveParentId)
          let existingMeta: FileProviderItemMetadata
          if let remoteItem {
            existingMeta = FileProviderItemMetadata.fromDriveItem(remoteItem, writeEnabled: true)
          } else {
            existingMeta = buildLocalFallbackMetadata(
              itemId: resolvedId,
              isFolder: effectiveIsFolder,
              parentId: effectiveParentId,
              name: effectiveItemName,
              writeETag: effectiveWriteETag
            )
          }
          throw FileProviderError.activeShareLinkHold(
            activeShareCount: impact.activeShareCount,
            holdId: holdId,
            existingItem: existingMeta
          )
        }
      }
    } else if impactResponse.statusCode == 405 || impactResponse.statusCode == 501 {
      throw FileProviderError.cannotSynchronize(
        reason: "This Outpost server does not support Share-Link Trash impact verification.",
        conflictId: nil
      )
    } else {
      throw mapHttpError(impactResponse, itemId: resolvedId)
    }

    // 2. Move to Trash via `POST /api/v1/drive/trash` (never permanent delete).
    let idempotencyKey: String
    if let intentId = matchedConfirmation?.intentId, UUID(uuidString: intentId) != nil {
      idempotencyKey = intentId.lowercased()
    } else {
      idempotencyKey = generateId()
    }
    var trashPayload: [String: Any] = ["item_ids": [resolvedId]]
    if preconditionsSupported, !isFolder, let etag = effectiveWriteETag {
      trashPayload["expected_write_etag"] = [resolvedId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: trashPayload, options: [.sortedKeys])
    var extraHeaders: [String: String] = ["Content-Type": "application/json"]
    if preconditionsSupported {
      extraHeaders["Idempotency-Key"] = idempotencyKey
    }

    let response: FileProviderHttpResponse
    do {
      response = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/trash",
        extraHeaders: extraHeaders,
        body: body
      )
    } catch let error where isOfflineError(error) {
      throw asServerUnreachable(error)
    }

    let finalizeTrashSuccess = { [self] in
      if let confirmed = matchedConfirmation, !userId.isEmpty {
        _ = try? trashHoldCoordinator?.consumeConfirmation(
          itemId: resolvedId,
          intentId: confirmed.intentId,
          expectedWriteEtag: effectiveWriteETag,
          instanceUrl: context.instanceUrl,
          userId: userId,
          now: FileProviderDateParser.formatISO8601(clock())
        )
      }
      clearTrashHoldAndConflictState(itemId: resolvedId, context: context)
      stateStore.removeWriteETag(for: resolvedId)
    }

    if response.statusCode == 204 || response.statusCode == 200 || response.statusCode == 404 || response.statusCode == 410 {
      finalizeTrashSuccess()
      return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
    }

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      do {
        let pollOutcome = try pollJob(jobId: jobId, context: context)
        switch pollOutcome {
        case .succeeded:
          finalizeTrashSuccess()
          return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
        case .stillRunning(let stillRunningJobId):
          signalEnumeratorRefresh(parentId: nil)
          throw FileProviderError.serverUnreachable("Background storage job \(stillRunningJobId) is still running.")
        }
      } catch FileProviderError.jobFailed(let message) {
        // Classify S3 job failure against live server state (no English substring matching).
        let latestRemote: FileProviderDriveItem?
        let liveLookupSucceeded: Bool
        do {
          latestRemote = try fetchDriveItemAllowingNotFound(id: resolvedId, context: context)
          liveLookupSucceeded = true
        } catch {
          latestRemote = nil
          liveLookupSucceeded = false
        }
        if liveLookupSucceeded {
          guard let latestRemote else {
            finalizeTrashSuccess()
            return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
          }
          if !isFolder,
             let expectedETag = effectiveWriteETag,
             FileProviderItemMetadata.normalizedStrongETag(latestRemote.writeETag) != expectedETag {
            let written = try? handOffStructuralConflict(
              conflictKind: .trashConflict,
              mutationKind: .itemTrash,
              itemId: resolvedId,
              isFolder: isFolder,
              itemName: itemName,
              parentId: latestRemote.parentId ?? parentId,
              destinationId: nil,
              previousName: nil,
              baseWriteETag: effectiveWriteETag,
              idempotencyKey: idempotencyKey,
              localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
              remoteItem: latestRemote,
              context: context
            )
            signalEnumeratorRefresh(parentId: parentId)
            throw FileProviderError.cannotSynchronize(
              reason: "The file changed on your Outpost server before it could be moved to Trash.",
              conflictId: written?.envelope.conflictId
            )
          }
          if matchedConfirmation == nil,
             let impactCheckBody = try? JSONSerialization.data(
               withJSONObject: ["item_ids": [resolvedId]],
               options: [.sortedKeys]
             ),
             let liveImpactResp = try? sendAuthenticated(
               context: context,
               method: "POST",
               apiPath: "/api/v1/drive/trash/impact",
               extraHeaders: ["Content-Type": "application/json"],
               body: impactCheckBody
             ),
             (200...299).contains(liveImpactResp.statusCode),
             let liveImpact = try? JSONDecoder().decode(DriveTrashImpactDTO.self, from: liveImpactResp.body),
             liveImpact.activeShareCount > 0 {
            let activeShareLinks = (try? fetchActiveShareLinksForTrashImpact(
              itemId: resolvedId,
              isFolder: latestRemote.isFolder,
              itemPath: latestRemote.path,
              context: context
            )) ?? []
            let holdId = try? stageDriveTrashImpactHold(
              itemId: resolvedId,
              isFolder: latestRemote.isFolder,
              itemName: latestRemote.name,
              itemPath: latestRemote.path,
              parentId: latestRemote.parentId ?? parentId,
              expectedWriteETag: effectiveWriteETag,
              activeShareLinks: activeShareLinks,
              activeShareCount: liveImpact.activeShareCount,
              affectedItemCount: liveImpact.affectedItemCount,
              existingHold: nil,
              remoteItem: latestRemote,
              context: context
            )
            signalEnumeratorRefresh(parentId: latestRemote.parentId ?? parentId)
            let meta = FileProviderItemMetadata.fromDriveItem(latestRemote, writeEnabled: true)
            throw FileProviderError.activeShareLinkHold(
              activeShareCount: liveImpact.activeShareCount,
              holdId: holdId,
              existingItem: meta
            )
          }
        }
        throw FileProviderError.jobFailed(message)
      }
    }

    if response.statusCode == 412 {
      let latestRemote = try? fetchDriveItemAllowingNotFound(id: resolvedId, context: context)
      let written = try? handOffStructuralConflict(
        conflictKind: .trashConflict,
        mutationKind: .itemTrash,
        itemId: resolvedId,
        isFolder: isFolder,
        itemName: itemName,
        parentId: latestRemote?.parentId ?? parentId,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: effectiveWriteETag,
        idempotencyKey: idempotencyKey,
        localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
        remoteItem: latestRemote,
        context: context
      )
      signalEnumeratorRefresh(parentId: parentId)
      throw FileProviderError.cannotSynchronize(
        reason: "The file changed on your Outpost server before it could be moved to Trash.",
        conflictId: written?.envelope.conflictId
      )
    }

    throw mapHttpError(response, itemId: resolvedId)
  }

  private func fetchActiveShareLinksForTrashImpact(
    itemId: String,
    isFolder: Bool,
    itemPath: String?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> [FileProviderTrashHoldShareLink] {
    var collected: [FileProviderTrashHoldShareLink] = []
    var cursor: String?
    let maxPages = 100
    let normalizedFolderPrefix: String? = {
      guard isFolder, let rawPath = itemPath?.trimmingCharacters(in: .whitespacesAndNewlines), !rawPath.isEmpty else {
        return nil
      }
      let trimmed = rawPath.hasSuffix("/") ? String(rawPath.dropLast()) : rawPath
      return "\(trimmed)/"
    }()

    for pageIndex in 0..<maxPages {
      var queryItems = [
        URLQueryItem(name: "lifecycle", value: "current"),
        URLQueryItem(name: "limit", value: "200"),
      ]
      if !isFolder {
        queryItems.append(URLQueryItem(name: "item_id", value: itemId))
      }
      if let cursor, !cursor.isEmpty {
        queryItems.append(URLQueryItem(name: "cursor", value: cursor))
      }

      let response: FileProviderHttpResponse
      do {
        response = try sendAuthenticated(
          context: context,
          method: "GET",
          apiPath: "/api/v1/shares",
          queryItems: queryItems
        )
      } catch let error where isOfflineError(error) {
        throw asServerUnreachable(error)
      }

      guard (200...299).contains(response.statusCode) else {
        throw mapHttpError(response, itemId: itemId)
      }
      let page: DriveShareLinksPageDTO
      do {
        page = try JSONDecoder().decode(DriveShareLinksPageDTO.self, from: response.body)
      } catch {
        throw FileProviderError.serverUnreachable("Failed to decode active Share Links listing.")
      }

      for link in page.items {
        if let status = link.status?.lowercased(), status != "active" {
          continue
        }
        let matchesItem: Bool
        if link.itemId == itemId {
          matchesItem = true
        } else if let prefix = normalizedFolderPrefix, let linkPath = link.itemPath {
          matchesItem = linkPath.hasPrefix(prefix)
        } else {
          matchesItem = false
        }
        if matchesItem {
          collected.append(
            FileProviderTrashHoldShareLink(
              shareId: link.id,
              label: (link.label?.isEmpty == false) ? link.label : nil,
              itemId: link.itemId,
              itemPath: link.itemPath,
              expiresAt: link.expiresAt
            )
          )
        }
      }

      if !page.hasMore || (page.nextCursor?.isEmpty != false) {
        return collected.sorted { $0.shareId < $1.shareId }
      }
      if pageIndex == maxPages - 1 {
        throw FileProviderError.serverUnreachable("Active Share Links listing exceeded pagination safety limit.")
      }
      cursor = page.nextCursor
    }

    return collected.sorted { $0.shareId < $1.shareId }
  }

  private func stageDriveTrashImpactHold(
    itemId: String,
    isFolder: Bool,
    itemName: String,
    itemPath: String?,
    parentId: String?,
    expectedWriteETag: String?,
    activeShareLinks: [FileProviderTrashHoldShareLink],
    activeShareCount: Int,
    affectedItemCount: Int,
    existingHold: FileProviderTrashHoldRecord?,
    remoteItem: FileProviderDriveItem?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> String {
    let now = FileProviderDateParser.formatISO8601(clock())
    guard let userId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines), !userId.isEmpty else {
      throw FileProviderError.localIOError("Cannot stage Share-Link Trash-impact hold without a signed-in userId.")
    }
    let incomingShareIds = Set(activeShareLinks.map(\.shareId))

    let holdId: String
    let createdAt: String
    if let existingHold,
       existingHold.expectedWriteEtag == expectedWriteETag,
       existingHold.affectedShareCount == activeShareCount,
       Set(existingHold.activeShareLinks.map(\.shareId)) == incomingShareIds {
      holdId = existingHold.holdId
      createdAt = existingHold.createdAt
    } else {
      holdId = "hold_\(generateId())"
      createdAt = now
    }

    let holdRecord = FileProviderTrashHoldRecord(
      holdId: holdId,
      itemId: itemId,
      itemKind: isFolder ? .folder : .file,
      itemName: itemName,
      itemPath: itemPath,
      expectedWriteEtag: expectedWriteETag,
      activeShareLinks: activeShareLinks,
      affectedShareCount: activeShareCount,
      createdAt: createdAt,
      updatedAt: now
    )

    try trashHoldCoordinator?.upsertHold(
      holdRecord,
      instanceUrl: context.instanceUrl,
      userId: userId,
      now: now
    )

    // Keep at most one `trash_impact_hold` conflict envelope per item in the shared hand-off store.
    let existingHoldEnvelopes = conflictHandoffStore.listConflictEnvelopes(
      forItemId: itemId,
      instanceUrl: context.instanceUrl,
      userId: userId
    ).filter { $0.conflictKind == .trashImpactHold && $0.conflictId != holdId }
    for stale in existingHoldEnvelopes {
      _ = try? conflictHandoffStore.removeConflict(conflictId: stale.conflictId)
    }

    _ = try conflictHandoffStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: holdId,
        instanceUrl: context.instanceUrl,
        userId: userId,
        source: FileProviderConstants.driveConflictHandoffSource,
        conflictKind: .trashImpactHold,
        mutationKind: .itemTrash,
        itemId: itemId,
        itemKind: isFolder ? .folder : .file,
        itemName: itemName,
        itemPath: itemPath ?? remoteItem?.path,
        parentId: parentId ?? remoteItem?.parentId,
        destinationId: nil,
        previousName: nil,
        mimeType: isFolder ? nil : remoteItem?.mimeType,
        idempotencyKey: generateId(),
        createdAt: createdAt,
        localSourceURL: nil,
        localExpectedSha256: nil,
        localModifiedAt: now,
        localDeviceName: localDeviceName(),
        localBaseWriteEtag: isFolder ? nil : expectedWriteETag,
        serverSourceURL: nil,
        serverWriteEtag: isFolder ? nil : (remoteItem?.writeETag ?? expectedWriteETag),
        serverContentSha256: remoteItem?.contentSha256,
        serverByteSize: remoteItem.map(\.sizeBytes),
        serverModifiedAt: remoteItem?.modifiedAt,
        serverLastModifiedDeviceName: remoteItem?.lastModifiedDeviceName,
        serverLastModifiedSource: remoteItem?.lastModifiedSource,
        activeShareCount: activeShareCount,
        affectedItemCount: affectedItemCount
      )
    )

    return holdId
  }

  private func clearTrashHoldAndConflictState(
    itemId: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) {
    let userId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !userId.isEmpty {
      try? trashHoldCoordinator?.removeHold(
        forItemId: itemId,
        instanceUrl: context.instanceUrl,
        userId: userId,
        now: FileProviderDateParser.formatISO8601(clock())
      )
    }
    let existing = conflictHandoffStore.listConflictEnvelopes(
      forItemId: itemId,
      instanceUrl: context.instanceUrl,
      userId: userId.isEmpty ? nil : userId
    )
    for env in existing {
      _ = try? conflictHandoffStore.removeConflict(conflictId: env.conflictId)
    }
  }

  private func clearActiveNonHoldConflicts(
    forItemId itemId: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) {
    guard profile == .drive else { return }
    let userId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let existing = conflictHandoffStore.listConflictEnvelopes(
      forItemId: itemId,
      instanceUrl: context.instanceUrl,
      userId: userId.isEmpty ? nil : userId
    )
    var removedAny = false
    for env in existing where env.conflictKind != .trashImpactHold {
      if (try? conflictHandoffStore.removeConflict(conflictId: env.conflictId)) == true {
        removedAny = true
      }
    }
    if removedAny {
      signalEnumeratorRefresh(parentId: nil)
    }
  }

  private func enqueueOfflineTrash(
    itemId: String,
    isFolder: Bool,
    name: String,
    parentId: String?,
    baseWriteETag: String?,
    baseContentSha256: String?,
    idempotencyKey: String? = nil,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> PendingDriveMutation {
    try stateStore.enqueuePendingMutation(
      mutationId: generateId(),
      kind: .itemTrash,
      itemId: itemId,
      isFolder: isFolder,
      parentId: parentId,
      destinationId: nil,
      name: name,
      previousName: nil,
      mimeType: nil,
      baseWriteETag: isFolder ? nil : baseWriteETag,
      baseContentSha256: baseContentSha256,
      sourceFileURL: nil,
      idempotencyKey: idempotencyKey ?? generateId(),
      instanceUrl: context.instanceUrl,
      userId: context.userId,
      now: clock()
    )
  }

  /// Explicitly confirms a held offline Trash mutation after the User approves revoking
  /// its active Share Links so the next replay sends `POST /api/v1/drive/trash`.
  public func confirmHeldTrash(mutationId: String) throws {
    if let existing = stateStore.pendingMutation(id: mutationId), existing.kind == .itemTrash {
      let holdConflictId = FileProviderConflictHandoffStore.deterministicConflictId(
        from: existing.idempotencyKey,
        suffix: "\(FileProviderConflictMutationKind.itemTrash.rawValue)|\(FileProviderConflictKind.trashConflict.rawValue)"
      )
      _ = try? conflictHandoffStore.removeConflict(conflictId: holdConflictId)
    }
    _ = try stateStore.updatePendingMutation(id: mutationId) { current in
      guard current.kind == .itemTrash else { return current }
      return current.withConfirmedActiveShareCount(
        max(current.observedActiveShareCount, current.confirmedActiveShareCount),
        newIdempotencyKey: generateId()
      )
    }
  }

  /// Cancels a held offline Trash mutation so the item remains untouched on the server.
  public func cancelHeldTrash(mutationId: String) {
    if let existing = stateStore.pendingMutation(id: mutationId), existing.kind == .itemTrash {
      let holdConflictId = FileProviderConflictHandoffStore.deterministicConflictId(
        from: existing.idempotencyKey,
        suffix: "\(FileProviderConflictMutationKind.itemTrash.rawValue)|\(FileProviderConflictKind.trashConflict.rawValue)"
      )
      _ = try? conflictHandoffStore.removeConflict(conflictId: holdConflictId)
    }
    stateStore.removePendingMutation(id: mutationId)
  }

  // MARK: - Best-Effort Thumbnails

  public func fetchThumbnail(itemIdentifier: String, version: String? = nil) -> Data? {
    guard let context = try? requireAuthenticated() else {
      return nil
    }
    var queryItems: [URLQueryItem] = []
    if let version, !version.isEmpty {
      queryItems.append(URLQueryItem(name: "version", value: version))
    }

    let apiPath = "/api/v1/drive/items/\(percentEncodePathSegment(itemIdentifier))/thumbnail"
    for attempt in 0...FileProviderConstants.thumbnailMax202Retries {
      guard let response = try? sendAuthenticated(
        context: context,
        method: "GET",
        apiPath: apiPath,
        queryItems: queryItems
      ) else {
        return nil
      }

      if (response.statusCode == 200 || response.statusCode == 206), !response.body.isEmpty {
        return response.body
      }

      if response.statusCode == 202, attempt < FileProviderConstants.thumbnailMax202Retries {
        let retryAfter = response.headerValue("Retry-After").flatMap(TimeInterval.init)
        let delay = min(
          max(retryAfter ?? FileProviderConstants.thumbnailDefaultRetryDelaySeconds, 0.1),
          FileProviderConstants.thumbnailMaxRetryDelaySeconds
        )
        sleep(delay)
        continue
      }

      return nil
    }
    return nil
  }

  // MARK: - Unified Causal Offline Replay

  /// Backwards-compatible entry point called by `OutpostFileProviderEnumerator`.
  public func replayPendingSaves(
    temporaryDirectoryURL: URL,
    progress: Progress? = nil
  ) -> FileProviderReplaySummary {
    replayPendingMutations(temporaryDirectoryURL: temporaryDirectoryURL, progress: progress)
  }

  /// Replays queued offline Drive mutations in strict causal dependency order.
  /// Non-blocking across concurrent Apple Files enumerator calls: if another replay pass
  /// is already in flight, returns immediately so folder browsing never stalls on an S3 poll.
  public func replayPendingMutations(
    temporaryDirectoryURL: URL,
    progress: Progress? = nil
  ) -> FileProviderReplaySummary {
    replayPendingMutations(
      temporaryDirectoryURL: temporaryDirectoryURL,
      progress: progress,
      skipMutationIds: []
    )
  }

  internal func replayPendingMutations(
    temporaryDirectoryURL: URL,
    progress: Progress? = nil,
    skipMutationIds: Set<String>
  ) -> FileProviderReplaySummary {
    // In `.drive` mode macOS `fileproviderd` owns the durable APFS pending queue;
    // the iOS `pending-saves/` replay path is completely disabled (`ADR-0039`).
    guard profile == .mobile else {
      return FileProviderReplaySummary()
    }
    guard replayLock.try() else {
      return FileProviderReplaySummary()
    }
    let summary: FileProviderReplaySummary
    let parentsToRefresh: [String]

    do {
      let result = replayPendingMutationsLocked(
        temporaryDirectoryURL: temporaryDirectoryURL,
        progress: progress,
        skipMutationIds: skipMutationIds
      )
      summary = result
      parentsToRefresh = result.refreshedParentIds
    }
    replayLock.unlock()

    // Invoke enumerator refresh callbacks strictly outside `replayLock` to prevent deadlocks.
    for parent in parentsToRefresh {
      signalEnumeratorRefresh(parentId: parent == FileProviderConstants.rootIdentifier ? nil : parent)
    }

    return summary
  }

  private func replayPendingMutationsLocked(
    temporaryDirectoryURL: URL,
    progress: Progress?,
    skipMutationIds: Set<String> = []
  ) -> FileProviderReplaySummary {
    let initialSnapshot = stateStore.listPendingMutations()
    guard !initialSnapshot.isEmpty else {
      return FileProviderReplaySummary()
    }
    guard let context = try? requireWriteEnabled() else {
      return FileProviderReplaySummary(
        retainedOfflineIds: initialSnapshot.map(\.id),
        stoppedForTransientFailure: true
      )
    }

    let preconditionsSupported = supportsMutationPreconditions()
    let currentOrigin = FileProviderInstanceURLResolver.normalizeOrigin(context.instanceUrl)
    let activeUserId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    var succeededIds: [String] = []
    var handedOffConflictIds: [String] = []
    var heldShareLinkIds: [String] = []
    var retainedOfflineIds: [String] = []
    var discardedMismatchedIds: [String] = []
    var refreshedParents: Set<String> = []
    var retryableBusyOrJobIds: [String] = []
    var heldCapabilityIds: [String] = []
    var terminalRetainedIds: [String] = []
    var blockedMutationIds: Set<String> = []
    var blockedItemIds: Set<String> = []
    var activeConflictSeedIds: Set<String> = []

    // Prevent follow-up queued mutations on items with a pending hand-off Sync Conflict
    // envelope still present in `conflictHandoffStore` from overtaking it across replay
    // passes before the main app ingests the envelope, and keep holding any ancestor
    // folder Move to Trash while a direct or transitive descendant has an unresolved conflict.
    let heldTrashKeys = Set(
      initialSnapshot
        .filter { $0.kind == .itemTrash && $0.heldForActiveShareLinks }
        .map { "\($0.itemId)|\($0.idempotencyKey)" }
    )
    for envelope in conflictHandoffStore.listConflictEnvelopes() {
      guard envelope.conflictKind != .trashImpactHold else { continue }
      guard FileProviderInstanceURLResolver.normalizeOrigin(envelope.instanceUrl) == currentOrigin,
            !activeUserId.isEmpty,
            envelope.userId == activeUserId else {
        continue
      }
      if envelope.conflictKind == .trashConflict
        && envelope.mutationKind == .itemTrash
        && heldTrashKeys.contains("\(envelope.itemId)|\(envelope.idempotencyKey)")
      {
        continue
      }
      blockedItemIds.insert(envelope.itemId)
      activeConflictSeedIds.insert(envelope.itemId)
      if let parentId = envelope.parentId, !parentId.isEmpty {
        activeConflictSeedIds.insert(parentId)
      }
      if let destinationId = envelope.destinationId, !destinationId.isEmpty {
        activeConflictSeedIds.insert(destinationId)
      }
    }

    for (index, snapshotEntry) in initialSnapshot.enumerated() {
      // Re-read the latest persisted mutation so causal ID/ETag/name/parent rewrites
      // written by earlier steps in this loop take effect immediately!
      guard let mutation = stateStore.pendingMutation(id: snapshotEntry.id) else {
        continue
      }

      let mutOrigin = FileProviderInstanceURLResolver.normalizeOrigin(mutation.instanceUrl)
      let mutUserId = mutation.userId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let userMatches = !mutUserId.isEmpty && !activeUserId.isEmpty && mutUserId == activeUserId
      guard mutOrigin == currentOrigin && userMatches else {
        stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
        discardedMismatchedIds.append(mutation.id)
        continue
      }

      // Already deferred in this drain pass -> retain without blocking unrelated items.
      if skipMutationIds.contains(mutation.id) {
        retainedOfflineIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        continue
      }

      // Already held for active Share Links -> skip without blocking independent items.
      if mutation.kind == .itemTrash
        && mutation.heldForActiveShareLinks
        && mutation.observedActiveShareCount > mutation.confirmedActiveShareCount
      {
        heldShareLinkIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        continue
      }

      // Capability gate for structural mutations if capabilities were downgraded.
      if (mutation.kind == .itemRename || mutation.kind == .itemMove || mutation.kind == .itemTrash)
        && !preconditionsSupported
      {
        retainedOfflineIds.append(mutation.id)
        heldCapabilityIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        continue
      }

      // Check causal dependencies (persisted + dynamic transitive folder-Trash & slot-vacating)
      // and unresolved local parent/destination/item IDs.
      let remainingMutations = stateStore.listPendingMutations()
      let remainingIds = Set(remainingMutations.map(\.id))
      let hasBlockedDep = mutation.dependsOnIds.contains { depId in
        blockedMutationIds.contains(depId) || remainingIds.contains(depId)
      }
      let hasDynamicEarlierBlocker = stateStore.hasBlockingEarlierMutation(
        for: mutation,
        among: remainingMutations
      )
      let itemBlocked = blockedItemIds.contains(mutation.itemId)
      let parentBlocked: Bool = {
        guard let parentId = mutation.parentId else { return false }
        return blockedItemIds.contains(parentId) || Self.isPendingLocalId(stateStore.resolveServerId(for: parentId))
      }()
      let destBlocked: Bool = {
        guard mutation.kind == .itemMove, let destId = mutation.destinationId else { return false }
        return blockedItemIds.contains(destId) || Self.isPendingLocalId(stateStore.resolveServerId(for: destId))
      }()

      let folderTrashBlockedByConflictDescendant: Bool = {
        guard mutation.kind == .itemTrash, mutation.isFolder, !activeConflictSeedIds.isEmpty else {
          return false
        }
        return stateStore.hasDescendant(
          among: Array(activeConflictSeedIds),
          insideFolder: mutation.itemId,
          includingPendingMutations: remainingMutations
        )
      }()

      if hasBlockedDep || hasDynamicEarlierBlocker || itemBlocked || parentBlocked || destBlocked || folderTrashBlockedByConflictDescendant {
        retainedOfflineIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        continue
      }

      // For non-create mutations on a `pending:` ID whose create no longer exists:
      if mutation.kind != .folderCreate && mutation.kind != .fileCreate && Self.isPendingLocalId(mutation.itemId) {
        let resolved = stateStore.resolveServerId(for: mutation.itemId)
        if Self.isPendingLocalId(resolved) {
          if mutation.kind == .itemTrash {
            stateStore.applyCausalTrashCompletion(
              completedMutationId: mutation.id,
              expectedIdempotencyKey: mutation.idempotencyKey,
              serverItemId: mutation.itemId
            )
            succeededIds.append(mutation.id)
          } else {
            retainedOfflineIds.append(mutation.id)
            blockedMutationIds.insert(mutation.id)
            blockedItemIds.insert(mutation.itemId)
          }
          continue
        }
      }

      let stepOutcome = replaySingleMutation(
        mutation,
        temporaryDirectoryURL: temporaryDirectoryURL,
        progress: progress,
        context: context
      )

      switch stepOutcome {
      case .succeeded(let refreshParent):
        succeededIds.append(mutation.id)
        if let refreshParent {
          refreshedParents.insert(refreshParent)
        }
      case .handedOffConflict(let extraConflictIds, let refreshParent):
        handedOffConflictIds.append(mutation.id)
        handedOffConflictIds.append(contentsOf: extraConflictIds)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        activeConflictSeedIds.insert(mutation.itemId)
        if let parentId = mutation.parentId, !parentId.isEmpty {
          activeConflictSeedIds.insert(parentId)
        }
        if let destinationId = mutation.destinationId, !destinationId.isEmpty {
          activeConflictSeedIds.insert(destinationId)
        }
        if let refreshParent {
          refreshedParents.insert(refreshParent)
        }
      case .heldShareLink(let refreshParent):
        heldShareLinkIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        if let refreshParent {
          refreshedParents.insert(refreshParent)
        }
      case .retainedRetryableInDrain:
        retainedOfflineIds.append(mutation.id)
        retryableBusyOrJobIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
      case .retainedTerminal:
        retainedOfflineIds.append(mutation.id)
        terminalRetainedIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
      case .stopTransient, .stopUnauthenticated:
        retainedOfflineIds.append(mutation.id)
        for remainingEntry in initialSnapshot.dropFirst(index + 1) {
          if stateStore.pendingMutation(id: remainingEntry.id) != nil {
            retainedOfflineIds.append(remainingEntry.id)
          }
        }
        return FileProviderReplaySummary(
          succeededIds: succeededIds,
          handedOffConflictIds: handedOffConflictIds,
          heldShareLinkIds: heldShareLinkIds,
          retainedOfflineIds: retainedOfflineIds,
          discardedMismatchedIds: discardedMismatchedIds,
          refreshedParentIds: refreshedParents.sorted(),
          retryableBusyOrJobIds: retryableBusyOrJobIds,
          heldCapabilityIds: heldCapabilityIds,
          terminalRetainedIds: terminalRetainedIds,
          stoppedForTransientFailure: true
        )
      case .discardedTerminal:
        stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
        discardedMismatchedIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
      }
    }

    return FileProviderReplaySummary(
      succeededIds: succeededIds,
      handedOffConflictIds: handedOffConflictIds,
      heldShareLinkIds: heldShareLinkIds,
      retainedOfflineIds: retainedOfflineIds,
      discardedMismatchedIds: discardedMismatchedIds,
      refreshedParentIds: refreshedParents.sorted(),
      retryableBusyOrJobIds: retryableBusyOrJobIds,
      heldCapabilityIds: heldCapabilityIds,
      terminalRetainedIds: terminalRetainedIds,
      stoppedForTransientFailure: false
    )
  }

  private enum SingleReplayResult {
    case succeeded(refreshParent: String?)
    case handedOffConflict(extraConflictIds: [String] = [], refreshParent: String?)
    case heldShareLink(refreshParent: String?)
    case retainedRetryableInDrain
    case retainedTerminal
    case stopTransient
    case stopUnauthenticated
    case discardedTerminal
  }

  private enum ReplayControlError: Error {
    case storageJobConflict(String)
  }

  private enum MobileTrashImpactPreflightOutcome {
    case proceed(activeShareCount: Int, affectedItemCount: Int)
    case confirmedAlreadyDeleted
    case retainItem(error: FileProviderError)
    case stopTransient(error: Error)
    case stopUnauthenticated
  }

  private enum DetailedJobPollOutcome: Equatable, Sendable {
    case succeeded
    case stillRunning(jobId: String)
    case missing(jobId: String)
  }

  private static let maxMissingJobLookupRetries = 3

  /// Shared fail-closed `POST /api/v1/drive/trash/impact` preflight helper for both
  /// queued and online `.mobile` deletes (ADR-0009):
  /// - Never sends Trash and never discards queued Trash on `403`, `405`, `410`, `429`,
  ///   `501`, `5xx`, network error, or malformed/missing-count `2xx`.
  /// - Always confirms `404` via live `GET /api/v1/drive/items/{id}` before treating the
  ///   item as already deleted (unknown routes return `404 not_found` too).
  /// - Preserves `ADR-0036` rejected-refresh terminal wipes while retaining the queue and
  ///   stopping the pass on a non-revoked post-refresh `401`.
  private func preflightMobileTrashImpact(
    itemId: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) -> MobileTrashImpactPreflightOutcome {
    let impactBody: Data
    do {
      impactBody = try JSONSerialization.data(
        withJSONObject: ["item_ids": [itemId]],
        options: [.sortedKeys]
      )
    } catch {
      return .retainItem(error: .localIOError("Failed to encode Trash impact request."))
    }

    let impactResponse: FileProviderHttpResponse
    do {
      impactResponse = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/trash/impact",
        extraHeaders: ["Content-Type": "application/json"],
        body: impactBody
      )
    } catch FileProviderError.notAuthenticated {
      return .stopUnauthenticated
    } catch let error where isTransientStopError(error) {
      return .stopTransient(error: error)
    } catch let error as FileProviderError {
      return .retainItem(error: error)
    } catch {
      return .stopTransient(error: error)
    }

    if (200...299).contains(impactResponse.statusCode) {
      do {
        let impact = try JSONDecoder().decode(DriveTrashImpactDTO.self, from: impactResponse.body)
        return .proceed(
          activeShareCount: impact.activeShareCount,
          affectedItemCount: impact.affectedItemCount
        )
      } catch {
        return .retainItem(
          error: .httpError(
            statusCode: impactResponse.statusCode,
            code: "malformed_response",
            message: "Malformed or missing active_share_count in Share-Link Trash impact response."
          )
        )
      }
    }

    if impactResponse.statusCode == 404 {
      return confirmDeletedAfter404TrashImpact(itemId: itemId, context: context)
    }

    if impactResponse.statusCode == 401 {
      return .stopUnauthenticated
    }

    // 501 Not Implemented must fail closed per-item rather than stopping the whole pass as 5xx.
    if impactResponse.statusCode == 501 {
      return .retainItem(error: mapHttpError(impactResponse, itemId: itemId))
    }

    if impactResponse.statusCode == 408
      || impactResponse.statusCode == 429
      || (500...599).contains(impactResponse.statusCode)
    {
      return .stopTransient(error: mapHttpError(impactResponse, itemId: itemId))
    }

    return .retainItem(error: mapHttpError(impactResponse, itemId: itemId))
  }

  private func confirmDeletedAfter404TrashImpact(
    itemId: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) -> MobileTrashImpactPreflightOutcome {
    let response: FileProviderHttpResponse
    do {
      response = try sendAuthenticated(
        context: context,
        method: "GET",
        apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(itemId))"
      )
    } catch FileProviderError.notAuthenticated {
      return .stopUnauthenticated
    } catch let error where isTransientStopError(error) {
      return .stopTransient(error: error)
    } catch let error as FileProviderError {
      return .retainItem(error: error)
    } catch {
      return .stopTransient(error: error)
    }

    if response.statusCode == 404 || response.statusCode == 410 {
      return .confirmedAlreadyDeleted
    }
    if (200...299).contains(response.statusCode) {
      return .retainItem(
        error: .httpError(
          statusCode: 404,
          code: "trash_impact_unavailable",
          message: "Trash impact check returned 404 while the item still exists on the server."
        )
      )
    }
    if response.statusCode == 401 {
      return .stopUnauthenticated
    }
    if response.statusCode == 408
      || response.statusCode == 429
      || (500...599).contains(response.statusCode)
    {
      return .stopTransient(error: mapHttpError(response, itemId: itemId))
    }
    return .retainItem(error: mapHttpError(response, itemId: itemId))
  }

  private func matchingCachedContentSha256(
    for cachedItem: CachedDriveItemRecord?,
    expectedWriteETag: String?
  ) -> String? {
    guard let cachedItem,
          !cachedItem.isFolder,
          let expected = FileProviderItemMetadata.normalizedStrongETag(expectedWriteETag),
          let cachedETag = FileProviderItemMetadata.normalizedStrongETag(cachedItem.writeETag),
          cachedETag == expected else {
      return nil
    }
    return cachedItem.contentSha256
  }

  private func isStorageJobConflict(_ response: FileProviderHttpResponse) -> Bool {
    guard response.statusCode == 409 else { return false }
    let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
    return problem?.code == "storage_job_conflict"
  }

  /// Matches any permanent HTTP 409 conflict (excluding transient `storage_job_conflict`) so
  /// server conflict codes such as `already_exists`, `protected_notes`, `invalid_destination`,
  /// `source_name_conflict`, `source_changed`, and `destination_changed` hand off cleanly
  /// instead of retrying forever.
  private func isNameCollision409(_ response: FileProviderHttpResponse) -> Bool {
    response.statusCode == 409 && !isStorageJobConflict(response)
  }

  private func isVersionConflict412(_ response: FileProviderHttpResponse) -> Bool {
    guard response.statusCode == 412 else { return false }
    let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
    let code = problem?.code
    return code == nil || code == "version_conflict"
  }

  private func isTransientStopError(_ error: Error) -> Bool {
    if isOfflineError(error) {
      return true
    }
    if case FileProviderError.httpError(let statusCode, _, _) = error {
      return statusCode == 408 || statusCode == 429 || (500...599).contains(statusCode)
    }
    return false
  }

  private func replaySingleMutation(
    _ mutation: PendingDriveMutation,
    temporaryDirectoryURL: URL,
    progress: Progress?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) -> SingleReplayResult {
    do {
      switch mutation.kind {
      case .folderCreate:
        return try replayFolderCreate(mutation, context: context)
      case .fileCreate:
        return try replayFileCreate(mutation, temporaryDirectoryURL: temporaryDirectoryURL, progress: progress, context: context)
      case .fileEdit:
        return try replayFileEdit(mutation, temporaryDirectoryURL: temporaryDirectoryURL, progress: progress, context: context)
      case .itemRename:
        return try replayItemRename(mutation, temporaryDirectoryURL: temporaryDirectoryURL, context: context)
      case .itemMove:
        return try replayItemMove(mutation, temporaryDirectoryURL: temporaryDirectoryURL, context: context)
      case .itemTrash:
        return try replayItemTrash(mutation, temporaryDirectoryURL: temporaryDirectoryURL, context: context)
      }
    } catch FileProviderError.notAuthenticated {
      return .stopUnauthenticated
    } catch ReplayControlError.storageJobConflict {
      // Skip ONLY this busy item and its dependents so independent subtrees complete.
      return .retainedRetryableInDrain
    } catch let error where isTransientStopError(error) {
      // Abort the drain pass on network errors, 408, 429, and 5xx (other than trash/impact 501).
      return .stopTransient
    } catch {
      // Never silently destroy a user's queued bytes or mutations on unexpected/non-retryable
      // errors (403, 413, 422, local I/O): retain in queue and skip only this subtree.
      return .retainedTerminal
    }
  }

  private func replayFolderCreate(
    _ mutation: PendingDriveMutation,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }

    // Crash recovery: if a prior pass mapped this local folder ID before terminating,
    // finish causal completion cleanly without re-POSTing.
    if let alreadyMappedServerId = stateStore.mappedServerId(for: mutation.itemId) {
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: alreadyMappedServerId,
        isFolder: true,
        updatedName: mutation.name,
        updatedParentId: resolvedParent,
        updatedWriteETag: nil,
        updatedContentSha256: nil,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    var payload: [String: Any] = ["name": mutation.name]
    if let resolvedParent {
      payload["parent_id"] = resolvedParent
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    let response = try sendAuthenticated(
      context: context,
      method: "POST",
      apiPath: "/api/v1/drive/items/folders",
      extraHeaders: [
        "Content-Type": "application/json",
        "Idempotency-Key": mutation.idempotencyKey,
      ],
      body: body
    )

    if (200...299).contains(response.statusCode) {
      let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: item.id,
        isFolder: true,
        updatedName: item.name,
        updatedParentId: item.parentId ?? resolvedParent,
        updatedWriteETag: nil,
        updatedContentSha256: nil,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    if isStorageJobConflict(response) {
      return .retainedRetryableInDrain
    }

    if isNameCollision409(response) {
      let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
      let remoteItem = try findRemoteItemByName(
        parentId: resolvedParent,
        name: mutation.name,
        existingNameHint: problem?.existingName,
        context: context
      )
      _ = try handOffStructuralConflict(
        conflictKind: .nameCollision,
        mutationKind: .folderCreate,
        itemId: mutation.itemId,
        isFolder: true,
        itemName: mutation.name,
        parentId: resolvedParent,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: nil,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      // Hand off any queued dependent children/mutations inside this conflicted folder so
      // no user files are ever stranded invisibly in `pending-saves/`.
      let extraIds = try handOffStrandedDependents(
        of: mutation.itemId,
        excludingMutationId: mutation.id,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(
        extraConflictIds: extraIds,
        refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier
      )
    }

    throw mapHttpError(response)
  }

  private func replayFileCreate(
    _ mutation: PendingDriveMutation,
    temporaryDirectoryURL: URL,
    progress: Progress?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }

    // Crash recovery: already mapped in local-id-map.json -> finish causal completion cleanly.
    if let alreadyMappedServerId = stateStore.mappedServerId(for: mutation.itemId) {
      let cached = stateStore.cachedItem(for: alreadyMappedServerId)
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: alreadyMappedServerId,
        isFolder: false,
        updatedName: cached?.name ?? mutation.name,
        updatedParentId: cached?.parentId ?? resolvedParent,
        updatedWriteETag: cached?.writeETag,
        updatedContentSha256: cached?.contentSha256 ?? mutation.contentSha256,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    let payloadURL = stateStore.pendingSavePayloadURL(id: mutation.id)
    guard FileManager.default.fileExists(atPath: payloadURL.path) else {
      return .discardedTerminal
    }
    let byteSize = try fileSize(at: payloadURL)

    // Offline fileCreate uses `create_only` (omitting `collision=keep_both`) so reconnect
    // name collisions self-heal on matching SHA-256/bytes or hand off a first-class conflict.
    if byteSize > simpleUploadThresholdBytes {
      let transferId = try ensurePersistedTransferId(for: mutation)
      let tusRequest = FileProviderTusUploadRequest(
        transferId: transferId,
        instanceUrl: context.instanceUrl,
        sourceURL: payloadURL,
        fileName: mutation.name,
        parentId: resolvedParent,
        byteSize: byteSize,
        chunkSizeBytes: tusChunkSizeBytes,
        collision: nil,
        ifMatch: nil,
        idempotencyKey: mutation.idempotencyKey,
        protocolRevision: protocolRevision
      )
      let outcome = try backgroundUploader.uploadViaTus(tusRequest, progress: progress)
      switch outcome {
      case .completed(let itemId, let etag):
        let fetched = try? fetchDriveItem(id: itemId, context: context)
        let effectiveETag = FileProviderItemMetadata.normalizedStrongETag(etag)
          ?? FileProviderItemMetadata.normalizedStrongETag(fetched?.writeETag)
        try stateStore.applyCausalCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          localItemId: mutation.itemId,
          serverItemId: itemId,
          isFolder: false,
          updatedName: fetched?.name ?? mutation.name,
          updatedParentId: fetched?.parentId ?? resolvedParent,
          updatedWriteETag: effectiveETag,
          updatedContentSha256: fetched?.contentSha256 ?? mutation.contentSha256,
          updatedAt: clock()
        )
        return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
      case .scheduled:
        return .retainedTerminal
      case .nameCollision(let currentETag), .versionConflict(let currentETag):
        // Offline fileCreate omits If-Match so servers emit `.nameCollision`; fall back to
        // `resolveFileCreateCollision` if a server or stub ever reports `.versionConflict`,
        // mirroring the simple-upload `409 || 412` path below.
        return try resolveFileCreateCollision(
          mutation: mutation,
          resolvedParent: resolvedParent,
          payloadURL: payloadURL,
          existingNameHint: nil,
          fallbackServerETag: currentETag,
          temporaryDirectoryURL: temporaryDirectoryURL,
          context: context
        )
      case .storageJobConflict:
        return .retainedRetryableInDrain
      case .unauthenticated:
        if !authStore.getSignInMarker().signedIn {
          clearStateIfMobile()
        }
        return .stopUnauthenticated
      case .offline:
        return .stopTransient
      }
    }

    var queryItems = [URLQueryItem(name: "name", value: mutation.name)]
    if let resolvedParent {
      queryItems.append(URLQueryItem(name: "parent_id", value: resolvedParent))
    }
    let response = try uploadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/upload",
      queryItems: queryItems,
      extraHeaders: [
        "Content-Type": "application/octet-stream",
        "Idempotency-Key": mutation.idempotencyKey,
      ],
      fileURL: payloadURL,
      progress: progress
    )

    if (200...299).contains(response.statusCode) {
      let metadata = try decodeUploadMetadata(response: response, writeEnabled: true)
      let dto = try? JSONDecoder().decode(DriveUploadResultDTO.self, from: response.body)
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: metadata.itemIdentifier,
        isFolder: false,
        updatedName: metadata.filename,
        updatedParentId: resolvedParent,
        updatedWriteETag: metadata.writeETag,
        updatedContentSha256: dto?.contentSha256 ?? mutation.contentSha256,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    if isStorageJobConflict(response) {
      return .retainedRetryableInDrain
    }

    if isNameCollision409(response) || isVersionConflict412(response) {
      let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
      let fallbackETag = problem?.etag ?? problem?.currentETag ?? response.headerValue("ETag")
      return try resolveFileCreateCollision(
        mutation: mutation,
        resolvedParent: resolvedParent,
        payloadURL: payloadURL,
        existingNameHint: problem?.existingName,
        fallbackServerETag: fallbackETag,
        temporaryDirectoryURL: temporaryDirectoryURL,
        context: context
      )
    }

    throw mapHttpError(response)
  }

  private func resolveFileCreateCollision(
    mutation: PendingDriveMutation,
    resolvedParent: String?,
    payloadURL: URL,
    existingNameHint: String?,
    fallbackServerETag: String? = nil,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let remoteItem = try findRemoteItemByName(
      parentId: resolvedParent,
      name: mutation.name,
      existingNameHint: existingNameHint,
      context: context
    )
    let localSha = try mutation.contentSha256 ?? FileProviderByteComparator.sha256Hex(ofFileAt: payloadURL)

    // 1. Self-heal identical file create via content_sha256 or streaming byte compare.
    if let remoteItem, !remoteItem.isFolder {
      if let remoteSha = remoteItem.contentSha256, remoteSha == localSha {
        try stateStore.applyCausalCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          localItemId: mutation.itemId,
          serverItemId: remoteItem.id,
          isFolder: false,
          updatedName: remoteItem.name,
          updatedParentId: remoteItem.parentId ?? resolvedParent,
          updatedWriteETag: remoteItem.writeETag,
          updatedContentSha256: remoteSha,
          updatedAt: clock()
        )
        return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
      }

      let compareTempURL = temporaryDirectoryURL.appendingPathComponent(
        "outpost-create-collision-\(generateId()).tmp",
        isDirectory: false
      )
      defer { try? FileManager.default.removeItem(at: compareTempURL) }

      let download = try downloadAuthenticated(
        context: context,
        apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(remoteItem.id))/download",
        destinationURL: compareTempURL
      )
      if download.statusCode == 408 || download.statusCode == 429 || download.statusCode >= 500 {
        throw FileProviderError.serverUnreachable(
          "Temporary error downloading remote Drive item (\(download.statusCode))."
        )
      }
      var downloadedServerURL: URL?
      var downloadedETag: String?
      if (200...299).contains(download.statusCode), let remoteFileURL = download.fileURL {
        downloadedServerURL = remoteFileURL
        downloadedETag = FileProviderItemMetadata.normalizedStrongETag(
          download.headerValue("X-Outpost-Write-ETag")
        )
        if remoteItem.contentSha256 == nil,
           try FileProviderByteComparator.filesHaveIdenticalContents(urlA: payloadURL, urlB: remoteFileURL) {
          let effectiveETag = downloadedETag ?? FileProviderItemMetadata.normalizedStrongETag(remoteItem.writeETag)
          try stateStore.applyCausalCompletion(
            completedMutationId: mutation.id,
            expectedIdempotencyKey: mutation.idempotencyKey,
            localItemId: mutation.itemId,
            serverItemId: remoteItem.id,
            isFolder: false,
            updatedName: remoteItem.name,
            updatedParentId: remoteItem.parentId ?? resolvedParent,
            updatedWriteETag: effectiveETag,
            updatedContentSha256: localSha,
            updatedAt: clock()
          )
          return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
        }
      }

      // Genuine divergence: hand off `name_collision` + any queued follow-ups on this local file!
      _ = try handOffFileConflict(
        conflictKind: .nameCollision,
        mutationKind: .fileCreate,
        itemId: mutation.itemId,
        itemName: mutation.name,
        parentId: resolvedParent,
        mimeType: mutation.mimeType ?? remoteItem.mimeType,
        localURL: payloadURL,
        localExpectedSha256: localSha,
        localModifiedAt: mutation.createdAt,
        baseWriteETag: nil,
        idempotencyKey: mutation.idempotencyKey,
        remoteItem: remoteItem,
        remoteFileURL: downloadedServerURL,
        overrideServerETag: downloadedETag ?? remoteItem.writeETag ?? fallbackServerETag,
        context: context
      )
      let extraIds = try handOffStrandedDependents(
        of: mutation.itemId,
        excludingMutationId: mutation.id,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(
        extraConflictIds: extraIds,
        refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier
      )
    }

    // Remote is a folder or could not be listed: still hand off `name_collision` + dependents.
    _ = try handOffFileConflict(
      conflictKind: .nameCollision,
      mutationKind: .fileCreate,
      itemId: mutation.itemId,
      itemName: mutation.name,
      parentId: resolvedParent,
      mimeType: mutation.mimeType,
      localURL: payloadURL,
      localExpectedSha256: localSha,
      localModifiedAt: mutation.createdAt,
      baseWriteETag: nil,
      idempotencyKey: mutation.idempotencyKey,
      remoteItem: remoteItem,
      remoteFileURL: nil,
      overrideServerETag: remoteItem?.writeETag ?? fallbackServerETag,
      context: context
    )
    let extraIds = try handOffStrandedDependents(
      of: mutation.itemId,
      excludingMutationId: mutation.id,
      context: context
    )
    stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
    return .handedOffConflict(
      extraConflictIds: extraIds,
      refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier
    )
  }

  /// Hands off any queued mutations causally depending on a local `pending:` ID whose
  /// create conflicted so no user work stays stranded invisibly in `pending-saves/`.
  private func handOffStrandedDependents(
    of localItemId: String,
    excludingMutationId: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> [String] {
    let dependents = stateStore.listDependentMutations(of: localItemId)
      .filter { $0.id != excludingMutationId }
    var handedOffIds: [String] = []
    for dep in dependents {
      if dep.kind == .fileCreate || dep.kind == .fileEdit {
        let depPayloadURL = stateStore.pendingSavePayloadURL(id: dep.id)
        if FileManager.default.fileExists(atPath: depPayloadURL.path) {
          _ = try handOffFileConflict(
            conflictKind: .nameCollision,
            mutationKind: dep.kind.conflictMutationKind,
            itemId: dep.itemId,
            itemName: dep.name,
            parentId: dep.parentId,
            mimeType: dep.mimeType,
            localURL: depPayloadURL,
            localExpectedSha256: dep.contentSha256,
            localModifiedAt: dep.createdAt,
            baseWriteETag: dep.baseWriteETag,
            idempotencyKey: dep.idempotencyKey,
            remoteItem: nil,
            remoteFileURL: nil,
            overrideServerETag: nil,
            context: context
          )
        }
      } else {
        _ = try handOffStructuralConflict(
          conflictKind: .nameCollision,
          mutationKind: dep.kind.conflictMutationKind,
          itemId: dep.itemId,
          isFolder: dep.isFolder,
          itemName: dep.name,
          parentId: dep.parentId,
          destinationId: dep.destinationId,
          previousName: dep.previousName,
          baseWriteETag: dep.baseWriteETag,
          idempotencyKey: dep.idempotencyKey,
          localModifiedAt: dep.createdAt,
          remoteItem: nil,
          context: context
        )
      }
      stateStore.removePendingMutation(id: dep.id, expectedIdempotencyKey: dep.idempotencyKey)
      handedOffIds.append(dep.id)
    }
    return handedOffIds
  }

  private func replayFileEdit(
    _ mutation: PendingDriveMutation,
    temporaryDirectoryURL: URL,
    progress: Progress?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let payloadURL = stateStore.pendingSavePayloadURL(id: mutation.id)
    guard FileManager.default.fileExists(atPath: payloadURL.path) else {
      return .discardedTerminal
    }
    let serverId = stateStore.resolveServerId(for: mutation.itemId)
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }
    guard let baseETag = mutation.baseWriteETag ?? stateStore.writeETag(for: serverId) else {
      // Missing base write_etag: NEVER discard user bytes! Inspect server state, self-heal
      // if identical, or hand off conflict (or edit_vs_remote_delete) with staged local bytes.
      let resolved = try resolve412Conflict(
        itemId: serverId,
        parentId: resolvedParent,
        fileName: mutation.name,
        ifMatch: nil,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        localURL: payloadURL,
        temporaryDirectoryURL: temporaryDirectoryURL,
        context: context
      )
      if case .handedOffConflict = resolved.conflictResolution {
        stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
        return .handedOffConflict(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
      }
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: serverId,
        isFolder: false,
        updatedName: resolved.item.filename,
        updatedParentId: resolvedParent,
        updatedWriteETag: resolved.item.writeETag,
        updatedContentSha256: mutation.contentSha256,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: nil)
    }

    let byteSize = try fileSize(at: payloadURL)
    let transferId: String? = (byteSize > simpleUploadThresholdBytes)
      ? try ensurePersistedTransferId(for: mutation)
      : nil
    let activeMutation = stateStore.pendingMutation(id: mutation.id) ?? mutation

    let outcome = try replaceFileWithConflictHandling(
      itemId: serverId,
      parentId: resolvedParent,
      fileName: activeMutation.name,
      ifMatch: baseETag,
      sourceURL: payloadURL,
      idempotencyKey: activeMutation.idempotencyKey,
      transferId: transferId,
      localModifiedAt: activeMutation.createdAt,
      temporaryDirectoryURL: temporaryDirectoryURL,
      progress: progress,
      pendingMutation: activeMutation,
      isReplay: true,
      context: context
    )
    let effectiveMutation = stateStore.pendingMutation(id: activeMutation.id) ?? activeMutation
    let effectiveParent = effectiveMutation.parentId.map { stateStore.resolveServerId(for: $0) }

    // Large (>5 MiB) `tus` upload still running asynchronously -> keep queued so downstream
    // steps wait for the updated ETag and any later 412/failure still reaches conflict hand-off!
    if outcome.tusScheduledTransferId != nil {
      return .retainedTerminal
    }

    if case .handedOffConflict = outcome.conflictResolution {
      stateStore.removePendingMutation(id: effectiveMutation.id, expectedIdempotencyKey: effectiveMutation.idempotencyKey)
      return .handedOffConflict(refreshParent: effectiveParent ?? FileProviderConstants.rootIdentifier)
    }

    try stateStore.applyCausalCompletion(
      completedMutationId: effectiveMutation.id,
      expectedIdempotencyKey: effectiveMutation.idempotencyKey,
      localItemId: effectiveMutation.itemId,
      serverItemId: serverId,
      isFolder: false,
      updatedName: outcome.item.filename,
      updatedParentId: effectiveParent,
      updatedWriteETag: outcome.item.writeETag,
      updatedContentSha256: effectiveMutation.contentSha256,
      updatedAt: clock()
    )
    return .succeeded(refreshParent: nil)
  }

  private func ensurePersistedTransferId(for mutation: PendingDriveMutation) throws -> String {
    if let existing = mutation.pendingTransferId, !existing.isEmpty {
      return existing
    }
    let nextId = generateId()
    _ = try stateStore.updatePendingMutation(id: mutation.id) { $0.withPendingTransferId(nextId) }
    return nextId
  }

  private func replayItemRename(
    _ mutation: PendingDriveMutation,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let serverId = stateStore.resolveServerId(for: mutation.itemId)
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }

    if let jobId = mutation.pendingJobId {
      return try resumeS3Job(
        mutation: mutation,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedParent,
        resolvedDest: nil,
        didChangeName: true,
        didChangeParent: false,
        conflictKindOnSourceChange: .versionConflict,
        context: context
      )
    }

    let body = try JSONSerialization.data(withJSONObject: ["name": mutation.name], options: [.sortedKeys])
    var headers: [String: String] = [
      "Content-Type": "application/json",
      "Idempotency-Key": mutation.idempotencyKey,
    ]
    if !mutation.isFolder, let etag = mutation.baseWriteETag {
      headers["If-Match"] = etag
    }

    let response = try sendAuthenticated(
      context: context,
      method: "PATCH",
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(serverId))",
      extraHeaders: headers,
      body: body
    )

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      let tracked = try stateStore.updatePendingMutation(id: mutation.id) { $0.withPendingJobId(jobId) }
        ?? mutation.withPendingJobId(jobId)
      return try resumeS3Job(
        mutation: tracked,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedParent,
        resolvedDest: nil,
        didChangeName: true,
        didChangeParent: false,
        conflictKindOnSourceChange: .versionConflict,
        context: context
      )
    }

    if (200...299).contains(response.statusCode) {
      let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: serverId,
        isFolder: item.isFolder,
        updatedName: item.name,
        updatedParentId: item.parentId ?? resolvedParent,
        updatedWriteETag: item.writeETag,
        updatedContentSha256: item.contentSha256,
        didChangeParent: false,
        didChangeName: true,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    if isStorageJobConflict(response) {
      return .retainedRetryableInDrain
    }

    if isVersionConflict412(response) {
      let remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
      if let recovered = try tryRecoverPathEtagShiftForStructuralMutation(
        mutation: mutation,
        remoteItem: remoteItem,
        temporaryDirectoryURL: temporaryDirectoryURL,
        context: context
      ) {
        return try replayItemRename(recovered, temporaryDirectoryURL: temporaryDirectoryURL, context: context)
      }
      let conflictKind: FileProviderConflictKind = (remoteItem == nil) ? .editVsRemoteDelete : .versionConflict
      _ = try handOffStructuralConflict(
        conflictKind: conflictKind,
        mutationKind: .itemRename,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: remoteItem?.parentId ?? resolvedParent,
        destinationId: nil,
        previousName: mutation.previousName,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    if isNameCollision409(response) || response.statusCode == 404 || response.statusCode == 410 {
      let conflictKind: FileProviderConflictKind = (response.statusCode == 409) ? .nameCollision : .editVsRemoteDelete
      let remoteItem: FileProviderDriveItem?
      if response.statusCode == 404 || response.statusCode == 410 {
        remoteItem = nil
      } else {
        let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
        let isAlreadyExists = problem?.code == nil || problem?.code == "already_exists" || problem?.code == "name_conflict"
        if isAlreadyExists,
           let colliding = try findRemoteItemByName(
             parentId: resolvedParent,
             name: mutation.name,
             existingNameHint: problem?.existingName,
             context: context
           ),
           colliding.id != serverId
        {
          remoteItem = colliding
        } else {
          remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
        }
      }
      _ = try handOffStructuralConflict(
        conflictKind: conflictKind,
        mutationKind: .itemRename,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: resolvedParent ?? (remoteItem?.id == serverId ? remoteItem?.parentId : nil),
        destinationId: nil,
        previousName: mutation.previousName,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    throw mapHttpError(response, itemId: serverId)
  }

  private func replayItemMove(
    _ mutation: PendingDriveMutation,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let serverId = stateStore.resolveServerId(for: mutation.itemId)
    let resolvedDest = mutation.destinationId.map { stateStore.resolveServerId(for: $0) }

    if let jobId = mutation.pendingJobId {
      return try resumeS3Job(
        mutation: mutation,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedDest,
        resolvedDest: resolvedDest,
        didChangeName: false,
        didChangeParent: true,
        conflictKindOnSourceChange: .moveConflict,
        context: context
      )
    }

    var payload: [String: Any] = [
      "item_ids": [serverId],
      "operation": "move",
    ]
    if let resolvedDest {
      payload["destination_id"] = resolvedDest
    }
    if !mutation.isFolder, let etag = mutation.baseWriteETag {
      payload["expected_write_etag"] = [serverId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])

    let response = try sendAuthenticated(
      context: context,
      method: "POST",
      apiPath: "/api/v1/drive/items/transfer",
      extraHeaders: [
        "Content-Type": "application/json",
        "Idempotency-Key": mutation.idempotencyKey,
      ],
      body: body
    )

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      let tracked = try stateStore.updatePendingMutation(id: mutation.id) { $0.withPendingJobId(jobId) }
        ?? mutation.withPendingJobId(jobId)
      return try resumeS3Job(
        mutation: tracked,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedDest,
        resolvedDest: resolvedDest,
        didChangeName: false,
        didChangeParent: true,
        conflictKindOnSourceChange: .moveConflict,
        context: context
      )
    }

    if (200...299).contains(response.statusCode) {
      let result = try JSONDecoder().decode(DriveTransferResultDTO.self, from: response.body)
      let moved = result.items.first(where: { $0.id == serverId }) ?? result.items.first
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: serverId,
        isFolder: moved?.isFolder ?? mutation.isFolder,
        updatedName: moved?.name ?? mutation.name,
        updatedParentId: moved?.parentId ?? resolvedDest,
        updatedWriteETag: moved?.writeETag,
        updatedContentSha256: moved?.contentSha256,
        didChangeParent: true,
        didChangeName: false,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedDest ?? FileProviderConstants.rootIdentifier)
    }

    if isStorageJobConflict(response) {
      return .retainedRetryableInDrain
    }

    if isVersionConflict412(response) {
      let remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
      if let recovered = try tryRecoverPathEtagShiftForStructuralMutation(
        mutation: mutation,
        remoteItem: remoteItem,
        temporaryDirectoryURL: temporaryDirectoryURL,
        context: context
      ) {
        return try replayItemMove(recovered, temporaryDirectoryURL: temporaryDirectoryURL, context: context)
      }
      let conflictKind: FileProviderConflictKind = (remoteItem == nil) ? .editVsRemoteDelete : .moveConflict
      _ = try handOffStructuralConflict(
        conflictKind: conflictKind,
        mutationKind: .itemMove,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: remoteItem?.parentId ?? mutation.parentId,
        destinationId: resolvedDest,
        previousName: nil,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedDest ?? FileProviderConstants.rootIdentifier)
    }

    if isNameCollision409(response) || response.statusCode == 404 || response.statusCode == 410 {
      let conflictKind: FileProviderConflictKind = (response.statusCode == 409) ? .nameCollision : .editVsRemoteDelete
      let remoteItem: FileProviderDriveItem?
      if response.statusCode == 404 || response.statusCode == 410 {
        remoteItem = nil
      } else {
        let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
        let isAlreadyExists = problem?.code == nil || problem?.code == "already_exists" || problem?.code == "name_conflict"
        if isAlreadyExists,
           let colliding = try findRemoteItemByName(
             parentId: resolvedDest,
             name: mutation.name,
             existingNameHint: problem?.existingName,
             context: context
           ),
           colliding.id != serverId
        {
          remoteItem = colliding
        } else {
          remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
        }
      }
      _ = try handOffStructuralConflict(
        conflictKind: conflictKind,
        mutationKind: .itemMove,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: mutation.parentId ?? (remoteItem?.id == serverId ? remoteItem?.parentId : nil),
        destinationId: resolvedDest,
        previousName: nil,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedDest ?? FileProviderConstants.rootIdentifier)
    }

    throw mapHttpError(response, itemId: serverId)
  }

  private func replayItemTrash(
    _ mutation: PendingDriveMutation,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let serverId = stateStore.resolveServerId(for: mutation.itemId)
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }

    if let jobId = mutation.pendingJobId {
      return try resumeS3Job(
        mutation: mutation,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedParent,
        resolvedDest: nil,
        didChangeName: false,
        didChangeParent: false,
        conflictKindOnSourceChange: .trashConflict,
        context: context
      )
    }

    // 1. Shared fail-closed `POST /api/v1/drive/trash/impact` preflight before trashing.
    switch preflightMobileTrashImpact(itemId: serverId, context: context) {
    case .confirmedAlreadyDeleted:
      stateStore.applyCausalTrashCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        serverItemId: serverId
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    case .stopUnauthenticated:
      return .stopUnauthenticated
    case .stopTransient:
      return .stopTransient
    case .retainItem:
      return .retainedTerminal
    case .proceed(let activeShareCount, _):
      if activeShareCount > mutation.confirmedActiveShareCount {
        // Hold in stateStore AND surface to the main app via the shared conflict hand-off
        // store (deterministic conflictId) so the User can confirm ("Delete anyway") or
        // cancel ("Keep item") in Outpost Sync Issues.
        let remoteItem = try? fetchDriveItemAllowingNotFound(id: serverId, context: context)
        _ = try? handOffStructuralConflict(
          conflictKind: .trashConflict,
          mutationKind: .itemTrash,
          itemId: serverId,
          isFolder: mutation.isFolder,
          itemName: mutation.name,
          parentId: remoteItem?.parentId ?? resolvedParent,
          destinationId: nil,
          previousName: nil,
          baseWriteETag: mutation.baseWriteETag,
          idempotencyKey: mutation.idempotencyKey,
          localModifiedAt: mutation.createdAt,
          remoteItem: remoteItem,
          context: context
        )
        _ = try stateStore.updatePendingMutation(id: mutation.id) {
          $0.withActiveShareLinkHold(observedActiveShareCount: activeShareCount)
        }
        return .heldShareLink(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
      }
    }

    // 2. Move to Trash (`POST /api/v1/drive/trash`) with per-item `expected_write_etag` (files only) and `Idempotency-Key`.
    return try executeReplayItemTrashPost(
      mutation,
      serverId: serverId,
      resolvedParent: resolvedParent,
      temporaryDirectoryURL: temporaryDirectoryURL,
      context: context
    )
  }

  private func executeReplayItemTrashPost(
    _ mutation: PendingDriveMutation,
    serverId: String,
    resolvedParent: String?,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    var trashPayload: [String: Any] = ["item_ids": [serverId]]
    if !mutation.isFolder, let etag = mutation.baseWriteETag {
      trashPayload["expected_write_etag"] = [serverId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: trashPayload, options: [.sortedKeys])
    let response = try sendAuthenticated(
      context: context,
      method: "POST",
      apiPath: "/api/v1/drive/trash",
      extraHeaders: [
        "Content-Type": "application/json",
        "Idempotency-Key": mutation.idempotencyKey,
      ],
      body: body
    )

    if response.statusCode == 204 || response.statusCode == 200 || response.statusCode == 404 || response.statusCode == 410 {
      stateStore.applyCausalTrashCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        serverItemId: serverId
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      let tracked = try stateStore.updatePendingMutation(id: mutation.id) { $0.withPendingJobId(jobId) }
        ?? mutation.withPendingJobId(jobId)
      return try resumeS3Job(
        mutation: tracked,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedParent,
        resolvedDest: nil,
        didChangeName: false,
        didChangeParent: false,
        conflictKindOnSourceChange: .trashConflict,
        context: context
      )
    }

    if isStorageJobConflict(response) {
      return .retainedRetryableInDrain
    }

    if isVersionConflict412(response) {
      let remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
      if remoteItem == nil {
        stateStore.applyCausalTrashCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          serverItemId: serverId
        )
        return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
      }
      if let recovered = try tryRecoverPathEtagShiftForStructuralMutation(
        mutation: mutation,
        remoteItem: remoteItem,
        temporaryDirectoryURL: temporaryDirectoryURL,
        context: context
      ) {
        let nextParent = recovered.parentId.map { stateStore.resolveServerId(for: $0) }
        return try executeReplayItemTrashPost(
          recovered,
          serverId: serverId,
          resolvedParent: nextParent,
          temporaryDirectoryURL: temporaryDirectoryURL,
          context: context
        )
      }
      _ = try handOffStructuralConflict(
        conflictKind: .trashConflict,
        mutationKind: .itemTrash,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: remoteItem?.parentId ?? resolvedParent,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    throw mapHttpError(response, itemId: serverId)
  }

  /// Local Disk ETags incorporate relative path; moving or renaming a parent folder shifts
  /// child ETags even when bytes are unchanged. Recovers at most once (guarded by persisted
  /// `pathEtagRecovered`) when `baseContentSha256` still matches the server's live content.
  private func tryRecoverPathEtagShiftForStructuralMutation(
    mutation: PendingDriveMutation,
    remoteItem: FileProviderDriveItem?,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> PendingDriveMutation? {
    guard !mutation.pathEtagRecovered,
          !mutation.isFolder,
          let baseSha = mutation.baseContentSha256,
          !baseSha.isEmpty,
          let remoteItem,
          !remoteItem.isFolder else {
      return nil
    }

    var effectiveETag = FileProviderItemMetadata.normalizedStrongETag(remoteItem.writeETag)
    var remoteSha = remoteItem.contentSha256
    if remoteSha == nil {
      let compareTempURL = temporaryDirectoryURL.appendingPathComponent(
        "outpost-etag-shift-\(generateId()).tmp",
        isDirectory: false
      )
      defer { try? FileManager.default.removeItem(at: compareTempURL) }
      let download = try downloadAuthenticated(
        context: context,
        apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(remoteItem.id))/download",
        destinationURL: compareTempURL
      )
      if download.statusCode == 408 || download.statusCode == 429 || download.statusCode >= 500 {
        throw FileProviderError.serverUnreachable(
          "Temporary error inspecting remote Drive item (\(download.statusCode))."
        )
      }
      if (200...299).contains(download.statusCode), let remoteFileURL = download.fileURL {
        remoteSha = try FileProviderByteComparator.sha256Hex(ofFileAt: remoteFileURL)
        if let headerETag = FileProviderItemMetadata.normalizedStrongETag(
          download.headerValue("X-Outpost-Write-ETag")
        ) {
          effectiveETag = headerETag
        }
      }
    }

    guard let remoteSha, remoteSha == baseSha, let refreshedETag = effectiveETag else {
      return nil
    }

    let newKey = generateId()
    let updated = try stateStore.updatePendingMutation(id: mutation.id) { current in
      let nextName = (current.kind == .itemRename) ? current.name : remoteItem.name
      return current.withPathEtagRecovered(
        baseWriteETag: refreshedETag,
        name: nextName,
        parentId: remoteItem.parentId,
        clearTransferId: false,
        newIdempotencyKey: newKey
      )
    }
    stateStore.saveWriteETag(
      refreshedETag,
      for: remoteItem.id,
      name: remoteItem.name,
      parentId: remoteItem.parentId,
      clearParentIfNil: true,
      contentSha256: remoteSha,
      updatedAt: clock()
    )
    return updated
  }

  /// Unified S3 `202 Accepted` async job poller, 3-retry missing-job (`404`/`410`) reconciler,
  /// and live-state failure classifier for queued `itemRename`, `itemMove`, and `itemTrash`.
  private func resumeS3Job(
    mutation: PendingDriveMutation,
    serverId: String,
    jobId: String,
    refreshParent: String?,
    resolvedDest: String?,
    didChangeName: Bool,
    didChangeParent: Bool,
    conflictKindOnSourceChange: FileProviderConflictKind,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    do {
      let pollOutcome = try pollJobDetailed(jobId: jobId, context: context)
      switch pollOutcome {
      case .succeeded:
        if mutation.kind == .itemTrash {
          stateStore.applyCausalTrashCompletion(
            completedMutationId: mutation.id,
            expectedIdempotencyKey: mutation.idempotencyKey,
            serverItemId: serverId
          )
          return .succeeded(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
        }
        let refreshed = try fetchDriveItem(id: serverId, context: context)
        try stateStore.applyCausalCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          localItemId: mutation.itemId,
          serverItemId: serverId,
          isFolder: refreshed.isFolder,
          updatedName: refreshed.name,
          updatedParentId: refreshed.parentId,
          updatedWriteETag: refreshed.writeETag,
          updatedContentSha256: refreshed.contentSha256,
          didChangeParent: didChangeParent,
          didChangeName: didChangeName,
          updatedAt: clock()
        )
        return .succeeded(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)

      case .stillRunning:
        if mutation.jobMissingRetries > 0 {
          _ = try? stateStore.updatePendingMutation(id: mutation.id) { $0.withJobMissingRetries(0) }
        }
        return .retainedRetryableInDrain

      case .missing:
        // Preserve `job_id` across up to 3 lookup retries before reconciling against live state.
        let nextRetries = mutation.jobMissingRetries + 1
        if nextRetries < Self.maxMissingJobLookupRetries {
          _ = try stateStore.updatePendingMutation(id: mutation.id) { $0.withJobMissingRetries(nextRetries) }
          return .retainedRetryableInDrain
        }
        return try reconcileMissingS3JobAgainstLiveState(
          mutation: mutation,
          serverId: serverId,
          refreshParent: refreshParent,
          resolvedDest: resolvedDest,
          didChangeName: didChangeName,
          didChangeParent: didChangeParent,
          context: context
        )
      }
    } catch FileProviderError.jobFailed {
      // 1. Always clear dead `job_id` and rotate `Idempotency-Key` so retries never pin a dead job.
      let rotatedKey = generateId()
      let cleared = try stateStore.updatePendingMutation(id: mutation.id) {
        $0.withClearedJobAndRotatedKey(rotatedKey)
      } ?? mutation.withClearedJobAndRotatedKey(rotatedKey)

      // 2. Inspect live server state (replacing English substring matching) to classify genuine
      //    divergence conflicts vs. non-conflict failures.
      let liveItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
      guard let live = liveItem else {
        if cleared.kind == .itemTrash {
          stateStore.applyCausalTrashCompletion(
            completedMutationId: cleared.id,
            expectedIdempotencyKey: cleared.idempotencyKey,
            serverItemId: serverId
          )
          return .succeeded(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
        }
        _ = try handOffStructuralConflict(
          conflictKind: .editVsRemoteDelete,
          mutationKind: cleared.kind.conflictMutationKind,
          itemId: serverId,
          isFolder: cleared.isFolder,
          itemName: cleared.name,
          parentId: refreshParent,
          destinationId: resolvedDest,
          previousName: cleared.previousName,
          baseWriteETag: cleared.baseWriteETag,
          idempotencyKey: cleared.idempotencyKey,
          localModifiedAt: cleared.createdAt,
          remoteItem: nil,
          context: context
        )
        stateStore.removePendingMutation(id: cleared.id, expectedIdempotencyKey: cleared.idempotencyKey)
        return .handedOffConflict(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
      }

      // Check if the mutation itself already reached its target state on the server before
      // treating a post-apply write_etag change as a divergence conflict.
      let contentUnchangedForApplyCheck: Bool = {
        if cleared.isFolder { return true }
        if let baseSha = cleared.baseContentSha256, let liveSha = live.contentSha256 {
          return baseSha == liveSha
        }
        return true
      }()
      let normalizedTargetDest: String? = (resolvedDest == FileProviderConstants.rootIdentifier || resolvedDest?.isEmpty == true)
        ? nil
        : resolvedDest
      let alreadyApplied: Bool = {
        guard live.isFolder == cleared.isFolder, contentUnchangedForApplyCheck else { return false }
        switch cleared.kind {
        case .itemRename:
          return live.name == cleared.name
        case .itemMove:
          return live.parentId == normalizedTargetDest
        default:
          return false
        }
      }()
      if alreadyApplied {
        try stateStore.applyCausalCompletion(
          completedMutationId: cleared.id,
          expectedIdempotencyKey: cleared.idempotencyKey,
          localItemId: cleared.itemId,
          serverItemId: serverId,
          isFolder: live.isFolder,
          updatedName: live.name,
          updatedParentId: live.parentId,
          updatedWriteETag: live.writeETag,
          updatedContentSha256: live.contentSha256,
          didChangeParent: didChangeParent,
          didChangeName: didChangeName,
          updatedAt: clock()
        )
        return .succeeded(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
      }

      if !cleared.isFolder,
         let expectedETag = cleared.baseWriteETag,
         FileProviderItemMetadata.normalizedStrongETag(live.writeETag) != expectedETag {
        _ = try handOffStructuralConflict(
          conflictKind: conflictKindOnSourceChange,
          mutationKind: cleared.kind.conflictMutationKind,
          itemId: serverId,
          isFolder: cleared.isFolder,
          itemName: cleared.name,
          parentId: live.parentId ?? refreshParent,
          destinationId: resolvedDest,
          previousName: cleared.previousName,
          baseWriteETag: cleared.baseWriteETag,
          idempotencyKey: cleared.idempotencyKey,
          localModifiedAt: cleared.createdAt,
          remoteItem: live,
          context: context
        )
        stateStore.removePendingMutation(id: cleared.id, expectedIdempotencyKey: cleared.idempotencyKey)
        return .handedOffConflict(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
      }

      if cleared.kind == .itemRename || cleared.kind == .itemMove {
        let targetParent = (cleared.kind == .itemMove) ? resolvedDest : live.parentId
        let targetName = (cleared.kind == .itemMove) ? live.name : cleared.name
        if let colliding = try findRemoteItemByName(
          parentId: targetParent,
          name: targetName,
          existingNameHint: nil,
          context: context
        ), colliding.id != serverId {
          _ = try handOffStructuralConflict(
            conflictKind: .nameCollision,
            mutationKind: cleared.kind.conflictMutationKind,
            itemId: serverId,
            isFolder: cleared.isFolder,
            itemName: cleared.name,
            parentId: live.parentId ?? refreshParent,
            destinationId: resolvedDest,
            previousName: cleared.previousName,
            baseWriteETag: cleared.baseWriteETag,
            idempotencyKey: cleared.idempotencyKey,
            localModifiedAt: cleared.createdAt,
            remoteItem: colliding,
            context: context
          )
          stateStore.removePendingMutation(id: cleared.id, expectedIdempotencyKey: cleared.idempotencyKey)
          return .handedOffConflict(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
        }
      }

      // 3. Non-conflict failure: dead `job_id` is already cleared and `Idempotency-Key` rotated;
      //    retain as retryable for the next pass without blocking unrelated subtrees.
      return .retainedTerminal
    }
  }

  private func reconcileMissingS3JobAgainstLiveState(
    mutation: PendingDriveMutation,
    serverId: String,
    refreshParent: String?,
    resolvedDest: String?,
    didChangeName: Bool,
    didChangeParent: Bool,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let remote = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
    switch mutation.kind {
    case .itemTrash:
      // For folder or file Trash, the target item/folder itself must be gone (`404`/`410`).
      if remote == nil {
        stateStore.applyCausalTrashCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          serverItemId: serverId
        )
        return .succeeded(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
      }
    case .itemRename:
      // Target item/folder itself must reflect the renamed name.
      if let remote, remote.isFolder == mutation.isFolder, remote.name == mutation.name {
        try stateStore.applyCausalCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          localItemId: mutation.itemId,
          serverItemId: serverId,
          isFolder: remote.isFolder,
          updatedName: remote.name,
          updatedParentId: remote.parentId,
          updatedWriteETag: remote.writeETag,
          updatedContentSha256: remote.contentSha256,
          didChangeParent: didChangeParent,
          didChangeName: didChangeName,
          updatedAt: clock()
        )
        return .succeeded(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
      }
    case .itemMove:
      // Target item/folder itself must now reside in `resolvedDest` (not mere partial child move).
      let normalizedTargetDest: String? = (resolvedDest == FileProviderConstants.rootIdentifier || resolvedDest?.isEmpty == true)
        ? nil
        : resolvedDest
      if let remote, remote.isFolder == mutation.isFolder, remote.parentId == normalizedTargetDest {
        try stateStore.applyCausalCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          localItemId: mutation.itemId,
          serverItemId: serverId,
          isFolder: remote.isFolder,
          updatedName: remote.name,
          updatedParentId: remote.parentId,
          updatedWriteETag: remote.writeETag,
          updatedContentSha256: remote.contentSha256,
          didChangeParent: didChangeParent,
          didChangeName: didChangeName,
          updatedAt: clock()
        )
        return .succeeded(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
      }
    case .folderCreate, .fileCreate, .fileEdit:
      break
    }

    // Not confirmed applied -> refresh cached metadata from live server, clear `job_id`,
    // rotate `Idempotency-Key`, and retain retryable for the next drain trigger.
    if let remote {
      stateStore.saveWriteETags(from: [remote], updatedAt: clock())
    }
    let rotatedKey = generateId()
    _ = try stateStore.updatePendingMutation(id: mutation.id) {
      $0.withClearedJobAndRotatedKey(rotatedKey)
    }
    return .retainedTerminal
  }

  // MARK: - S3 202 Accepted Bounded Job Polling

  public func pollJob(
    jobId: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderJobPollOutcome {
    switch try pollJobDetailed(jobId: jobId, context: context) {
    case .succeeded:
      return .succeeded
    case .stillRunning(let id):
      return .stillRunning(jobId: id)
    case .missing(let id):
      throw FileProviderError.jobFailed("Background storage job \(id) was not found.")
    }
  }

  private func pollJobDetailed(
    jobId: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> DetailedJobPollOutcome {
    let start = clock()
    var stepIndex = 0
    let apiPath = "/api/v1/jobs/\(percentEncodePathSegment(jobId))"

    while true {
      let response = try sendAuthenticated(
        context: context,
        method: "GET",
        apiPath: apiPath
      )

      if (200...299).contains(response.statusCode),
         let job = try? JSONDecoder().decode(WorkspaceJobDTO.self, from: response.body) {
        switch job.status.lowercased() {
        case "succeeded":
          return .succeeded
        case "failed", "cancelled":
          throw FileProviderError.jobFailed(job.lastError ?? "Storage operation \(job.status).")
        default:
          break
        }
      } else if response.statusCode == 404 || response.statusCode == 410 {
        return .missing(jobId: jobId)
      } else {
        throw mapHttpError(response)
      }

      let elapsed = clock().timeIntervalSince(start)
      if elapsed >= jobPollMaxDurationSeconds {
        return .stillRunning(jobId: jobId)
      }

      let nextDelay: TimeInterval
      if stepIndex < jobPollScheduleSeconds.count {
        nextDelay = jobPollScheduleSeconds[stepIndex]
      } else {
        nextDelay = jobPollScheduleSeconds.last ?? 1.0
      }
      stepIndex += 1

      let remaining = jobPollMaxDurationSeconds - elapsed
      let clampedDelay = min(nextDelay, max(remaining, 0))
      if clampedDelay > 0 {
        sleep(clampedDelay)
      }
      if clock().timeIntervalSince(start) >= jobPollMaxDurationSeconds {
        return .stillRunning(jobId: jobId)
      }
    }
  }

  // MARK: - Private Upload / Structural / Conflict Helpers

  private func uploadNewFile(
    parentId: String?,
    fileName: String,
    sourceURL: URL,
    collision: String?,
    idempotencyKey: String,
    transferId: String?,
    mayAlreadyExist: Bool = false,
    temporaryDirectoryURL: URL? = nil,
    progress: Progress? = nil,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (
    item: FileProviderItemMetadata,
    tusScheduledTransferId: String?,
    conflictResolution: FileProviderConflictResolution?
  ) {
    let byteSize = try fileSize(at: sourceURL)
    if byteSize > simpleUploadThresholdBytes {
      let tusRequest = FileProviderTusUploadRequest(
        transferId: transferId ?? generateId(),
        instanceUrl: context.instanceUrl,
        sourceURL: sourceURL,
        fileName: fileName,
        parentId: parentId,
        byteSize: byteSize,
        chunkSizeBytes: tusChunkSizeBytes,
        collision: collision,
        ifMatch: nil,
        idempotencyKey: idempotencyKey,
        protocolRevision: protocolRevision
      )
      let outcome = try backgroundUploader.uploadViaTus(tusRequest, progress: progress)
      switch outcome {
      case .nameCollision:
        if profile == .drive {
          let resolved = try resolveDriveCreateCollision(
            parentId: parentId,
            fileName: fileName,
            sourceURL: sourceURL,
            existingNameHint: nil,
            mayAlreadyExist: mayAlreadyExist,
            idempotencyKey: idempotencyKey,
            temporaryDirectoryURL: temporaryDirectoryURL ?? FileManager.default.temporaryDirectory,
            context: context
          )
          return (resolved.item, nil, resolved.conflictResolution)
        }
        throw buildFilenameCollisionError(
          parentId: parentId,
          name: fileName,
          existingNameHint: nil,
          context: context
        )
      case .completed, .scheduled, .versionConflict, .storageJobConflict, .unauthenticated, .offline:
        let handled = try handleTusOutcome(
          outcome: outcome,
          fallbackItemId: nil,
          parentId: parentId,
          fileName: fileName,
          byteSize: byteSize,
          context: context
        )
        if handled.tusScheduledTransferId == nil {
          clearActiveNonHoldConflicts(forItemId: handled.item.itemIdentifier, context: context)
        }
        return (handled.item, handled.tusScheduledTransferId, nil)
      }
    }

    var queryItems = [URLQueryItem(name: "name", value: fileName)]
    if let collision {
      queryItems.append(URLQueryItem(name: "collision", value: collision))
    }
    if let parentId {
      queryItems.append(URLQueryItem(name: "parent_id", value: parentId))
    }

    let response = try uploadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/upload",
      queryItems: queryItems,
      extraHeaders: [
        "Content-Type": "application/octet-stream",
        "Idempotency-Key": idempotencyKey,
      ],
      fileURL: sourceURL,
      progress: progress
    )

    guard (200...299).contains(response.statusCode) else {
      if response.statusCode == 409,
         let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body),
         problem.code == "already_exists" {
        if profile == .drive {
          let resolved = try resolveDriveCreateCollision(
            parentId: parentId,
            fileName: fileName,
            sourceURL: sourceURL,
            existingNameHint: problem.existingName,
            mayAlreadyExist: mayAlreadyExist,
            idempotencyKey: idempotencyKey,
            temporaryDirectoryURL: temporaryDirectoryURL ?? FileManager.default.temporaryDirectory,
            context: context
          )
          return (resolved.item, nil, resolved.conflictResolution)
        }
        throw buildFilenameCollisionError(
          parentId: parentId,
          name: fileName,
          existingNameHint: problem.existingName,
          context: context
        )
      }
      throw mapHttpError(response)
    }

    let metadata = try decodeUploadMetadata(response: response, writeEnabled: true)
    clearActiveNonHoldConflicts(forItemId: metadata.itemIdentifier, context: context)
    return (metadata, nil, nil)
  }

  /// Handles `.drive` create collisions (`409 already_exists` / `tus` `.nameCollision`):
  /// 1. Looks up the colliding remote item (case-insensitively in the target folder).
  /// 2. Always auto-heals identical files (via `content_sha256` fast-path or streaming
  ///    64 KiB byte comparison when sizes match), even when `mayAlreadyExist == false`
  ///    (covering offline reconnects and lost HTTP responses).
  /// 3. On genuine divergence:
  ///    - When `mayAlreadyExist == true`, stages a `.nameCollision` conflict (local +
  ///      read-only server copy + timestamps + attribution) and throws `.cannotSynchronize`.
  ///    - When `mayAlreadyExist == false`, throws `.filenameCollision` carrying the full
  ///      colliding `FileProviderItemMetadata` so Finder shows its native collision prompt.
  private func resolveDriveCreateCollision(
    parentId: String?,
    fileName: String,
    sourceURL: URL,
    existingNameHint: String?,
    mayAlreadyExist: Bool,
    idempotencyKey: String,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let remoteItem = try findRemoteItemByName(
      parentId: parentId,
      name: fileName,
      existingNameHint: existingNameHint,
      context: context
    )
    let localByteSize = try fileSize(at: sourceURL)
    let localSha = try FileProviderByteComparator.sha256Hex(ofFileAt: sourceURL)
    let localModifiedAt = FileProviderDateParser.formatISO8601(clock())

    if let remoteItem, !remoteItem.isFolder {
      if let remoteSha = remoteItem.contentSha256, remoteSha == localSha {
        stateStore.saveWriteETags(from: [remoteItem], updatedAt: clock())
        clearActiveNonHoldConflicts(forItemId: remoteItem.id, context: context)
        let metadata = FileProviderItemMetadata.fromDriveItem(remoteItem, writeEnabled: true)
        return FileProviderMutationOutcome(
          item: metadata,
          conflictResolution: .matchedRemoteNoDuplicate(item: metadata)
        )
      }

      // When `mayAlreadyExist == false` and either `content_sha256` already proved divergence
      // OR the byte sizes differ, skip downloading remote bytes and return `.filenameCollision`
      // immediately with the full colliding item metadata.
      let needsDownloadForByteCompare = (remoteItem.contentSha256 == nil) && (remoteItem.sizeBytes == localByteSize)
      if !mayAlreadyExist && !needsDownloadForByteCompare {
        stateStore.saveWriteETags(from: [remoteItem], updatedAt: clock())
        let meta = FileProviderItemMetadata.fromDriveItem(remoteItem, writeEnabled: isWriteEnabled())
        throw FileProviderError.filenameCollision(existingName: remoteItem.name, existingItem: meta)
      }

      let compareTempURL = temporaryDirectoryURL.appendingPathComponent(
        "outpost-drive-create-collision-\(generateId()).tmp",
        isDirectory: false
      )
      defer { try? FileManager.default.removeItem(at: compareTempURL) }

      let download = try downloadAuthenticated(
        context: context,
        apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(remoteItem.id))/download",
        destinationURL: compareTempURL
      )
      if download.statusCode == 408 || download.statusCode == 429 || download.statusCode >= 500 {
        throw FileProviderError.serverUnreachable(
          "Temporary error downloading remote Drive item (\(download.statusCode))."
        )
      }

      var downloadedServerURL: URL?
      var downloadedWriteETag: String?
      if (200...299).contains(download.statusCode), let remoteFileURL = download.fileURL {
        downloadedServerURL = remoteFileURL
        downloadedWriteETag = FileProviderItemMetadata.normalizedStrongETag(
          download.headerValue("X-Outpost-Write-ETag")
        )
        if remoteItem.contentSha256 == nil,
           try FileProviderByteComparator.filesHaveIdenticalContents(urlA: sourceURL, urlB: remoteFileURL) {
          let effectiveETag = downloadedWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(remoteItem.writeETag)
          stateStore.saveWriteETags(from: [remoteItem], updatedAt: clock())
          if let effectiveETag {
            stateStore.saveWriteETag(
              effectiveETag,
              for: remoteItem.id,
              name: remoteItem.name,
              parentId: remoteItem.parentId,
              clearParentIfNil: true,
              contentSha256: localSha,
              updatedAt: clock()
            )
          }
          clearActiveNonHoldConflicts(forItemId: remoteItem.id, context: context)
          let metadata = FileProviderItemMetadata.fromDriveItem(
            remoteItem,
            writeEnabled: true,
            overrideWriteETag: effectiveETag
          )
          return FileProviderMutationOutcome(
            item: metadata,
            conflictResolution: .matchedRemoteNoDuplicate(item: metadata)
          )
        }
      }

      if !mayAlreadyExist {
        stateStore.saveWriteETags(from: [remoteItem], updatedAt: clock())
        let meta = FileProviderItemMetadata.fromDriveItem(
          remoteItem,
          writeEnabled: isWriteEnabled(),
          overrideWriteETag: downloadedWriteETag
        )
        throw FileProviderError.filenameCollision(existingName: remoteItem.name, existingItem: meta)
      }

      let written = try handOffFileConflict(
        conflictKind: .nameCollision,
        mutationKind: .fileCreate,
        itemId: remoteItem.id,
        itemName: remoteItem.name,
        parentId: remoteItem.parentId ?? parentId,
        mimeType: remoteItem.mimeType,
        localURL: sourceURL,
        localExpectedSha256: localSha,
        localModifiedAt: localModifiedAt,
        baseWriteETag: nil,
        idempotencyKey: idempotencyKey,
        remoteItem: remoteItem,
        remoteFileURL: downloadedServerURL,
        overrideServerETag: downloadedWriteETag,
        context: context
      )
      signalEnumeratorRefresh(parentId: remoteItem.parentId ?? parentId)
      throw FileProviderError.cannotSynchronize(
        reason: "A different file named \"\(remoteItem.name)\" already exists on your Outpost server.",
        conflictId: written.envelope.conflictId
      )
    }

    if !mayAlreadyExist {
      if let remoteItem {
        stateStore.saveWriteETags(from: [remoteItem], updatedAt: clock())
        let meta = FileProviderItemMetadata.fromDriveItem(remoteItem, writeEnabled: isWriteEnabled())
        throw FileProviderError.filenameCollision(existingName: remoteItem.name, existingItem: meta)
      }
      throw FileProviderError.filenameCollision(existingName: existingNameHint ?? fileName, existingItem: nil)
    }

    let conflictItemId = remoteItem?.id ?? "\(parentId ?? FileProviderConstants.rootIdentifier)/\(fileName)"
    let written = try handOffFileConflict(
      conflictKind: .nameCollision,
      mutationKind: .fileCreate,
      itemId: conflictItemId,
      itemName: fileName,
      parentId: parentId,
      mimeType: nil,
      localURL: sourceURL,
      localExpectedSha256: localSha,
      localModifiedAt: localModifiedAt,
      baseWriteETag: nil,
      idempotencyKey: idempotencyKey,
      remoteItem: remoteItem,
      remoteFileURL: nil,
      overrideServerETag: nil,
      context: context
    )
    signalEnumeratorRefresh(parentId: parentId)
    throw FileProviderError.cannotSynchronize(
      reason: "An item named \"\(remoteItem?.name ?? fileName)\" already exists on your Outpost server.",
      conflictId: written.envelope.conflictId
    )
  }

  private func replaceFileWithConflictHandling(
    itemId: String,
    parentId: String?,
    fileName: String,
    ifMatch: String,
    sourceURL: URL,
    idempotencyKey: String,
    transferId: String?,
    localModifiedAt: String,
    temporaryDirectoryURL: URL,
    progress: Progress? = nil,
    pendingMutation: PendingDriveMutation? = nil,
    isReplay: Bool = false,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let byteSize = try fileSize(at: sourceURL)

    if byteSize > simpleUploadThresholdBytes {
      let tusRequest = FileProviderTusUploadRequest(
        transferId: transferId ?? generateId(),
        instanceUrl: context.instanceUrl,
        sourceURL: sourceURL,
        fileName: fileName,
        parentId: parentId,
        byteSize: byteSize,
        chunkSizeBytes: tusChunkSizeBytes,
        collision: "replace",
        ifMatch: ifMatch,
        idempotencyKey: idempotencyKey,
        protocolRevision: protocolRevision
      )
      let outcome: FileProviderTusUploadOutcome
      do {
        outcome = try backgroundUploader.uploadViaTus(tusRequest, progress: progress)
      } catch FileProviderError.noSuchItem {
        let localSha = try FileProviderByteComparator.sha256Hex(ofFileAt: sourceURL)
        let written = try handOffFileConflict(
          conflictKind: .editVsRemoteDelete,
          mutationKind: .fileEdit,
          itemId: itemId,
          itemName: fileName,
          parentId: parentId,
          mimeType: stateStore.cachedItem(for: itemId)?.mimeType,
          localURL: sourceURL,
          localExpectedSha256: localSha,
          localModifiedAt: localModifiedAt,
          baseWriteETag: ifMatch,
          idempotencyKey: idempotencyKey,
          remoteItem: nil,
          remoteFileURL: nil,
          overrideServerETag: nil,
          context: context
        )
        signalEnumeratorRefresh(parentId: parentId)
        if profile == .drive {
          throw FileProviderError.cannotSynchronize(
            reason: "This file was deleted on your Outpost server while you had local edits.",
            conflictId: written.envelope.conflictId
          )
        }
        return FileProviderMutationOutcome(
          item: buildLocalFallbackMetadata(
            itemId: itemId,
            isFolder: false,
            parentId: parentId,
            name: fileName,
            writeETag: ifMatch,
            byteSize: byteSize
          ),
          conflictResolution: .handedOffConflict(
            conflictId: written.envelope.conflictId,
            envelopePath: written.envelopeURL.path
          )
        )
      }
      switch outcome {
      case .versionConflict:
        return try resolve412Conflict(
          itemId: itemId,
          parentId: parentId,
          fileName: fileName,
          ifMatch: ifMatch,
          idempotencyKey: idempotencyKey,
          localModifiedAt: localModifiedAt,
          localURL: sourceURL,
          temporaryDirectoryURL: temporaryDirectoryURL,
          progress: progress,
          pendingMutation: pendingMutation,
          isReplay: isReplay,
          context: context
        )
      case .nameCollision:
        throw buildFilenameCollisionError(
          parentId: parentId,
          name: fileName,
          existingNameHint: nil,
          context: context
        )
      case .storageJobConflict(let message):
        if isReplay {
          throw ReplayControlError.storageJobConflict(message)
        }
        let handled = try handleTusOutcome(
          outcome: outcome,
          fallbackItemId: itemId,
          parentId: parentId,
          fileName: fileName,
          byteSize: byteSize,
          context: context
        )
        return FileProviderMutationOutcome(
          item: handled.item,
          queuedOffline: handled.tusScheduledTransferId != nil,
          tusScheduledTransferId: handled.tusScheduledTransferId
        )
      case .completed, .scheduled, .unauthenticated, .offline:
        let handled = try handleTusOutcome(
          outcome: outcome,
          fallbackItemId: itemId,
          parentId: parentId,
          fileName: fileName,
          byteSize: byteSize,
          context: context
        )
        if handled.tusScheduledTransferId == nil {
          clearActiveNonHoldConflicts(forItemId: handled.item.itemIdentifier, context: context)
        }
        return FileProviderMutationOutcome(
          item: handled.item,
          queuedOffline: handled.tusScheduledTransferId != nil,
          tusScheduledTransferId: handled.tusScheduledTransferId
        )
      }
    }

    var queryItems = [
      URLQueryItem(name: "name", value: fileName),
      URLQueryItem(name: "collision", value: "replace"),
    ]
    if let parentId {
      queryItems.append(URLQueryItem(name: "parent_id", value: parentId))
    }

    let response = try uploadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/upload",
      queryItems: queryItems,
      extraHeaders: [
        "Content-Type": "application/octet-stream",
        "If-Match": ifMatch,
        "Idempotency-Key": idempotencyKey,
      ],
      fileURL: sourceURL,
      progress: progress
    )

    if isStorageJobConflict(response) {
      if isReplay {
        throw ReplayControlError.storageJobConflict("Another Drive storage operation is currently running.")
      }
      throw mapHttpError(response, itemId: itemId)
    }

    if response.statusCode == 404 || response.statusCode == 410 {
      let localSha = try FileProviderByteComparator.sha256Hex(ofFileAt: sourceURL)
      let written = try handOffFileConflict(
        conflictKind: .editVsRemoteDelete,
        mutationKind: .fileEdit,
        itemId: itemId,
        itemName: fileName,
        parentId: parentId,
        mimeType: stateStore.cachedItem(for: itemId)?.mimeType,
        localURL: sourceURL,
        localExpectedSha256: localSha,
        localModifiedAt: localModifiedAt,
        baseWriteETag: ifMatch,
        idempotencyKey: idempotencyKey,
        remoteItem: nil,
        remoteFileURL: nil,
        overrideServerETag: nil,
        context: context
      )
      signalEnumeratorRefresh(parentId: parentId)
      if profile == .drive {
        throw FileProviderError.cannotSynchronize(
          reason: "This file was deleted on your Outpost server while you had local edits.",
          conflictId: written.envelope.conflictId
        )
      }
      return FileProviderMutationOutcome(
        item: buildLocalFallbackMetadata(
          itemId: itemId,
          isFolder: false,
          parentId: parentId,
          name: fileName,
          writeETag: ifMatch,
          byteSize: byteSize
        ),
        conflictResolution: .handedOffConflict(
          conflictId: written.envelope.conflictId,
          envelopePath: written.envelopeURL.path
        )
      )
    }

    if isVersionConflict412(response) {
      return try resolve412Conflict(
        itemId: itemId,
        parentId: parentId,
        fileName: fileName,
        ifMatch: ifMatch,
        idempotencyKey: idempotencyKey,
        localModifiedAt: localModifiedAt,
        localURL: sourceURL,
        temporaryDirectoryURL: temporaryDirectoryURL,
        progress: progress,
        pendingMutation: pendingMutation,
        isReplay: isReplay,
        context: context
      )
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: itemId)
    }

    let metadata = try decodeUploadMetadata(response: response, writeEnabled: true)
    clearActiveNonHoldConflicts(forItemId: metadata.itemIdentifier, context: context)
    return FileProviderMutationOutcome(item: metadata)
  }

  /// On HTTP `412 version_conflict` (or missing base ETag):
  /// 1. Fetch remote metadata (`GET /api/v1/drive/items/{id}`). If `404` -> hand off `edit_vs_remote_delete`.
  /// 2. Fast-path self-heal: compare `remote.content_sha256` with local SHA-256 (zero download).
  /// 3. Local Disk path-ETag shift recovery (one-shot `pathEtagRecovered` guard): if `baseContentSha256`
  ///    still matches remote content, adopt refreshed `write_etag` (and updated `name`/`parentId`),
  ///    rotate `Idempotency-Key`, persist `pathEtagRecovered = true`, and retry once cleanly.
  /// 4. Fallback self-heal & recovery: when `content_sha256` is absent, stream remote bytes into a
  ///    temp file and compare chunk-by-chunk; identical bytes self-heal, or matching `baseContentSha256`
  ///    recovers once.
  /// 5. Genuine divergence: preserve the User's local version in place and hand off a first-class
  ///    conflict envelope (with staged local + server bytes, timestamps, and server device attribution)
  ///    to `FileProviderConflictHandoffStore` instead of uploading a silent `keep_both` copy.
  private func resolve412Conflict(
    itemId: String,
    parentId: String?,
    fileName: String,
    ifMatch: String?,
    idempotencyKey: String,
    localModifiedAt: String,
    localURL: URL,
    temporaryDirectoryURL: URL,
    progress: Progress? = nil,
    pendingMutation: PendingDriveMutation? = nil,
    isReplay: Bool = false,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let localByteSize = try fileSize(at: localURL)
    let localSha = try FileProviderByteComparator.sha256Hex(ofFileAt: localURL)

    // 1. Inspect current remote item metadata first.
    let remoteItem: FileProviderDriveItem?
    do {
      remoteItem = try fetchDriveItem(id: itemId, context: context)
    } catch FileProviderError.noSuchItem {
      let written = try handOffFileConflict(
        conflictKind: .editVsRemoteDelete,
        mutationKind: .fileEdit,
        itemId: itemId,
        itemName: fileName,
        parentId: parentId,
        mimeType: stateStore.cachedItem(for: itemId)?.mimeType,
        localURL: localURL,
        localExpectedSha256: localSha,
        localModifiedAt: localModifiedAt,
        baseWriteETag: ifMatch,
        idempotencyKey: idempotencyKey,
        remoteItem: nil,
        remoteFileURL: nil,
        overrideServerETag: nil,
        context: context
      )
      signalEnumeratorRefresh(parentId: parentId)
      if profile == .drive {
        throw FileProviderError.cannotSynchronize(
          reason: "This file was deleted on your Outpost server while you had local edits.",
          conflictId: written.envelope.conflictId
        )
      }
      return FileProviderMutationOutcome(
        item: buildLocalFallbackMetadata(
          itemId: itemId,
          isFolder: false,
          parentId: parentId,
          name: fileName,
          writeETag: ifMatch,
          byteSize: localByteSize
        ),
        conflictResolution: .handedOffConflict(
          conflictId: written.envelope.conflictId,
          envelopePath: written.envelopeURL.path
        )
      )
    }

    // 2. Fast-path self-heal via verified server `content_sha256` (zero remote download!).
    if let remoteItem, let remoteSha = remoteItem.contentSha256, remoteSha == localSha {
      stateStore.saveWriteETags(from: [remoteItem], updatedAt: clock())
      clearActiveNonHoldConflicts(forItemId: remoteItem.id, context: context)
      let metadata = FileProviderItemMetadata.fromDriveItem(remoteItem, writeEnabled: true)
      return FileProviderMutationOutcome(
        item: metadata,
        conflictResolution: .matchedRemoteNoDuplicate(item: metadata)
      )
    }

    // 2b. Fast-path Local Disk path-ETag shift recovery (persisted one-shot `pathEtagRecovered` guard).
    if let pending = pendingMutation,
       !pending.pathEtagRecovered,
       !pending.isFolder,
       let baseSha = pending.baseContentSha256,
       let remoteItem,
       !remoteItem.isFolder,
       let remoteSha = remoteItem.contentSha256,
       remoteSha == baseSha,
       let refreshedETag = FileProviderItemMetadata.normalizedStrongETag(remoteItem.writeETag) {
      let newKey = generateId()
      let updated = try stateStore.updatePendingMutation(id: pending.id) { current in
        current.withPathEtagRecovered(
          baseWriteETag: refreshedETag,
          name: remoteItem.name,
          parentId: remoteItem.parentId,
          clearTransferId: true,
          newIdempotencyKey: newKey
        )
      } ?? pending.withPathEtagRecovered(
        baseWriteETag: refreshedETag,
        name: remoteItem.name,
        parentId: remoteItem.parentId,
        clearTransferId: true,
        newIdempotencyKey: newKey
      )
      stateStore.saveWriteETag(
        refreshedETag,
        for: remoteItem.id,
        name: remoteItem.name,
        parentId: remoteItem.parentId,
        clearParentIfNil: true,
        contentSha256: remoteSha,
        updatedAt: clock()
      )
      let nextTransferId: String? = (localByteSize > simpleUploadThresholdBytes)
        ? try ensurePersistedTransferId(for: updated)
        : nil
      let finalUpdated = stateStore.pendingMutation(id: updated.id) ?? updated
      return try replaceFileWithConflictHandling(
        itemId: itemId,
        parentId: remoteItem.parentId,
        fileName: remoteItem.name,
        ifMatch: refreshedETag,
        sourceURL: localURL,
        idempotencyKey: finalUpdated.idempotencyKey,
        transferId: nextTransferId,
        localModifiedAt: localModifiedAt,
        temporaryDirectoryURL: temporaryDirectoryURL,
        progress: progress,
        pendingMutation: finalUpdated,
        isReplay: isReplay,
        context: context
      )
    }

    // 3. Stream current remote bytes into a temporary file (for byte-compare fallback when
    //    `content_sha256` is absent, AND to stage the server's read-only conflict copy).
    let compareTempURL = temporaryDirectoryURL.appendingPathComponent(
      "outpost-conflict-compare-\(generateId()).tmp",
      isDirectory: false
    )
    defer { try? FileManager.default.removeItem(at: compareTempURL) }

    let download = try downloadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(itemId))/download",
      destinationURL: compareTempURL
    )

    if download.statusCode == 408 || download.statusCode == 429 || download.statusCode >= 500 {
      throw FileProviderError.serverUnreachable(
        "Temporary error downloading remote Drive item (\(download.statusCode))."
      )
    }

    if download.statusCode == 404 || download.statusCode == 410 {
      let written = try handOffFileConflict(
        conflictKind: .editVsRemoteDelete,
        mutationKind: .fileEdit,
        itemId: itemId,
        itemName: fileName,
        parentId: parentId,
        mimeType: remoteItem?.mimeType ?? stateStore.cachedItem(for: itemId)?.mimeType,
        localURL: localURL,
        localExpectedSha256: localSha,
        localModifiedAt: localModifiedAt,
        baseWriteETag: ifMatch,
        idempotencyKey: idempotencyKey,
        remoteItem: nil,
        remoteFileURL: nil,
        overrideServerETag: nil,
        context: context
      )
      signalEnumeratorRefresh(parentId: parentId)
      if profile == .drive {
        throw FileProviderError.cannotSynchronize(
          reason: "This file was deleted on your Outpost server while you had local edits.",
          conflictId: written.envelope.conflictId
        )
      }
      return FileProviderMutationOutcome(
        item: buildLocalFallbackMetadata(
          itemId: itemId,
          isFolder: false,
          parentId: parentId,
          name: fileName,
          writeETag: ifMatch,
          byteSize: localByteSize
        ),
        conflictResolution: .handedOffConflict(
          conflictId: written.envelope.conflictId,
          envelopePath: written.envelopeURL.path
        )
      )
    }

    var downloadedServerURL: URL?
    var downloadedWriteETag: String?
    if (200...299).contains(download.statusCode), let remoteFileURL = download.fileURL {
      downloadedServerURL = remoteFileURL
      downloadedWriteETag = FileProviderItemMetadata.normalizedStrongETag(
        download.headerValue("X-Outpost-Write-ETag")
      )

      if remoteItem?.contentSha256 == nil,
         try FileProviderByteComparator.filesHaveIdenticalContents(urlA: localURL, urlB: remoteFileURL) {
        let resolvedRemote = try remoteItem ?? fetchDriveItem(id: itemId, context: context)
        let effectiveETag = downloadedWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(resolvedRemote.writeETag)
        stateStore.saveWriteETags(from: [resolvedRemote], updatedAt: clock())
        if let effectiveETag {
          stateStore.saveWriteETag(
            effectiveETag,
            for: resolvedRemote.id,
            name: resolvedRemote.name,
            parentId: resolvedRemote.parentId,
            clearParentIfNil: true,
            contentSha256: localSha,
            updatedAt: clock()
          )
        }
        clearActiveNonHoldConflicts(forItemId: resolvedRemote.id, context: context)
        let metadata = FileProviderItemMetadata.fromDriveItem(
          resolvedRemote,
          writeEnabled: true,
          overrideWriteETag: effectiveETag
        )
        return FileProviderMutationOutcome(
          item: metadata,
          conflictResolution: .matchedRemoteNoDuplicate(item: metadata)
        )
      }

      // Download-fallback Local Disk path-ETag shift recovery when server omitted `content_sha256`.
      if let pending = pendingMutation,
         !pending.pathEtagRecovered,
         !pending.isFolder,
         let baseSha = pending.baseContentSha256,
         let remoteItem,
         !remoteItem.isFolder,
         remoteItem.contentSha256 == nil,
         let refreshedETag = downloadedWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(remoteItem.writeETag) {
        let downloadedSha = try FileProviderByteComparator.sha256Hex(ofFileAt: remoteFileURL)
        if downloadedSha == baseSha {
          let newKey = generateId()
          let updated = try stateStore.updatePendingMutation(id: pending.id) { current in
            current.withPathEtagRecovered(
              baseWriteETag: refreshedETag,
              name: remoteItem.name,
              parentId: remoteItem.parentId,
              clearTransferId: true,
              newIdempotencyKey: newKey
            )
          } ?? pending.withPathEtagRecovered(
            baseWriteETag: refreshedETag,
            name: remoteItem.name,
            parentId: remoteItem.parentId,
            clearTransferId: true,
            newIdempotencyKey: newKey
          )
          stateStore.saveWriteETag(
            refreshedETag,
            for: remoteItem.id,
            name: remoteItem.name,
            parentId: remoteItem.parentId,
            clearParentIfNil: true,
            contentSha256: downloadedSha,
            updatedAt: clock()
          )
          let nextTransferId: String? = (localByteSize > simpleUploadThresholdBytes)
            ? try ensurePersistedTransferId(for: updated)
            : nil
          let finalUpdated = stateStore.pendingMutation(id: updated.id) ?? updated
          return try replaceFileWithConflictHandling(
            itemId: itemId,
            parentId: remoteItem.parentId,
            fileName: remoteItem.name,
            ifMatch: refreshedETag,
            sourceURL: localURL,
            idempotencyKey: finalUpdated.idempotencyKey,
            transferId: nextTransferId,
            localModifiedAt: localModifiedAt,
            temporaryDirectoryURL: temporaryDirectoryURL,
            progress: progress,
            pendingMutation: finalUpdated,
            isReplay: isReplay,
            context: context
          )
        }
      }
    }

    // 4. Genuine divergence: stage durable conflict hand-off envelope for Sync Issues.
    let written = try handOffFileConflict(
      conflictKind: .versionConflict,
      mutationKind: .fileEdit,
      itemId: remoteItem?.id ?? itemId,
      itemName: remoteItem?.name ?? fileName,
      parentId: remoteItem?.parentId ?? parentId,
      mimeType: remoteItem?.mimeType ?? stateStore.cachedItem(for: itemId)?.mimeType,
      localURL: localURL,
      localExpectedSha256: localSha,
      localModifiedAt: localModifiedAt,
      baseWriteETag: ifMatch,
      idempotencyKey: idempotencyKey,
      remoteItem: remoteItem,
      remoteFileURL: downloadedServerURL,
      overrideServerETag: downloadedWriteETag,
      context: context
    )
    signalEnumeratorRefresh(parentId: remoteItem?.parentId ?? parentId)
    if profile == .drive {
      throw FileProviderError.cannotSynchronize(
        reason: "The file changed on your Outpost server. Resolve the conflict in Outpost Drive.",
        conflictId: written.envelope.conflictId
      )
    }
    return FileProviderMutationOutcome(
      item: buildLocalFallbackMetadata(
        itemId: remoteItem?.id ?? itemId,
        isFolder: false,
        parentId: remoteItem?.parentId ?? parentId,
        name: remoteItem?.name ?? fileName,
        writeETag: ifMatch,
        byteSize: localByteSize
      ),
      conflictResolution: .handedOffConflict(
        conflictId: written.envelope.conflictId,
        envelopePath: written.envelopeURL.path
      )
    )
  }

  private func resolveConflictId(
    itemId: String,
    mutationKind: FileProviderConflictMutationKind,
    conflictKind: FileProviderConflictKind,
    idempotencyKey: String,
    instanceUrl: String,
    userId: String
  ) -> (conflictId: String, createdAt: String) {
    let now = FileProviderDateParser.formatISO8601(clock())
    guard profile == .drive else {
      let id = FileProviderConflictHandoffStore.deterministicConflictId(
        from: idempotencyKey,
        suffix: "\(mutationKind.rawValue)|\(conflictKind.rawValue)"
      )
      return (id, now)
    }

    // In `.drive` mode, keep at most one active non-trash-hold conflict per item so
    // re-editing a conflicted file updates the staged local copy and timestamp cleanly
    // instead of spawning duplicate envelopes.
    let existing = conflictHandoffStore.listConflictEnvelopes(
      forItemId: itemId,
      instanceUrl: instanceUrl,
      userId: userId
    ).filter { $0.conflictKind != .trashImpactHold }

    if let primary = existing.first {
      for extra in existing.dropFirst() {
        _ = try? conflictHandoffStore.removeConflict(conflictId: extra.conflictId)
      }
      return (primary.conflictId, primary.createdAt)
    }

    let normalizedOrigin = FileProviderInstanceURLResolver.normalizeOrigin(instanceUrl) ?? instanceUrl
    let stableId = FileProviderConflictHandoffStore.deterministicConflictId(
      from: "\(normalizedOrigin)|\(userId)|\(itemId)",
      suffix: "drive_conflict"
    )
    return (stableId, now)
  }

  private func handOffFileConflict(
    conflictKind: FileProviderConflictKind,
    mutationKind: FileProviderConflictMutationKind,
    itemId: String,
    itemName: String,
    parentId: String?,
    mimeType: String?,
    localURL: URL,
    localExpectedSha256: String?,
    localModifiedAt: String,
    baseWriteETag: String?,
    idempotencyKey: String,
    remoteItem: FileProviderDriveItem?,
    remoteFileURL: URL?,
    overrideServerETag: String?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderWrittenConflict {
    guard let userId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines), !userId.isEmpty else {
      throw FileProviderError.localIOError("Cannot hand off conflict without a signed-in userId.")
    }
    let resolved = resolveConflictId(
      itemId: itemId,
      mutationKind: mutationKind,
      conflictKind: conflictKind,
      idempotencyKey: idempotencyKey,
      instanceUrl: context.instanceUrl,
      userId: userId
    )
    let effectiveServerETag = overrideServerETag ?? remoteItem?.writeETag
    let resolvedMime = mimeType ?? remoteItem?.mimeType
      ?? UTType(FileProviderItemMetadata.resolveUTTypeIdentifier(isFolder: false, mimeType: nil, filename: itemName))?.preferredMIMEType

    return try conflictHandoffStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: resolved.conflictId,
        instanceUrl: context.instanceUrl,
        userId: userId,
        source: profile == .drive
          ? FileProviderConstants.driveConflictHandoffSource
          : FileProviderConstants.conflictHandoffSource,
        conflictKind: conflictKind,
        mutationKind: mutationKind,
        itemId: itemId,
        itemKind: .file,
        itemName: itemName,
        itemPath: remoteItem?.path,
        parentId: parentId,
        destinationId: nil,
        previousName: nil,
        mimeType: resolvedMime,
        idempotencyKey: idempotencyKey,
        createdAt: resolved.createdAt,
        localSourceURL: localURL,
        localExpectedSha256: localExpectedSha256,
        localModifiedAt: localModifiedAt,
        localDeviceName: localDeviceName(),
        localBaseWriteEtag: baseWriteETag,
        serverSourceURL: remoteFileURL,
        serverWriteEtag: effectiveServerETag,
        serverContentSha256: remoteItem?.contentSha256,
        serverByteSize: remoteItem.map(\.sizeBytes),
        serverModifiedAt: remoteItem?.modifiedAt,
        serverLastModifiedDeviceName: remoteItem?.lastModifiedDeviceName,
        serverLastModifiedSource: remoteItem?.lastModifiedSource
      )
    )
  }

  private func handOffStructuralConflict(
    conflictKind: FileProviderConflictKind,
    mutationKind: FileProviderConflictMutationKind,
    itemId: String,
    isFolder: Bool,
    itemName: String,
    parentId: String?,
    destinationId: String?,
    previousName: String?,
    baseWriteETag: String?,
    idempotencyKey: String,
    localModifiedAt: String,
    remoteItem: FileProviderDriveItem?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderWrittenConflict {
    guard let userId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines), !userId.isEmpty else {
      throw FileProviderError.localIOError("Cannot hand off conflict without a signed-in userId.")
    }
    let resolved = resolveConflictId(
      itemId: itemId,
      mutationKind: mutationKind,
      conflictKind: conflictKind,
      idempotencyKey: idempotencyKey,
      instanceUrl: context.instanceUrl,
      userId: userId
    )
    // Preserve any already-staged local/server copies when a structural conflict lands on
    // the same `.drive` conflict ID so earlier staged edit bytes are never wiped.
    var preservedLocalURL: URL?
    var preservedLocalSha: String?
    var preservedServerURL: URL?
    if profile == .drive, !isFolder {
      let existing = conflictHandoffStore.listConflictEnvelopes(
        forItemId: itemId,
        instanceUrl: context.instanceUrl,
        userId: userId
      ).first(where: { $0.conflictId == resolved.conflictId })
      if let rel = existing?.localVersion.relativePath {
        let candidate = conflictHandoffStore.rootDirectoryURL.appendingPathComponent(rel)
        if FileManager.default.fileExists(atPath: candidate.path) {
          preservedLocalURL = candidate
          preservedLocalSha = existing?.localVersion.contentSha256
        }
      }
      if let rel = existing?.serverVersion?.relativePath {
        let candidate = conflictHandoffStore.rootDirectoryURL.appendingPathComponent(rel)
        if FileManager.default.fileExists(atPath: candidate.path) {
          preservedServerURL = candidate
        }
      }
    }

    return try conflictHandoffStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: resolved.conflictId,
        instanceUrl: context.instanceUrl,
        userId: userId,
        source: profile == .drive
          ? FileProviderConstants.driveConflictHandoffSource
          : FileProviderConstants.conflictHandoffSource,
        conflictKind: conflictKind,
        mutationKind: mutationKind,
        itemId: itemId,
        itemKind: isFolder ? .folder : .file,
        itemName: itemName,
        itemPath: remoteItem?.path,
        parentId: parentId,
        destinationId: destinationId,
        previousName: previousName,
        mimeType: isFolder ? nil : remoteItem?.mimeType,
        idempotencyKey: idempotencyKey,
        createdAt: resolved.createdAt,
        localSourceURL: preservedLocalURL,
        localExpectedSha256: preservedLocalSha,
        localModifiedAt: localModifiedAt,
        localDeviceName: localDeviceName(),
        localBaseWriteEtag: isFolder ? nil : baseWriteETag,
        serverSourceURL: preservedServerURL,
        serverWriteEtag: remoteItem?.isFolder == true ? nil : remoteItem?.writeETag,
        serverContentSha256: remoteItem?.contentSha256,
        serverByteSize: remoteItem.map(\.sizeBytes),
        serverModifiedAt: remoteItem?.modifiedAt,
        serverLastModifiedDeviceName: remoteItem?.lastModifiedDeviceName,
        serverLastModifiedSource: remoteItem?.lastModifiedSource
      )
    )
  }

  private func handleTusOutcome(
    outcome: FileProviderTusUploadOutcome,
    fallbackItemId: String?,
    parentId: String?,
    fileName: String,
    byteSize: Int64,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (item: FileProviderItemMetadata, tusScheduledTransferId: String?) {
    switch outcome {
    case .completed(let itemId, let etag):
      if let etag {
        stateStore.saveWriteETag(
          etag,
          for: itemId,
          name: fileName,
          parentId: parentId,
          clearParentIfNil: true,
          updatedAt: clock()
        )
      }
      if let fetched = try? fetchDriveItem(id: itemId, context: context) {
        stateStore.saveWriteETags(from: [fetched], updatedAt: clock())
        return (FileProviderItemMetadata.fromDriveItem(fetched, writeEnabled: true, overrideWriteETag: etag), nil)
      }
      return (
        FileProviderItemMetadata.fromDriveItem(
          FileProviderDriveItem(
            id: itemId,
            parentId: parentId,
            name: fileName,
            kind: "file",
            sizeBytes: byteSize,
            modifiedAt: FileProviderDateParser.formatISO8601(clock()),
            writeETag: etag
          ),
          writeEnabled: true
        ),
        nil
      )
    case .scheduled(let transferId):
      signalEnumeratorRefresh(parentId: parentId)
      if profile == .drive {
        throw FileProviderError.serverUnreachable("Upload \(transferId) is still running and has not completed on the server.")
      }
      return (
        FileProviderItemMetadata.pendingUploadPlaceholder(
          saveId: transferId,
          itemId: fallbackItemId,
          parentId: parentId,
          fileName: fileName,
          byteSize: byteSize,
          modifiedAt: clock(),
          writeETag: nil,
          writeEnabled: true
        ),
        transferId
      )
    case .versionConflict(let currentETag):
      throw FileProviderError.versionConflict(currentETag: currentETag)
    case .nameCollision:
      throw buildFilenameCollisionError(
        parentId: parentId,
        name: fileName,
        existingNameHint: nil,
        context: context
      )
    case .storageJobConflict(let message):
      throw FileProviderError.serverUnreachable(
        message.isEmpty ? "Another Drive storage operation is currently running." : message
      )
    case .unauthenticated:
      try notifyPendingDriveRevocationIfPresent()
      if !authStore.getSignInMarker().signedIn {
        clearStateIfMobile()
      }
      throw FileProviderError.notAuthenticated
    case .offline(let message):
      throw FileProviderError.serverUnreachable(message)
    }
  }

  private func performRename(
    itemId: String,
    isFolder: Bool,
    newName: String,
    previousName: String,
    parentId: String?,
    expectedWriteETag: String?,
    cachedContentSha256: String? = nil,
    sendPreconditions: Bool,
    idempotencyKey: String,
    localModifiedAt: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (
    item: FileProviderDriveItem?,
    stillRunningJobId: String?,
    conflictResolution: FileProviderConflictResolution?
  ) {
    let body = try JSONSerialization.data(withJSONObject: ["name": newName], options: [.sortedKeys])
    var extraHeaders: [String: String] = ["Content-Type": "application/json"]
    if sendPreconditions {
      extraHeaders["Idempotency-Key"] = idempotencyKey
      if !isFolder, let etag = FileProviderItemMetadata.normalizedStrongETag(expectedWriteETag) {
        extraHeaders["If-Match"] = etag
      }
    }

    let response = try sendAuthenticated(
      context: context,
      method: "PATCH",
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(itemId))",
      extraHeaders: extraHeaders,
      body: body
    )

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      do {
        let outcome = try pollJob(jobId: jobId, context: context)
        switch outcome {
        case .succeeded:
          let refreshed = try fetchDriveItem(id: itemId, context: context)
          return (refreshed, nil, nil)
        case .stillRunning:
          signalEnumeratorRefresh(parentId: nil)
          return (nil, jobId, nil)
        }
      } catch FileProviderError.jobFailed(let message) {
        // Classify S3 job failure against live server state (no English substring matching).
        let remoteItem: FileProviderDriveItem?
        let liveLookupSucceeded: Bool
        do {
          remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
          liveLookupSucceeded = true
        } catch {
          remoteItem = nil
          liveLookupSucceeded = false
        }
        if liveLookupSucceeded {
          guard let remoteItem else {
            let written = try handOffStructuralConflict(
              conflictKind: .editVsRemoteDelete,
              mutationKind: .itemRename,
              itemId: itemId,
              isFolder: isFolder,
              itemName: newName,
              parentId: parentId,
              destinationId: nil,
              previousName: previousName,
              baseWriteETag: expectedWriteETag,
              idempotencyKey: idempotencyKey,
              localModifiedAt: localModifiedAt,
              remoteItem: nil,
              context: context
            )
            signalEnumeratorRefresh(parentId: parentId)
            return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
          }
          let contentUnchanged = isFolder
            || cachedContentSha256 == nil
            || remoteItem.contentSha256 == cachedContentSha256
          if remoteItem.isFolder == isFolder
            && remoteItem.name == newName
            && remoteItem.parentId == parentId
            && contentUnchanged
          {
            return (remoteItem, nil, nil)
          }
          if !isFolder,
             let expectedETag = FileProviderItemMetadata.normalizedStrongETag(expectedWriteETag),
             FileProviderItemMetadata.normalizedStrongETag(remoteItem.writeETag) != expectedETag {
            let written = try handOffStructuralConflict(
              conflictKind: .versionConflict,
              mutationKind: .itemRename,
              itemId: itemId,
              isFolder: isFolder,
              itemName: newName,
              parentId: remoteItem.parentId ?? parentId,
              destinationId: nil,
              previousName: previousName,
              baseWriteETag: expectedWriteETag,
              idempotencyKey: idempotencyKey,
              localModifiedAt: localModifiedAt,
              remoteItem: remoteItem,
              context: context
            )
            signalEnumeratorRefresh(parentId: remoteItem.parentId ?? parentId)
            return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
          }
          if let colliding = try? findRemoteItemByName(
            parentId: remoteItem.parentId ?? parentId,
            name: newName,
            existingNameHint: nil,
            context: context
          ), colliding.id != itemId {
            let written = try handOffStructuralConflict(
              conflictKind: .nameCollision,
              mutationKind: .itemRename,
              itemId: itemId,
              isFolder: isFolder,
              itemName: newName,
              parentId: remoteItem.parentId ?? parentId,
              destinationId: nil,
              previousName: previousName,
              baseWriteETag: expectedWriteETag,
              idempotencyKey: idempotencyKey,
              localModifiedAt: localModifiedAt,
              remoteItem: colliding,
              context: context
            )
            signalEnumeratorRefresh(parentId: remoteItem.parentId ?? parentId)
            return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
          }
        }
        throw FileProviderError.jobFailed(message)
      }
    }

    if response.statusCode == 412 {
      let remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
      if profile == .drive,
         let remoteItem,
         remoteItem.name == newName,
         remoteItem.parentId == parentId,
         (isFolder || (cachedContentSha256 != nil && remoteItem.contentSha256 == cachedContentSha256)) {
        // Prior rename attempt already committed on server (changing write_etag) before a
        // retry; content is unchanged so continue cleanly with the updated remote item.
        return (remoteItem, nil, nil)
      }
      let written = try handOffStructuralConflict(
        conflictKind: .versionConflict,
        mutationKind: .itemRename,
        itemId: itemId,
        isFolder: isFolder,
        itemName: newName,
        parentId: remoteItem?.parentId ?? parentId,
        destinationId: nil,
        previousName: previousName,
        baseWriteETag: expectedWriteETag,
        idempotencyKey: idempotencyKey,
        localModifiedAt: localModifiedAt,
        remoteItem: remoteItem,
        context: context
      )
      signalEnumeratorRefresh(parentId: remoteItem?.parentId ?? parentId)
      return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
    }

    guard (200...299).contains(response.statusCode) else {
      if response.statusCode == 409,
         let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body),
         problem.code == "already_exists" {
        throw buildFilenameCollisionError(
          parentId: parentId,
          name: newName,
          existingNameHint: problem.existingName,
          context: context
        )
      }
      throw mapHttpError(response, itemId: itemId)
    }
    let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
    return (item, nil, nil)
  }

  private func performMove(
    itemId: String,
    isFolder: Bool,
    itemName: String,
    sourceParentId: String?,
    destinationId: String?,
    expectedWriteETag: String?,
    cachedContentSha256: String? = nil,
    sendPreconditions: Bool,
    idempotencyKey: String,
    localModifiedAt: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (
    item: FileProviderDriveItem?,
    stillRunningJobId: String?,
    conflictResolution: FileProviderConflictResolution?
  ) {
    var payload: [String: Any] = [
      "item_ids": [itemId],
      "operation": "move",
    ]
    if let destinationId {
      payload["destination_id"] = destinationId
    }
    if sendPreconditions, !isFolder, let etag = FileProviderItemMetadata.normalizedStrongETag(expectedWriteETag) {
      payload["expected_write_etag"] = [itemId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    var extraHeaders: [String: String] = ["Content-Type": "application/json"]
    if sendPreconditions {
      extraHeaders["Idempotency-Key"] = idempotencyKey
    }

    let response = try sendAuthenticated(
      context: context,
      method: "POST",
      apiPath: "/api/v1/drive/items/transfer",
      extraHeaders: extraHeaders,
      body: body
    )

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      do {
        let outcome = try pollJob(jobId: jobId, context: context)
        switch outcome {
        case .succeeded:
          let refreshed = try fetchDriveItem(id: itemId, context: context)
          return (refreshed, nil, nil)
        case .stillRunning:
          signalEnumeratorRefresh(parentId: destinationId)
          return (nil, jobId, nil)
        }
      } catch FileProviderError.jobFailed(let message) {
        // Classify S3 job failure against live server state (no English substring matching).
        let remoteItem: FileProviderDriveItem?
        let liveLookupSucceeded: Bool
        do {
          remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
          liveLookupSucceeded = true
        } catch {
          remoteItem = nil
          liveLookupSucceeded = false
        }
        if liveLookupSucceeded {
          guard let remoteItem else {
            let written = try handOffStructuralConflict(
              conflictKind: .editVsRemoteDelete,
              mutationKind: .itemMove,
              itemId: itemId,
              isFolder: isFolder,
              itemName: itemName,
              parentId: sourceParentId,
              destinationId: destinationId,
              previousName: nil,
              baseWriteETag: expectedWriteETag,
              idempotencyKey: idempotencyKey,
              localModifiedAt: localModifiedAt,
              remoteItem: nil,
              context: context
            )
            signalEnumeratorRefresh(parentId: destinationId ?? sourceParentId)
            return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
          }
          let normalizedDest: String? = (destinationId == FileProviderConstants.rootIdentifier || destinationId?.isEmpty == true)
            ? nil
            : destinationId
          let contentUnchanged = isFolder
            || cachedContentSha256 == nil
            || remoteItem.contentSha256 == cachedContentSha256
          if remoteItem.isFolder == isFolder
            && remoteItem.parentId == normalizedDest
            && contentUnchanged
          {
            return (remoteItem, nil, nil)
          }
          if !isFolder,
             let expectedETag = FileProviderItemMetadata.normalizedStrongETag(expectedWriteETag),
             FileProviderItemMetadata.normalizedStrongETag(remoteItem.writeETag) != expectedETag {
            let written = try handOffStructuralConflict(
              conflictKind: .moveConflict,
              mutationKind: .itemMove,
              itemId: itemId,
              isFolder: isFolder,
              itemName: itemName,
              parentId: remoteItem.parentId ?? sourceParentId,
              destinationId: destinationId,
              previousName: nil,
              baseWriteETag: expectedWriteETag,
              idempotencyKey: idempotencyKey,
              localModifiedAt: localModifiedAt,
              remoteItem: remoteItem,
              context: context
            )
            signalEnumeratorRefresh(parentId: destinationId ?? sourceParentId)
            return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
          }
          if let colliding = try? findRemoteItemByName(
            parentId: normalizedDest,
            name: remoteItem.name,
            existingNameHint: nil,
            context: context
          ), colliding.id != itemId {
            let written = try handOffStructuralConflict(
              conflictKind: .nameCollision,
              mutationKind: .itemMove,
              itemId: itemId,
              isFolder: isFolder,
              itemName: itemName,
              parentId: remoteItem.parentId ?? sourceParentId,
              destinationId: destinationId,
              previousName: nil,
              baseWriteETag: expectedWriteETag,
              idempotencyKey: idempotencyKey,
              localModifiedAt: localModifiedAt,
              remoteItem: colliding,
              context: context
            )
            signalEnumeratorRefresh(parentId: destinationId ?? sourceParentId)
            return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
          }
        }
        throw FileProviderError.jobFailed(message)
      }
    }

    if response.statusCode == 412 {
      let remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
      if profile == .drive,
         let remoteItem,
         remoteItem.parentId == destinationId,
         (isFolder || (cachedContentSha256 != nil && remoteItem.contentSha256 == cachedContentSha256)) {
        // Prior move attempt already committed on server (changing write_etag) before a
        // retry; content is unchanged so continue cleanly with the updated remote item.
        return (remoteItem, nil, nil)
      }
      let written = try handOffStructuralConflict(
        conflictKind: .moveConflict,
        mutationKind: .itemMove,
        itemId: itemId,
        isFolder: isFolder,
        itemName: itemName,
        parentId: remoteItem?.parentId ?? sourceParentId,
        destinationId: destinationId,
        previousName: nil,
        baseWriteETag: expectedWriteETag,
        idempotencyKey: idempotencyKey,
        localModifiedAt: localModifiedAt,
        remoteItem: remoteItem,
        context: context
      )
      signalEnumeratorRefresh(parentId: destinationId ?? sourceParentId)
      return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
    }

    guard (200...299).contains(response.statusCode) else {
      if response.statusCode == 409,
         let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body),
         problem.code == "already_exists" {
        throw buildFilenameCollisionError(
          parentId: destinationId,
          name: itemName,
          existingNameHint: problem.existingName,
          context: context
        )
      }
      throw mapHttpError(response, itemId: itemId)
    }
    let result = try JSONDecoder().decode(DriveTransferResultDTO.self, from: response.body)
    return (result.items.first, nil, nil)
  }

  /// Looks up the full colliding Drive item metadata (case-insensitively in the target
  /// folder) before returning `.filenameCollision` so macOS Finder and iOS Files receive
  /// full colliding `NSFileProviderItem` metadata.
  private func buildFilenameCollisionError(
    parentId: String?,
    name: String,
    existingNameHint: String?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) -> FileProviderError {
    if let remote = try? findRemoteItemByName(
      parentId: parentId,
      name: name,
      existingNameHint: existingNameHint,
      context: context
    ) {
      stateStore.saveWriteETags(from: [remote], updatedAt: clock())
      let meta = FileProviderItemMetadata.fromDriveItem(remote, writeEnabled: isWriteEnabled())
      return .filenameCollision(existingName: remote.name, existingItem: meta)
    }
    return .filenameCollision(existingName: existingNameHint ?? name, existingItem: nil)
  }

  private func fetchDriveItemAllowingNotFound(
    id: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderDriveItem? {
    do {
      return try fetchDriveItem(id: id, context: context)
    } catch FileProviderError.noSuchItem {
      return nil
    } catch FileProviderError.httpError(let statusCode, _, _) where statusCode == 410 {
      return nil
    }
  }

  private func findRemoteItemByName(
    parentId: String?,
    name: String,
    existingNameHint: String?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderDriveItem? {
    let exactTargets = Set([existingNameHint, name].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
    let foldedTargets = Set(exactTargets.map { $0.lowercased() })
    var cursor: String?
    var foldedMatch: FileProviderDriveItem?

    for _ in 0..<10 {
      var queryItems = [
        URLQueryItem(name: "limit", value: String(FileProviderConstants.defaultPageLimit)),
        URLQueryItem(name: "show_hidden", value: "true"),
      ]
      if let parentId, !parentId.isEmpty {
        queryItems.append(URLQueryItem(name: "parent_id", value: parentId))
      }
      if let cursor, !cursor.isEmpty {
        queryItems.append(URLQueryItem(name: "cursor", value: cursor))
      }

      let response = try sendAuthenticated(
        context: context,
        method: "GET",
        apiPath: "/api/v1/drive/items",
        queryItems: queryItems
      )
      if response.statusCode == 408 || response.statusCode == 429 || response.statusCode >= 500 {
        throw FileProviderError.serverUnreachable(
          "Temporary error listing Drive folder (\(response.statusCode))."
        )
      }
      guard (200...299).contains(response.statusCode),
            let listing = try? JSONDecoder().decode(DriveListingResponseDTO.self, from: response.body) else {
        break
      }

      for item in listing.items {
        if exactTargets.contains(item.name) {
          return item
        }
        if foldedMatch == nil && foldedTargets.contains(item.name.lowercased()) {
          foldedMatch = item
        }
      }
      if !listing.hasMore || (listing.nextCursor?.isEmpty != false) {
        break
      }
      cursor = listing.nextCursor
    }

    return foldedMatch
  }

  private func fetchDriveItem(
    id: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderDriveItem {
    let response = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(id))"
    )
    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: id)
    }
    do {
      return try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
    } catch {
      throw FileProviderError.httpError(
        statusCode: response.statusCode,
        code: "malformed_response",
        message: "Failed to decode Drive item metadata."
      )
    }
  }

  private func decodeUploadMetadata(
    response: FileProviderHttpResponse,
    writeEnabled: Bool
  ) throws -> FileProviderItemMetadata {
    let dto: DriveUploadResultDTO
    do {
      dto = try JSONDecoder().decode(DriveUploadResultDTO.self, from: response.body)
    } catch {
      throw FileProviderError.httpError(
        statusCode: response.statusCode,
        code: "malformed_response",
        message: "Failed to decode Drive upload result."
      )
    }
    let item = dto.toDriveItem()
    let headerETag = FileProviderItemMetadata.normalizedStrongETag(response.headerValue("ETag"))
    let effectiveETag = headerETag ?? FileProviderItemMetadata.normalizedStrongETag(item.writeETag)
    stateStore.saveWriteETags(from: [item], updatedAt: clock())
    if let effectiveETag {
      stateStore.saveWriteETag(
        effectiveETag,
        for: item.id,
        name: item.name,
        parentId: item.parentId,
        clearParentIfNil: true,
        contentSha256: item.contentSha256,
        updatedAt: clock()
      )
    }
    return FileProviderItemMetadata.fromDriveItem(
      item,
      writeEnabled: writeEnabled,
      overrideWriteETag: effectiveETag
    )
  }

  private func buildLocalFallbackMetadata(
    itemId: String,
    isFolder: Bool,
    parentId: String?,
    name: String,
    writeETag: String?,
    byteSize: Int64 = 0
  ) -> FileProviderItemMetadata {
    if isFolder {
      return FileProviderItemMetadata.fromDriveItem(
        FileProviderDriveItem(
          id: itemId,
          parentId: parentId,
          name: name,
          kind: "folder",
          sizeBytes: 0,
          modifiedAt: FileProviderDateParser.formatISO8601(clock())
        ),
        writeEnabled: true
      )
    }
    return FileProviderItemMetadata.fromDriveItem(
      FileProviderDriveItem(
        id: itemId,
        parentId: parentId,
        name: name,
        kind: "file",
        sizeBytes: byteSize,
        modifiedAt: FileProviderDateParser.formatISO8601(clock()),
        writeETag: writeETag
      ),
      writeEnabled: true,
      overrideWriteETag: writeETag
    )
  }

  private func parseAcceptedJobId(_ response: FileProviderHttpResponse) throws -> String {
    if let accepted = try? JSONDecoder().decode(DriveAcceptedJobDTO.self, from: response.body),
       !accepted.jobId.isEmpty {
      return accepted.jobId
    }
    if let location = response.headerValue("Location"),
       let lastSegment = location.split(separator: "/").last,
       !lastSegment.isEmpty {
      return String(lastSegment)
    }
    throw FileProviderError.httpError(
      statusCode: response.statusCode,
      code: "malformed_response",
      message: "202 Accepted response did not include a job_id."
    )
  }

  // MARK: - Authenticated HTTP Wrappers (Single 401 Refresh Retry)

  private func sendAuthenticated(
    context: FileProviderAuthHelper.AuthenticatedContext,
    method: String,
    apiPath: String,
    queryItems: [URLQueryItem] = [],
    extraHeaders: [String: String] = [:],
    body: Data? = nil
  ) throws -> FileProviderHttpResponse {
    guard let url = FileProviderInstanceURLResolver.resolve(
      instanceUrl: context.instanceUrl,
      apiPath: apiPath,
      queryItems: queryItems
    ) else {
      throw FileProviderError.invalidOperation("Invalid Outpost Instance URL.")
    }

    var headers = baseHeaders(accessToken: context.accessToken)
    for (k, v) in extraHeaders { headers[k] = v }

    let first = try httpClient.send(
      FileProviderHttpRequest(method: method, url: url, headers: headers, body: body)
    )
    if first.statusCode != 401 {
      return first
    }

    let refreshed = try refreshAfter401(context: context)
    var retryHeaders = baseHeaders(accessToken: refreshed.accessToken)
    for (k, v) in extraHeaders { retryHeaders[k] = v }
    let second = try httpClient.send(
      FileProviderHttpRequest(method: method, url: url, headers: retryHeaders, body: body)
    )
    if second.statusCode == 401 {
      // Token refresh succeeded (not rejected/revoked): preserve queued mutations and local
      // state while stopping the pass with `.notAuthenticated`.
      try notifyPendingDriveRevocationIfPresent()
      throw FileProviderError.notAuthenticated
    }
    return second
  }

  private func downloadAuthenticated(
    context: FileProviderAuthHelper.AuthenticatedContext,
    apiPath: String,
    extraHeaders: [String: String] = [:],
    destinationURL: URL,
    progress: Progress? = nil
  ) throws -> FileProviderDownloadResponse {
    guard let url = FileProviderInstanceURLResolver.resolve(
      instanceUrl: context.instanceUrl,
      apiPath: apiPath
    ) else {
      throw FileProviderError.invalidOperation("Invalid Outpost Instance URL.")
    }

    var headers = baseHeaders(accessToken: context.accessToken)
    for (k, v) in extraHeaders { headers[k] = v }

    let first = try httpClient.downloadToFile(
      FileProviderHttpRequest(method: "GET", url: url, headers: headers),
      destinationURL: destinationURL,
      progress: progress
    )
    if first.statusCode != 401 {
      return first
    }

    let refreshed = try refreshAfter401(context: context)
    var retryHeaders = baseHeaders(accessToken: refreshed.accessToken)
    for (k, v) in extraHeaders { retryHeaders[k] = v }
    let second = try httpClient.downloadToFile(
      FileProviderHttpRequest(method: "GET", url: url, headers: retryHeaders),
      destinationURL: destinationURL,
      progress: progress
    )
    if second.statusCode == 401 {
      try notifyPendingDriveRevocationIfPresent()
      throw FileProviderError.notAuthenticated
    }
    return second
  }

  private func uploadAuthenticated(
    context: FileProviderAuthHelper.AuthenticatedContext,
    apiPath: String,
    queryItems: [URLQueryItem],
    extraHeaders: [String: String],
    fileURL: URL,
    progress: Progress? = nil
  ) throws -> FileProviderHttpResponse {
    guard let url = FileProviderInstanceURLResolver.resolve(
      instanceUrl: context.instanceUrl,
      apiPath: apiPath,
      queryItems: queryItems
    ) else {
      throw FileProviderError.invalidOperation("Invalid Outpost Instance URL.")
    }

    var headers = baseHeaders(accessToken: context.accessToken)
    for (k, v) in extraHeaders { headers[k] = v }

    let first = try httpClient.uploadFile(
      FileProviderHttpRequest(method: "POST", url: url, headers: headers),
      fileURL: fileURL,
      progress: progress
    )
    if first.statusCode != 401 {
      return first
    }

    let refreshed = try refreshAfter401(context: context)
    var retryHeaders = baseHeaders(accessToken: refreshed.accessToken)
    for (k, v) in extraHeaders { retryHeaders[k] = v }
    let second = try httpClient.uploadFile(
      FileProviderHttpRequest(method: "POST", url: url, headers: retryHeaders),
      fileURL: fileURL,
      progress: progress
    )
    if second.statusCode == 401 {
      try notifyPendingDriveRevocationIfPresent()
      throw FileProviderError.notAuthenticated
    }
    return second
  }

  private func refreshAfter401(
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderAuthHelper.AuthenticatedContext {
    switch FileProviderAuthHelper.refreshAfterUnauthorized(
      authStore: authStore,
      staleAccessToken: context.accessToken,
      fallbackInstanceUrl: context.instanceUrl,
      userId: context.userId,
      protocolRevision: protocolRevision
    ) {
    case .ready(let refreshed):
      return refreshed
    case .unauthenticated:
      try notifyPendingDriveRevocationIfPresent()
      clearStateIfMobile()
      throw FileProviderError.notAuthenticated
    case .revoked(let action):
      routeDriveRevocation(action)
      throw FileProviderError.notAuthenticated
    case .appTooOld(let minRev, let serverVersion):
      throw FileProviderError.appTooOld(
        minProtocolRevision: minRev,
        serverVersion: serverVersion,
        message: appTooOldDefaultMessage()
      )
    case .configurationError(let message):
      throw FileProviderError.configurationError(message)
    case .transientFailure(let message):
      throw FileProviderError.serverUnreachable(message)
    }
  }

  private func baseHeaders(accessToken: String) -> [String: String] {
    [
      "Authorization": "Bearer \(accessToken)",
      "Accept": "application/json",
      profile.protocolHeaderName: String(protocolRevision),
    ]
  }

  private func mapHttpError(
    _ response: FileProviderHttpResponse,
    itemId: String? = nil
  ) -> FileProviderError {
    let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
    let code = problem?.code
    let message = problem?.bestMessage ?? ""
    let quotaCodes: Set<String> = [
      "insufficient_quota",
      "quota_exceeded",
      "storage_quota_exceeded",
      "insufficient_storage",
    ]

    if response.statusCode == 426 || code == "app_too_old" {
      let minRev = (profile == .drive)
        ? (problem?.minDriveProtocolRevision ?? problem?.minMobileProtocolRevision)
        : (problem?.minMobileProtocolRevision ?? problem?.minDriveProtocolRevision)
      return .appTooOld(
        minProtocolRevision: minRev,
        serverVersion: problem?.serverVersion,
        message: message.isEmpty ? appTooOldDefaultMessage() : message
      )
    }

    switch response.statusCode {
    case 401:
      return .notAuthenticated
    case 403:
      if code == "storage_read_only" {
        return .readOnlyServer
      }
      if let code, quotaCodes.contains(code) {
        return .insufficientQuota(message)
      }
      if profile == .drive {
        return .cannotSynchronize(reason: message.isEmpty ? "Access denied by Outpost server." : message, conflictId: nil)
      }
      return .httpError(statusCode: 403, code: code, message: message)
    case 404:
      return .noSuchItem(itemId ?? "")
    case 408, 429:
      if profile == .drive {
        return .serverUnreachable(message.isEmpty ? "Outpost server is temporarily busy (HTTP \(response.statusCode))." : message)
      }
      return .httpError(statusCode: response.statusCode, code: code, message: message)
    case 409:
      if code == "already_exists" {
        return .filenameCollision(existingName: problem?.existingName, existingItem: nil)
      }
      if profile == .drive {
        if code == "storage_job_conflict" {
          return .serverUnreachable(message.isEmpty ? "Another Drive storage operation is currently running." : message)
        }
        return .cannotSynchronize(reason: message.isEmpty ? "Item cannot be synchronized due to a server conflict." : message, conflictId: nil)
      }
      return .httpError(statusCode: 409, code: code, message: message)
    case 410:
      if code == "sync_cursor_expired" {
        return .syncAnchorExpired
      }
      return .httpError(statusCode: 410, code: code, message: message)
    case 412:
      if code == nil || code == "version_conflict" {
        return .versionConflict(currentETag: problem?.etag ?? problem?.currentETag ?? response.headerValue("ETag"))
      }
      if profile == .drive {
        return .cannotSynchronize(reason: message.isEmpty ? "Precondition failed (HTTP 412)." : message, conflictId: nil)
      }
      return .httpError(statusCode: 412, code: code, message: message)
    case 413:
      if code == "body_too_large" {
        if profile == .drive {
          return .cannotSynchronize(
            reason: message.isEmpty ? "The file exceeds the simple upload limit." : message,
            conflictId: nil
          )
        }
        return .httpError(statusCode: 413, code: code, message: message)
      }
      return .insufficientQuota(message.isEmpty ? "Your Outpost storage quota has been exceeded." : message)
    case 507:
      return .insufficientQuota(message.isEmpty ? "Your Outpost storage quota has been exceeded." : message)
    case 416:
      return .versionNoLongerAvailable(
        currentETag: problem?.etag ?? problem?.currentETag ?? response.headerValue("X-Outpost-Write-ETag") ?? response.headerValue("ETag")
      )
    case 422:
      if code == "invalid_name" {
        return .invalidName(message.isEmpty ? "Invalid filename." : message)
      }
      if profile == .drive {
        return .cannotSynchronize(reason: message.isEmpty ? "Item cannot be synchronized (HTTP 422)." : message, conflictId: nil)
      }
      return .httpError(statusCode: 422, code: code, message: message)
    case 503:
      return .serverUnreachable(message.isEmpty ? "Outpost server is temporarily unavailable." : message)
    case 500...599:
      if profile == .drive {
        return .serverUnreachable(message.isEmpty ? "Outpost server returned HTTP \(response.statusCode)." : message)
      }
      return .httpError(statusCode: response.statusCode, code: code, message: message)
    case 400...499:
      if profile == .drive {
        return .cannotSynchronize(reason: message.isEmpty ? "Item cannot be synchronized (HTTP \(response.statusCode))." : message, conflictId: nil)
      }
      return .httpError(statusCode: response.statusCode, code: code, message: message)
    default:
      return .httpError(statusCode: response.statusCode, code: code, message: message)
    }
  }

  private func isOfflineError(_ error: Error) -> Bool {
    if case FileProviderError.serverUnreachable = error {
      return true
    }
    return FileProviderInstanceURLResolver.isOfflineOrNetworkError(error)
  }

  private static func isPendingLocalId(_ id: String) -> Bool {
    id.hasPrefix(FileProviderConstants.pendingItemPrefix)
  }

  private func fileSize(at url: URL) throws -> Int64 {
    do {
      guard let num = try FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber else {
        throw FileProviderError.localIOError("Could not determine file size for \(url.lastPathComponent).")
      }
      return num.int64Value
    } catch let error as FileProviderError {
      throw error
    } catch {
      throw FileProviderError.localIOError(error.localizedDescription)
    }
  }

  private func percentEncodePathSegment(_ segment: String) -> String {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "/?#")
    return segment.addingPercentEncoding(withAllowedCharacters: allowed) ?? segment
  }
}
