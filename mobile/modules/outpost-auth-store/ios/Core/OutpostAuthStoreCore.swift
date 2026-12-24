import Foundation

public final class OutpostAuthStoreCore: @unchecked Sendable {
  private static let definitiveOAuthErrors: Set<String> = [
    "invalid_grant",
    "invalid_client",
    "invalid_scope",
    "unauthorized_client",
  ]

  public let profile: OutpostClientProfile
  public let lock: AuthLock
  public let credentialStorage: CredentialStorage
  public let signInMarkerStorage: SignInMarkerStorage
  public let installMarkerStorage: InstallMarkerStorage
  public let sharedMetadataStorage: SharedMetadataStorage
  public let pendingRevocationStorage: PendingRevocationMarkerStorage
  public let httpClient: AuthHttpClient
  public let backgroundActivityGuard: BackgroundActivityGuard
  public let appGroupProbeResult: AppGroupAccessProbeResult?
  private let clock: @Sendable () -> Date
  private let generateAttemptId: @Sendable () -> String
  private let onBeforeRefreshRequest: (@Sendable (AuthCredentialRecord) -> Void)?

  public init(
    profile: OutpostClientProfile = .mobile,
    lock: AuthLock,
    credentialStorage: CredentialStorage,
    signInMarkerStorage: SignInMarkerStorage,
    installMarkerStorage: InstallMarkerStorage,
    sharedMetadataStorage: SharedMetadataStorage = NoOpSharedMetadataStorage(),
    pendingRevocationStorage: PendingRevocationMarkerStorage? = nil,
    httpClient: AuthHttpClient? = nil,
    sessionFactory: OutpostURLSessionFactoring = OutpostURLSessionFactory(),
    backgroundActivityGuard: BackgroundActivityGuard = ProcessInfoExpiringActivityGuard(),
    appGroupDirectoryURL: URL? = nil,
    appGroupProbeResult: AppGroupAccessProbeResult? = nil,
    clock: @escaping @Sendable () -> Date = { Date() },
    generateAttemptId: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() },
    onBeforeRefreshRequest: (@Sendable (AuthCredentialRecord) -> Void)? = nil
  ) {
    self.profile = profile
    self.lock = lock
    self.credentialStorage = credentialStorage
    self.signInMarkerStorage = signInMarkerStorage
    self.installMarkerStorage = installMarkerStorage
    self.sharedMetadataStorage = sharedMetadataStorage
    if let pendingRevocationStorage {
      self.pendingRevocationStorage = pendingRevocationStorage
    } else if let dir = appGroupDirectoryURL {
      self.pendingRevocationStorage = FilePendingRevocationMarkerStorage(directoryURL: dir)
    } else if let fileLock = lock as? AppGroupFileLock {
      self.pendingRevocationStorage = FilePendingRevocationMarkerStorage(
        directoryURL: fileLock.lockFileURL.deletingLastPathComponent()
      )
    } else {
      self.pendingRevocationStorage = NoOpPendingRevocationMarkerStorage()
    }
    self.httpClient = httpClient ?? URLSessionAuthHttpClient(sessionFactory: sessionFactory)
    self.backgroundActivityGuard = backgroundActivityGuard
    if let explicitProbe = appGroupProbeResult {
      self.appGroupProbeResult = explicitProbe
    } else if profile == .drive {
      if let dir = appGroupDirectoryURL {
        self.appGroupProbeResult = OutpostAppGroupProbe.probe(directoryURL: dir)
      } else if let fileLock = lock as? AppGroupFileLock {
        self.appGroupProbeResult = OutpostAppGroupProbe.probe(
          directoryURL: fileLock.lockFileURL.deletingLastPathComponent()
        )
      } else {
        self.appGroupProbeResult = nil
      }
    } else {
      self.appGroupProbeResult = nil
    }
    self.clock = clock
    self.generateAttemptId = generateAttemptId
    self.onBeforeRefreshRequest = onBeforeRefreshRequest
  }

  /// Creates the production/dev store configured from Info.plist keys injected
  /// by `with-outpost-identity.js` (`OutpostAppGroup`, `OutpostKeychainAccessGroup`)
  /// or macOS Outpost Drive bundle keys (`OutpostAppGroup` / `NSExtensionFileProviderDocumentGroup`).
  public static func fromBundle(
    _ bundle: Bundle = .main,
    fileManager: FileManager = .default,
    profile: OutpostClientProfile = .mobile,
    sessionFactory: OutpostURLSessionFactoring = OutpostURLSessionFactory()
  ) -> OutpostAuthStoreCore {
    let appGroup = OutpostAppGroupProbe.resolveAppGroupIdentifier(in: bundle, profile: profile)
    let keychainAccessGroup = bundle.object(forInfoDictionaryKey: "OutpostKeychainAccessGroup") as? String

    let appSupportBase =
      fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ??
      fileManager.temporaryDirectory
    let privateDir = appSupportBase.appendingPathComponent("outpost-auth-store", isDirectory: true)

    let sharedContainerBase: URL
    let sharedContainerDir: URL
    if let appGroup,
       let groupURL = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroup) {
      sharedContainerBase = groupURL
      sharedContainerDir = groupURL.appendingPathComponent("outpost-auth-store", isDirectory: true)
    } else {
      sharedContainerBase = appSupportBase
      sharedContainerDir = privateDir
    }
    let sharedMetadataDir = sharedContainerBase.appendingPathComponent(
      FileSharedMetadataStorage.directoryName,
      isDirectory: true
    )
    let shareHandoffDir = sharedContainerBase.appendingPathComponent(
      FileSharedMetadataStorage.shareHandoffDirectoryName,
      isDirectory: true
    )

    let startupProbe: AppGroupAccessProbeResult? = (profile == .drive)
      ? OutpostAppGroupProbe.probe(appGroupIdentifier: appGroup, fileManager: fileManager)
      : nil

    return OutpostAuthStoreCore(
      profile: profile,
      lock: AppGroupFileLock(directoryURL: sharedContainerDir),
      credentialStorage: KeychainCredentialStorage(
        accessGroup: keychainAccessGroup,
        profile: profile
      ),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: sharedContainerDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: privateDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: sharedMetadataDir,
        shareHandoffDirectoryURL: shareHandoffDir
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: sharedContainerDir),
      sessionFactory: sessionFactory,
      appGroupDirectoryURL: sharedContainerDir,
      appGroupProbeResult: startupProbe
    )
  }

  /// Verifies that the startup App Group read/write probe succeeded, throwing an
  /// actionable `AuthStoreError.appGroupUnavailable` when unconfigured or unwritable.
  @discardableResult
  public func verifyAppGroupAccess() throws -> AppGroupAccessProbeResult {
    guard let probe = appGroupProbeResult else {
      throw AuthStoreError.appGroupUnavailable(
        code: "app_group_not_probed",
        message: "App Group startup read/write probe has not been configured for this store."
      )
    }
    guard probe.ok else {
      throw AuthStoreError.appGroupUnavailable(
        code: probe.code ?? "app_group_io_failed",
        message: probe.message
      )
    }
    return probe
  }

  private func failedDriveAppGroupProbe() -> AppGroupAccessProbeResult? {
    guard profile == .drive, let probe = appGroupProbeResult, !probe.ok else {
      return nil
    }
    return probe
  }

  public func readCredentials() -> CredentialReadResult {
    if let failed = failedDriveAppGroupProbe() {
      return .configurationError(
        code: failed.code ?? "app_group_io_failed",
        message: failed.message
      )
    }
    do {
      return try lock.withLock {
        credentialStorage.read()
      }
    } catch {
      // Lock file creation/open can fail transiently before first unlock after reboot;
      // report temporarilyUnavailable so callers never wipe credentials on a lock error.
      return .temporarilyUnavailable(code: "lock_failed", message: error.localizedDescription)
    }
  }

  public func saveCredentials(_ record: AuthCredentialRecord, userId: String? = nil) throws {
    guard record.isValid else {
      throw AuthStoreError.invalidRecord
    }
    if let failed = failedDriveAppGroupProbe() {
      throw AuthStoreError.appGroupUnavailable(
        code: failed.code ?? "app_group_io_failed",
        message: failed.message
      )
    }
    try lock.withLock {
      if profile == .drive {
        switch pendingRevocationStorage.readStatus() {
        case .none:
          break
        case .present(let pending):
          throw AuthStoreError.pendingRevocationUnprocessed(action: pending.action)
        case .corrupted(let detail):
          throw AuthStoreError.pendingRevocationCorrupted(detail)
        }
      }
      try credentialStorage.save(record)
      let existing = signInMarkerStorage.read()
      let resolvedUserId: String?
      if let userId, !userId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        resolvedUserId = userId.trimmingCharacters(in: .whitespacesAndNewlines)
      } else if existing.signedIn,
                existing.instanceUrl == record.instanceUrl,
                existing.familyId == record.familyId {
        resolvedUserId = existing.userId
      } else {
        resolvedUserId = nil
      }
      try signInMarkerStorage.write(
        SignInMarker(
          signedIn: true,
          instanceUrl: record.instanceUrl,
          familyId: record.familyId,
          userId: resolvedUserId,
          updatedAt: Self.formatISO8601(clock())
        )
      )
    }
  }

  /// Updates the optional `user_id` field on an already-signed-in marker.
  /// Safe no-op when signed out so metadata updates never mark a device signed in.
  public func updateSignInMarkerUserId(_ userId: String?) throws {
    try lock.withLock {
      guard case .ok(let record) = credentialStorage.read() else {
        return
      }
      let existing = signInMarkerStorage.read()
      let trimmed = userId?.trimmingCharacters(in: .whitespacesAndNewlines)
      let normalizedUserId = (trimmed?.isEmpty == false) ? trimmed : nil
      if existing.signedIn,
         existing.instanceUrl == record.instanceUrl,
         existing.familyId == record.familyId,
         existing.userId == normalizedUserId {
        return
      }
      try signInMarkerStorage.write(
        SignInMarker(
          signedIn: true,
          instanceUrl: record.instanceUrl,
          familyId: record.familyId,
          userId: normalizedUserId,
          updatedAt: Self.formatISO8601(clock())
        )
      )
    }
  }

  public func clearCredentials() throws {
    try lock.withLock {
      var firstError: Error?
      do {
        try credentialStorage.clear()
      } catch {
        firstError = error
      }
      do {
        try signInMarkerStorage.clear()
      } catch {
        if firstError == nil {
          firstError = error
        }
      }
      do {
        try sharedMetadataStorage.clearAll()
      } catch {
        if firstError == nil {
          firstError = error
        }
      }
      if let firstError {
        throw firstError
      }
    }
  }

  public func getSignInMarker() -> SignInMarker {
    (try? lock.withLock { signInMarkerStorage.read() }) ?? .signedOut
  }

  public func getPendingRevocationMarker() -> PendingRevocationMarker? {
    if case .present(let marker) = readPendingRevocationMarkerStatus() {
      return marker
    }
    return nil
  }

  /// Reads the pending revocation marker while distinguishing missing from corrupted or
  /// lock-failed states so callers never silently skip a pending `wipe`.
  public func readPendingRevocationMarkerStatus() -> PendingRevocationMarkerReadResult {
    if let failed = failedDriveAppGroupProbe() {
      return .corrupted(failed.message)
    }
    do {
      return try lock.withLock {
        pendingRevocationStorage.readStatus()
      }
    } catch {
      return .corrupted("Unable to acquire auth lock to read pending revocation marker: \(error.localizedDescription)")
    }
  }

  public func setPendingRevocationMarker(_ marker: PendingRevocationMarker) throws {
    try lock.withLock {
      try pendingRevocationStorage.write(marker)
    }
  }

  public func clearPendingRevocationMarker() throws {
    try lock.withLock {
      try pendingRevocationStorage.clear()
    }
  }

  public func getSharedCapabilities() -> SharedCapabilitiesMetadata? {
    sharedMetadataStorage.readCapabilities()
  }

  public func setSharedCapabilities(_ metadata: SharedCapabilitiesMetadata) throws {
    try sharedMetadataStorage.writeCapabilities(metadata)
  }

  public func getSharedAppLock() -> SharedAppLockMetadata {
    sharedMetadataStorage.readAppLock()
  }

  public func setSharedAppLock(_ metadata: SharedAppLockMetadata) throws {
    try sharedMetadataStorage.writeAppLock(metadata)
  }

  public func getSharedDriveFolderSnapshot() -> SharedDriveFolderSnapshot? {
    sharedMetadataStorage.readDriveFolderSnapshot()
  }

  public func setSharedDriveFolderSnapshot(_ snapshot: SharedDriveFolderSnapshot) throws {
    try sharedMetadataStorage.writeDriveFolderSnapshot(snapshot)
  }

  public func clearSharedMetadata() throws {
    try sharedMetadataStorage.clearAll()
  }

  public func clearShareHandoff() throws {
    try sharedMetadataStorage.clearShareHandoff()
  }

  public func hasInstallMarker() -> Bool {
    installMarkerStorage.exists()
  }

  public func writeInstallMarker() throws {
    try installMarkerStorage.write()
  }

  public func refresh(options: RefreshOptions = RefreshOptions()) -> RefreshResult {
    if let failed = failedDriveAppGroupProbe() {
      return .configurationError(
        code: failed.code ?? "app_group_io_failed",
        message: failed.message
      )
    }
    return backgroundActivityGuard.perform(reason: "com.tumbleweedlabs.outpost.auth-refresh") { cancelToken in
      if cancelToken.isCancelled {
        return .transientError(
          message: "Token refresh cancelled before acquiring lock due to app suspension",
          httpStatus: nil,
          errorCode: "background_expired"
        )
      }
      do {
        return try self.lock.withLock(timeout: options.lockTimeoutSeconds) {
          self.performLockedRefresh(options: options, cancelToken: cancelToken)
        }
      } catch AuthStoreError.lockTimedOut {
        return .transientError(
          message: "Another Outpost process is refreshing the sign-in; skipped this refresh.",
          httpStatus: nil,
          errorCode: "lock_timeout"
        )
      } catch {
        return .transientError(
          message: "Failed to acquire refresh lock: \(error.localizedDescription)",
          httpStatus: nil,
          errorCode: "lock_failed"
        )
      }
    }
  }

  private func performLockedRefresh(
    options: RefreshOptions,
    cancelToken: RefreshCancelToken
  ) -> RefreshResult {
    if cancelToken.isCancelled {
      return .transientError(
        message: "Token refresh cancelled due to app suspension",
        httpStatus: nil,
        errorCode: "background_expired"
      )
    }
    let readResult = credentialStorage.read()
    let record: AuthCredentialRecord
    switch readResult {
    case .empty:
      if profile == .drive {
        switch pendingRevocationStorage.readStatus() {
        case .none:
          return .noCredentials
        case .present(let pending):
          return .revoked(action: pending.action)
        case .corrupted(let detail):
          return .configurationError(code: "pending_revocation_corrupted", message: detail)
        }
      }
      return .noCredentials
    case .temporarilyUnavailable(let code, let message):
      return .transientError(
        message: message,
        httpStatus: nil,
        errorCode: code
      )
    case .unreadable(let code, let message):
      return .terminalRejected(
        reason: .unreadableCredentials,
        errorCode: code,
        message: message
      )
    case .configurationError(let code, let message):
      return .configurationError(code: code, message: message)
    case .ok(let stored):
      record = stored
    }

    let now = clock()
    let trimmedPending = record.pendingAttemptId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasPendingAttempt = !(trimmedPending?.isEmpty ?? true)

    let tokenChangedSinceCallerFailed: Bool
    if let stale = options.staleAccessToken, !stale.isEmpty {
      tokenChangedSinceCallerFailed = record.accessToken != stale
    } else {
      tokenChangedSinceCallerFailed = false
    }

    let currentAccessValid =
      !record.accessToken.isEmpty &&
      Self.isTokenStillValid(
        accessExpiresAt: record.accessExpiresAt,
        now: now,
        leewaySeconds: options.leewaySeconds
      )

    if !hasPendingAttempt && currentAccessValid && (tokenChangedSinceCallerFailed || !options.force) {
      return .ok(
        accessToken: record.accessToken,
        accessExpiresAt: record.accessExpiresAt,
        familyId: record.familyId
      )
    }

    guard let tokenURL = Self.resolveTokenEndpointURL(instanceUrl: record.instanceUrl) else {
      return .transientError(
        message: "Stored instance URL is not a valid HTTPS origin",
        httpStatus: nil,
        errorCode: "invalid_instance_url"
      )
    }

    // Persist pending_attempt_id BEFORE sending the HTTP request so a kill or
    // lost response can be retried with the exact same attempt_id for up to 72h.
    let attemptId: String
    let activeRecord: AuthCredentialRecord
    if let existing = trimmedPending, !existing.isEmpty {
      attemptId = existing
      activeRecord = record
    } else {
      attemptId = generateAttemptId()
      activeRecord = record.withPendingAttemptId(attemptId)
      do {
        try credentialStorage.save(activeRecord)
      } catch AuthStoreError.keychainMissingEntitlement(let accessGroup) {
        return .configurationError(
          code: "keychain_missing_entitlement",
          message: AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup).localizedDescription
        )
      } catch {
        return .transientError(
          message: "Unable to persist pending_attempt_id before refresh: \(error.localizedDescription)",
          httpStatus: nil,
          errorCode: "keychain_write_failed"
        )
      }
    }

    onBeforeRefreshRequest?(activeRecord)

    let resolvedClientId = (profile == .drive) ? profile.clientId : activeRecord.clientId
    var formFields: [(String, String)] = [
      ("grant_type", "refresh_token"),
      ("client_id", resolvedClientId),
      ("refresh_token", activeRecord.refreshToken),
      ("attempt_id", attemptId),
    ]
    if let protoFormField = profile.protocolFormFieldName {
      formFields.append((protoFormField, String(options.protocolRevision)))
    }
    if let deviceName = options.deviceName, !deviceName.isEmpty {
      formFields.append(("device_name", deviceName))
    }
    let resolvedDevicePlatform: String?
    if let explicit = options.devicePlatform?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
      resolvedDevicePlatform = explicit
    } else if profile == .drive {
      resolvedDevicePlatform = profile.defaultDevicePlatform
    } else {
      resolvedDevicePlatform = nil
    }
    if let resolvedDevicePlatform {
      formFields.append(("device_platform", resolvedDevicePlatform))
    }
    if let appVersion = options.appVersion, !appVersion.isEmpty {
      formFields.append(("app_version", appVersion))
    }

    let requestStartedAt = clock()
    let response: AuthHttpResponse
    do {
      response = try httpClient.postForm(
        url: tokenURL,
        headers: [profile.protocolHeaderName: String(options.protocolRevision)],
        formFields: formFields,
        cancelToken: cancelToken
      )
    } catch {
      return .transientError(
        message: error.localizedDescription,
        httpStatus: nil,
        errorCode: cancelToken.isCancelled ? "background_expired" : "network_error"
      )
    }

    let json = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
    let errorField = (json?["error"] as? String) ?? (json?["code"] as? String)

    // 1. app_too_old: preserve credentials, pending_attempt_id, and sign-in marker untouched.
    if response.statusCode == 426 || errorField == "app_too_old" {
      let minRevKey = profile.minProtocolRevisionJSONKey
      let minRev: Int?
      if let intVal = json?[minRevKey] as? Int {
        minRev = intVal
      } else if let numVal = json?[minRevKey] as? NSNumber {
        minRev = numVal.intValue
      } else {
        minRev = nil
      }
      let serverVersion = json?["server_version"] as? String
      return .appTooOld(minMobileProtocolRevision: minRev, serverVersion: serverVersion)
    }

    // 2. Success: store new tokens and clear pending_attempt_id atomically.
    if (200...299).contains(response.statusCode) {
      let accessToken = (json?["access_token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let refreshToken = (json?["refresh_token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let expiresIn: Double?
      if let d = json?["expires_in"] as? Double, d.isFinite, d > 0 {
        expiresIn = d
      } else if let i = json?["expires_in"] as? Int, i > 0 {
        expiresIn = Double(i)
      } else if let n = json?["expires_in"] as? NSNumber, n.doubleValue.isFinite, n.doubleValue > 0 {
        expiresIn = n.doubleValue
      } else {
        expiresIn = nil
      }

      guard !accessToken.isEmpty, !refreshToken.isEmpty, let expiresIn else {
        return .transientError(
          message: "Malformed token response from Instance",
          httpStatus: response.statusCode,
          errorCode: "malformed_response"
        )
      }

      let returnedFamilyId = (json?["family_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      let familyId = (returnedFamilyId?.isEmpty == false) ? returnedFamilyId! : activeRecord.familyId
      let accessExpiresAt = Self.formatISO8601(requestStartedAt.addingTimeInterval(expiresIn))

      let updatedRecord = AuthCredentialRecord(
        instanceUrl: activeRecord.instanceUrl,
        clientId: activeRecord.clientId,
        familyId: familyId,
        refreshToken: refreshToken,
        accessToken: accessToken,
        accessExpiresAt: accessExpiresAt,
        pendingAttemptId: nil
      )

      do {
        try credentialStorage.save(updatedRecord)
        let existingMarker = signInMarkerStorage.read()
        let preservedUserId =
          (existingMarker.signedIn &&
            existingMarker.instanceUrl == updatedRecord.instanceUrl &&
            existingMarker.familyId == familyId)
          ? existingMarker.userId
          : nil
        try? signInMarkerStorage.write(
          SignInMarker(
            signedIn: true,
            instanceUrl: updatedRecord.instanceUrl,
            familyId: familyId,
            userId: preservedUserId,
            updatedAt: Self.formatISO8601(clock())
          )
        )
      } catch AuthStoreError.keychainMissingEntitlement(let accessGroup) {
        return .configurationError(
          code: "keychain_missing_entitlement",
          message: AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup).localizedDescription
        )
      } catch {
        return .transientError(
          message: "Failed to persist refreshed tokens: \(error.localizedDescription)",
          httpStatus: response.statusCode,
          errorCode: "keychain_write_failed"
        )
      }

      return .ok(
        accessToken: accessToken,
        accessExpiresAt: accessExpiresAt,
        familyId: familyId
      )
    }

    // 3. Definitive OAuth rejection:
    //    - In `.drive` mode on `400` definitive OAuth errors, parse `revocation_action`
    //      ("wipe" | "lock", defaulting safely to "lock" on absent/unknown or non-`invalid_grant`
    //      definitive errors), never downgrade an existing unprocessed `.wipe` marker, durably
    //      write the pending revocation marker to the App Group container BEFORE clearing
    //      Keychain credentials, and return `.revoked(action:)`.
    //    - In `.mobile` mode, clear credentials and return `.terminalRejected`.
    if response.statusCode == 400, let errorField, Self.definitiveOAuthErrors.contains(errorField) {
      let description = (json?["error_description"] as? String) ?? "Refresh token rejected (\(errorField))"

      if profile == .drive {
        var action: DriveRevocationAction = (errorField == "invalid_grant")
          ? DriveRevocationAction.parse(json?["revocation_action"] as? String)
          : .lock
        if case .present(let existing) = pendingRevocationStorage.readStatus(),
           existing.action == .wipe {
          action = .wipe
        }
        let existingMarker = signInMarkerStorage.read()
        let preservedUserId =
          (existingMarker.signedIn &&
            existingMarker.instanceUrl == activeRecord.instanceUrl &&
            existingMarker.familyId == activeRecord.familyId)
          ? existingMarker.userId
          : nil
        let pendingMarker = PendingRevocationMarker(
          action: action,
          instanceUrl: activeRecord.instanceUrl,
          familyId: activeRecord.familyId,
          userId: preservedUserId,
          errorCode: errorField,
          message: description,
          recordedAt: Self.formatISO8601(clock())
        )
        do {
          try pendingRevocationStorage.write(pendingMarker)
        } catch {
          return .transientError(
            message: "Failed to persist pending revocation marker before clearing credentials: \(error.localizedDescription)",
            httpStatus: response.statusCode,
            errorCode: "revocation_marker_write_failed"
          )
        }
        do {
          try credentialStorage.clear()
        } catch AuthStoreError.keychainMissingEntitlement(let accessGroup) {
          try? signInMarkerStorage.clear()
          try? sharedMetadataStorage.clearAll()
          return .configurationError(
            code: "keychain_missing_entitlement",
            message: AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup).localizedDescription
          )
        } catch {
          // Marker is already durably written on disk; still clear non-Keychain shared markers
          // and surface the revocation so teardown proceeds.
        }
        try? signInMarkerStorage.clear()
        try? sharedMetadataStorage.clearAll()
        return .revoked(action: action)
      }

      try? credentialStorage.clear()
      try? signInMarkerStorage.clear()
      try? sharedMetadataStorage.clearAll()
      return .terminalRejected(
        reason: .refreshRejected,
        errorCode: errorField,
        message: description
      )
    }

    // 4. Transient error: preserve credentials and pending_attempt_id.
    let description =
      (json?["error_description"] as? String) ??
      "Token refresh failed with HTTP \(response.statusCode)"
    return .transientError(
      message: description,
      httpStatus: response.statusCode,
      errorCode: errorField
    )
  }

  /// Normalizes a hostname for comparison across Darwin/Foundation versions:
  /// trims whitespace, strips surrounding IPv6 literal brackets (`[::1]` -> `::1`),
  /// and lowercases.
  public static func normalizeHost(_ rawHost: String) -> String {
    var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
    if host.hasPrefix("[") && host.hasSuffix("]") && host.count >= 2 {
      host = String(host.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return host.lowercased()
  }

  /// True for ADR-0002 loopback hosts (`localhost`, `*.localhost`, `127.0.0.1`, `::1` / `[::1]`).
  public static func isLoopbackHost(_ rawHost: String) -> Bool {
    let host = normalizeHost(rawHost)
    return host == "localhost" || host.hasSuffix(".localhost") || host == "127.0.0.1" || host == "::1"
  }

  /// Validates and canonicalizes an Outpost Instance origin per ADR-0002:
  /// HTTPS for any host, or plain HTTP strictly for loopback hosts (including IPv6 `[::1]`),
  /// with no embedded credentials, default ports stripped, and IPv6 literals bracketed cleanly.
  public static func normalizeOrigin(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let components = URLComponents(string: trimmed),
          components.user == nil,
          components.password == nil,
          let scheme = components.scheme?.lowercased(),
          let rawHost = components.encodedHost ?? components.host,
          !rawHost.isEmpty else {
      return nil
    }
    // Reject percent-encoded hosts (e.g. `user%40evil.com`) that could re-parse as a
    // different authority, while preserving valid IDN punycode hosts (`xn--...`) from
    // `URLComponents.encodedHost`.
    if rawHost.contains("%") {
      return nil
    }
    let normalizedHost = normalizeHost(rawHost)
    guard !normalizedHost.isEmpty,
          !normalizedHost.contains("@"),
          !normalizedHost.contains("/"),
          !normalizedHost.contains("?"),
          !normalizedHost.contains("#") else {
      return nil
    }
    guard scheme == "https" || (scheme == "http" && isLoopbackHost(normalizedHost)) else {
      return nil
    }
    let port: Int?
    if (scheme == "https" && components.port == 443) || (scheme == "http" && components.port == 80) {
      port = nil
    } else {
      port = components.port
    }
    let formattedHost = normalizedHost.contains(":") ? "[\(normalizedHost)]" : normalizedHost
    let portSuffix = port.map { ":\($0)" } ?? ""
    let origin = "\(scheme)://\(formattedHost)\(portSuffix)"
    guard let reparsed = URLComponents(string: origin),
          reparsed.url != nil,
          reparsed.user == nil,
          reparsed.password == nil,
          reparsed.scheme?.lowercased() == scheme,
          let reparsedHost = reparsed.encodedHost ?? reparsed.host,
          normalizeHost(reparsedHost) == normalizedHost,
          reparsed.port == port,
          reparsed.path.isEmpty else {
      return nil
    }
    return origin
  }

  public static func resolveTokenEndpointURL(instanceUrl: String) -> URL? {
    let trimmed = instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let normalizedOrigin = normalizeOrigin(trimmed),
          let rawComponents = URLComponents(string: trimmed),
          var normalized = URLComponents(string: normalizedOrigin) else {
      return nil
    }
    normalized.query = nil
    normalized.fragment = nil
    let basePath = rawComponents.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    normalized.path = basePath.isEmpty ? "/api/v1/oauth/token" : "/\(basePath)/api/v1/oauth/token"
    return normalized.url
  }

  public static func parseISO8601(_ value: String) -> Date? {
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: value) {
      return date
    }
    let whole = ISO8601DateFormatter()
    whole.formatOptions = [.withInternetDateTime]
    return whole.date(from: value)
  }

  public static func formatISO8601(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    return formatter.string(from: date)
  }

  private static func isTokenStillValid(
    accessExpiresAt: String,
    now: Date,
    leewaySeconds: TimeInterval
  ) -> Bool {
    guard let expiresAt = parseISO8601(accessExpiresAt) else {
      return false
    }
    return expiresAt.timeIntervalSince(now) > leewaySeconds
  }
}
