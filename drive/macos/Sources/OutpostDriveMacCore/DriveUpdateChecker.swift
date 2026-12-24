import Foundation
import OutpostAuthStoreCore

// MARK: - SemVer 2.0.0 Parsing & Comparison (Wave 1 Parity)

public enum DrivePrereleaseIdentifier: Codable, Comparable, Equatable, Sendable {
  case numeric(UInt64)
  case alphanumeric(String)

  public static func < (lhs: DrivePrereleaseIdentifier, rhs: DrivePrereleaseIdentifier) -> Bool {
    switch (lhs, rhs) {
    case (.numeric(let a), .numeric(let b)):
      return a < b
    case (.numeric, .alphanumeric):
      return true
    case (.alphanumeric, .numeric):
      return false
    case (.alphanumeric(let a), .alphanumeric(let b)):
      return a < b
    }
  }
}

/// Strict SemVer 2.0.0 version for Outpost Drive (`drive-vX.Y.Z` release tags and
/// local app versions). Build metadata is preserved for display and ignored in precedence.
public struct DriveSemanticVersion: Codable, Comparable, Equatable, Sendable, CustomStringConvertible {
  public static let driveReleaseTagPrefix = "drive-v"

  public let major: UInt64
  public let minor: UInt64
  public let patch: UInt64
  public let prerelease: [DrivePrereleaseIdentifier]
  public let buildMetadata: String?

  public init(
    major: UInt64,
    minor: UInt64,
    patch: UInt64,
    prerelease: [DrivePrereleaseIdentifier] = [],
    buildMetadata: String? = nil
  ) {
    self.major = major
    self.minor = minor
    self.patch = patch
    self.prerelease = prerelease
    self.buildMetadata = buildMetadata
  }

  public var isPrerelease: Bool {
    !prerelease.isEmpty
  }

  public var releaseTag: String {
    "\(Self.driveReleaseTagPrefix)\(description)"
  }

  public var description: String {
    var out = "\(major).\(minor).\(patch)"
    if !prerelease.isEmpty {
      let parts = prerelease.map { ident -> String in
        switch ident {
        case .numeric(let n): return String(n)
        case .alphanumeric(let s): return s
        }
      }
      out += "-\(parts.joined(separator: "."))"
    }
    if let buildMetadata, !buildMetadata.isEmpty {
      out += "+\(buildMetadata)"
    }
    return out
  }

  public static func == (lhs: DriveSemanticVersion, rhs: DriveSemanticVersion) -> Bool {
    lhs.major == rhs.major &&
      lhs.minor == rhs.minor &&
      lhs.patch == rhs.patch &&
      lhs.prerelease == rhs.prerelease
  }

  public static func < (lhs: DriveSemanticVersion, rhs: DriveSemanticVersion) -> Bool {
    if lhs.major != rhs.major { return lhs.major < rhs.major }
    if lhs.minor != rhs.minor { return lhs.minor < rhs.minor }
    if lhs.patch != rhs.patch { return lhs.patch < rhs.patch }

    switch (lhs.prerelease.isEmpty, rhs.prerelease.isEmpty) {
    case (true, true):
      return false
    case (true, false):
      // Normal release has higher precedence than a prerelease.
      return false
    case (false, true):
      return true
    case (false, false):
      let minCount = min(lhs.prerelease.count, rhs.prerelease.count)
      for idx in 0..<minCount {
        if lhs.prerelease[idx] != rhs.prerelease[idx] {
          return lhs.prerelease[idx] < rhs.prerelease[idx]
        }
      }
      return lhs.prerelease.count < rhs.prerelease.count
    }
  }

  /// Parses a GitHub release tag strictly prefixed with `"drive-v"` (ignoring server `v*`
  /// and mobile `mobile-v*` monorepo tags).
  public static func parseReleaseTag(_ tag: String) -> DriveSemanticVersion? {
    let trimmed = tag.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix(driveReleaseTagPrefix) else { return nil }
    let rest = String(trimmed.dropFirst(driveReleaseTagPrefix.count))
    return parseCore(rest)
  }

  /// Parses a local app version (`"0.1.0"`, `"v0.1.0"`, or `"drive-v0.1.0"`).
  public static func parseAppVersion(_ raw: String) -> DriveSemanticVersion? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let rest: String
    if trimmed.hasPrefix(driveReleaseTagPrefix) {
      rest = String(trimmed.dropFirst(driveReleaseTagPrefix.count))
    } else if trimmed.hasPrefix("v") {
      rest = String(trimmed.dropFirst())
    } else {
      rest = trimmed
    }
    return parseCore(rest)
  }

  private static func parseCore(_ raw: String) -> DriveSemanticVersion? {
    let withoutBuild: String
    let buildMetadata: String?
    if let plusIdx = raw.firstIndex(of: "+") {
      let left = String(raw[..<plusIdx])
      let build = String(raw[raw.index(after: plusIdx)...])
      guard isValidBuildMetadata(build) else { return nil }
      withoutBuild = left
      buildMetadata = build
    } else {
      withoutBuild = raw
      buildMetadata = nil
    }

    let core: String
    let prereleaseStr: String?
    if let dashIdx = withoutBuild.firstIndex(of: "-") {
      core = String(withoutBuild[..<dashIdx])
      prereleaseStr = String(withoutBuild[withoutBuild.index(after: dashIdx)...])
    } else {
      core = withoutBuild
      prereleaseStr = nil
    }

    let coreParts = core.split(separator: ".", omittingEmptySubsequences: false)
    guard coreParts.count == 3,
          let major = parseSemVerNumeric(String(coreParts[0])),
          let minor = parseSemVerNumeric(String(coreParts[1])),
          let patch = parseSemVerNumeric(String(coreParts[2])) else {
      return nil
    }

    var prerelease: [DrivePrereleaseIdentifier] = []
    if let prereleaseStr {
      guard !prereleaseStr.isEmpty else { return nil }
      for segSub in prereleaseStr.split(separator: ".", omittingEmptySubsequences: false) {
        let seg = String(segSub)
        guard !seg.isEmpty, seg.utf8.allSatisfy({ isIdentByte($0) }) else { return nil }
        if seg.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) {
          guard let num = parseSemVerNumeric(seg) else { return nil }
          prerelease.append(.numeric(num))
        } else {
          prerelease.append(.alphanumeric(seg))
        }
      }
    }

    return DriveSemanticVersion(
      major: major,
      minor: minor,
      patch: patch,
      prerelease: prerelease,
      buildMetadata: buildMetadata
    )
  }

  private static func parseSemVerNumeric(_ str: String) -> UInt64? {
    guard !str.isEmpty, str.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return nil }
    if str.count > 1 && str.first == "0" { return nil }
    return UInt64(str)
  }

  private static func isValidBuildMetadata(_ raw: String) -> Bool {
    guard !raw.isEmpty else { return false }
    return raw.split(separator: ".", omittingEmptySubsequences: false).allSatisfy { seg in
      !seg.isEmpty && seg.utf8.allSatisfy { isIdentByte($0) }
    }
  }

  private static func isIdentByte(_ b: UInt8) -> Bool {
    (b >= 0x30 && b <= 0x39) ||
      (b >= 0x41 && b <= 0x5A) ||
      (b >= 0x61 && b <= 0x7A) ||
      b == 0x2D
  }
}

// MARK: - Update Check State & Status Models

public enum DriveUpdateCheckGate: String, Codable, Equatable, Sendable {
  case allowed
  case disabledByUser = "disabled_by_user"
  case skippedSignedOut = "skipped_signed_out"
  case skippedCapabilitiesUnknown = "skipped_capabilities_unknown"
  case disabledByInstance = "disabled_by_instance"
}

public enum DriveUpdateStatusKind: String, Codable, Equatable, Sendable {
  case upToDate = "up_to_date"
  case updateAvailable = "update_available"
  case disabledByUser = "disabled_by_user"
  case disabledByInstance = "disabled_by_instance"
  case skippedSignedOut = "skipped_signed_out"
  case skippedCapabilitiesUnknown = "skipped_capabilities_unknown"
  case notCheckedYet = "not_checked_yet"
  case rateLimited = "rate_limited"
  case checkFailed = "check_failed"
}

public struct DriveUpdateStatus: Codable, Equatable, Sendable {
  public let state: DriveUpdateStatusKind
  public let currentVersion: String
  public let latestVersion: String?
  public let releaseTag: String?
  public let releaseUrl: String?
  public let publishedAt: String?
  public let lastCheckedAt: String?
  public let nextCheckAfter: String?
  public let checkEnabledLocally: Bool
  public let allowedByInstance: Bool?
  public let noticeHeadline: String?
  public let noticeDetail: String?
  public let lastError: String?

  public enum CodingKeys: String, CodingKey {
    case state
    case currentVersion = "current_version"
    case latestVersion = "latest_version"
    case releaseTag = "release_tag"
    case releaseUrl = "release_url"
    case publishedAt = "published_at"
    case lastCheckedAt = "last_checked_at"
    case nextCheckAfter = "next_check_after"
    case checkEnabledLocally = "check_enabled_locally"
    case allowedByInstance = "allowed_by_instance"
    case noticeHeadline = "notice_headline"
    case noticeDetail = "notice_detail"
    case lastError = "last_error"
  }

  public init(
    state: DriveUpdateStatusKind,
    currentVersion: String,
    latestVersion: String? = nil,
    releaseTag: String? = nil,
    releaseUrl: String? = nil,
    publishedAt: String? = nil,
    lastCheckedAt: String? = nil,
    nextCheckAfter: String? = nil,
    checkEnabledLocally: Bool,
    allowedByInstance: Bool? = nil,
    noticeHeadline: String? = nil,
    noticeDetail: String? = nil,
    lastError: String? = nil
  ) {
    self.state = state
    self.currentVersion = currentVersion
    self.latestVersion = latestVersion
    self.releaseTag = releaseTag
    self.releaseUrl = releaseUrl
    self.publishedAt = publishedAt
    self.lastCheckedAt = lastCheckedAt
    self.nextCheckAfter = nextCheckAfter
    self.checkEnabledLocally = checkEnabledLocally
    self.allowedByInstance = allowedByInstance
    self.noticeHeadline = noticeHeadline
    self.noticeDetail = noticeDetail
    self.lastError = lastError
  }

  public func asDriveUpdateNotice() -> DriveUpdateNotice? {
    guard state == .updateAvailable,
          let latestVersion,
          let releaseUrl,
          let lastCheckedAt else {
      return nil
    }
    return DriveUpdateNotice(
      latestVersion: latestVersion,
      releaseUrl: releaseUrl,
      checkedAt: lastCheckedAt
    )
  }
}

public struct DriveUpdateCheckStateDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public var lastCheckedAtUnix: Int64?
  public var lastAttemptAtUnix: Int64?
  public var etag: String?
  public var checkedUrl: String?
  public var checkedIncludePrereleases: Bool?
  public var latestVersion: String?
  public var releaseTag: String?
  public var releaseUrl: String?
  public var publishedAt: String?
  public var rateLimitedUntilUnix: Int64?
  public var lastError: String?

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case lastCheckedAtUnix = "last_checked_at_unix"
    case lastAttemptAtUnix = "last_attempt_at_unix"
    case etag
    case checkedUrl = "checked_url"
    case checkedIncludePrereleases = "checked_include_prereleases"
    case latestVersion = "latest_version"
    case releaseTag = "release_tag"
    case releaseUrl = "release_url"
    case publishedAt = "published_at"
    case rateLimitedUntilUnix = "rate_limited_until_unix"
    case lastError = "last_error"
  }

  public init(
    schemaVersion: Int = DriveUpdateCheckStateDocument.supportedSchemaVersion,
    lastCheckedAtUnix: Int64? = nil,
    lastAttemptAtUnix: Int64? = nil,
    etag: String? = nil,
    checkedUrl: String? = nil,
    checkedIncludePrereleases: Bool? = nil,
    latestVersion: String? = nil,
    releaseTag: String? = nil,
    releaseUrl: String? = nil,
    publishedAt: String? = nil,
    rateLimitedUntilUnix: Int64? = nil,
    lastError: String? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.lastCheckedAtUnix = lastCheckedAtUnix
    self.lastAttemptAtUnix = lastAttemptAtUnix
    self.etag = etag
    self.checkedUrl = checkedUrl
    self.checkedIncludePrereleases = checkedIncludePrereleases
    self.latestVersion = latestVersion
    self.releaseTag = releaseTag
    self.releaseUrl = releaseUrl
    self.publishedAt = publishedAt
    self.rateLimitedUntilUnix = rateLimitedUntilUnix
    self.lastError = lastError
  }
}

public final class DriveUpdateCheckStateStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<DriveUpdateCheckStateDocument>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.updateCheckStateURL,
      lockFileURL: layout.lockURL(named: "update-check-state")
    )
  }

  public func load() -> DriveUpdateCheckStateDocument {
    storage.read() ?? DriveUpdateCheckStateDocument()
  }

  public func save(_ state: DriveUpdateCheckStateDocument) throws {
    try storage.write(state)
  }

  public func clear() throws {
    try storage.clear()
  }
}

// MARK: - Opt-Out Daily GitHub Releases Update Checker

/// Passive, zero-telemetry, opt-out daily GitHub Releases update checker for macOS Outpost Drive.
///
/// Strictly obeys BOTH local Preferences (`update_check_enabled`, default `true`) AND
/// `GET /api/v1/me/capabilities` `features.external_lookups` (skipping network requests
/// whenever signed out, before capabilities load, when `external_lookups == false`, or when
/// Preferences cannot be read safely).
public final class DriveUpdateChecker: @unchecked Sendable {
  public static let defaultGitHubReleasesURL =
    "https://api.github.com/repos/tumbleweedlabs/outpost/releases?per_page=30"
  public static let githubReleasesPageURL =
    "https://github.com/tumbleweedlabs/outpost/releases"
  public static let githubReleaseTagBaseURL =
    "https://github.com/tumbleweedlabs/outpost/releases/tag/"
  public static let defaultCheckIntervalSeconds: Int64 = 86_400

  private static let zeroTelemetryUserAgent = "OutpostDrive"
  private static let maxGitHubReleasePages = 5
  private static let minRateLimitBackoffSeconds: Int64 = 60
  private static let defaultRateLimitBackoffSeconds: Int64 = 3_600
  private static let maxRateLimitBackoffSeconds: Int64 = 86_400

  public let releasesURL: URL
  public let currentVersion: DriveSemanticVersion
  public let checkIntervalSeconds: Int64
  public let preferencesStore: DrivePreferencesStore
  public let stateStore: DriveUpdateCheckStateStore

  private let sessionFactory: OutpostURLSessionFactoring
  private let clock: @Sendable () -> Date
  private let checkGate = UpdateCheckSerialGate()
  private let fallbackLock = NSLock()
  private var fallbackState: DriveUpdateCheckStateDocument?

  public init(
    releasesURLString: String = DriveUpdateChecker.defaultGitHubReleasesURL,
    currentVersionString: String? = nil,
    checkIntervalSeconds: Int64 = DriveUpdateChecker.defaultCheckIntervalSeconds,
    preferencesStore: DrivePreferencesStore,
    stateStore: DriveUpdateCheckStateStore,
    sessionFactory: OutpostURLSessionFactoring = OutpostURLSessionFactory(),
    clock: @escaping @Sendable () -> Date = { Date() }
  ) throws {
    self.releasesURL = try Self.validateReleasesURL(releasesURLString)
    let resolvedVersionString = currentVersionString
      ?? (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)
      ?? "0.1.0"
    self.currentVersion = DriveSemanticVersion.parseAppVersion(resolvedVersionString)
      ?? DriveSemanticVersion(major: 0, minor: 1, patch: 0)
    self.checkIntervalSeconds = max(1, checkIntervalSeconds)
    self.preferencesStore = preferencesStore
    self.stateStore = stateStore
    self.sessionFactory = sessionFactory
    self.clock = clock
  }

  /// Evaluates the local + Instance outside-calls gate without performing network I/O.
  /// Fails closed (`disabledByUser`) if Preferences are corrupted or unreadable.
  public func evaluateGate(
    signedIn: Bool,
    capabilities: DriveCapabilitiesSnapshot?
  ) -> (gate: DriveUpdateCheckGate, checkEnabledLocally: Bool, includePrereleases: Bool) {
    let prefs: DrivePreferencesDocument
    do {
      prefs = try preferencesStore.loadChecked(defaultNow: OutpostISO8601.format(clock()))
    } catch {
      return (.disabledByUser, false, false)
    }
    if !prefs.updateCheckEnabled {
      return (.disabledByUser, false, prefs.includePrereleases)
    }
    if !signedIn {
      return (.skippedSignedOut, true, prefs.includePrereleases)
    }
    guard let capabilities else {
      return (.skippedCapabilitiesUnknown, true, prefs.includePrereleases)
    }
    if !capabilities.externalLookupsEnabled {
      return (.disabledByInstance, true, prefs.includePrereleases)
    }
    return (.allowed, true, prefs.includePrereleases)
  }

  /// Reads the current cached `DriveUpdateStatus` without performing any network request.
  public func currentStatus(
    signedIn: Bool,
    capabilities: DriveCapabilitiesSnapshot?
  ) -> DriveUpdateStatus {
    let (gate, enabledLocally, includePrereleases) = evaluateGate(signedIn: signedIn, capabilities: capabilities)
    let state = loadStateWithFallback()
    let nowUnix = Int64(clock().timeIntervalSince1970)
    return buildStatus(
      gate: gate,
      checkEnabledLocally: enabledLocally,
      includePrereleases: includePrereleases,
      capabilities: capabilities,
      state: state,
      nowUnix: nowUnix
    )
  }

  /// Runs the passive daily GitHub Releases update check if permitted by BOTH local
  /// Preferences (`update_check_enabled`) AND `GET /api/v1/me/capabilities`
  /// (`features.external_lookups`), obeying daily cadence, `If-None-Match` ETag caching,
  /// and GitHub rate-limit backoff.
  public func checkIfDue(
    signedIn: Bool,
    capabilities: DriveCapabilitiesSnapshot?
  ) async -> DriveUpdateStatus {
    let (gate, enabledLocally, includePrereleases) = evaluateGate(
      signedIn: signedIn,
      capabilities: capabilities
    )
    let nowUnix = Int64(clock().timeIntervalSince1970)
    if gate != .allowed {
      let state = loadStateWithFallback()
      return buildStatus(
        gate: gate,
        checkEnabledLocally: enabledLocally,
        includePrereleases: includePrereleases,
        capabilities: capabilities,
        state: state,
        nowUnix: nowUnix
      )
    }

    return await checkGate.withExclusiveAccess {
      var state = self.loadStateWithFallback()
      let checkNowUnix = Int64(self.clock().timeIntervalSince1970)

      // Invalidate cached ETag/cadence if target URL or prerelease preference changed.
      let urlChanged = state.checkedUrl != nil && state.checkedUrl != self.releasesURL.absoluteString
      let prereleaseChanged = state.checkedIncludePrereleases != nil &&
        state.checkedIncludePrereleases != includePrereleases
      if urlChanged || prereleaseChanged {
        state.etag = nil
        state.lastCheckedAtUnix = nil
        state.lastAttemptAtUnix = nil
        state.rateLimitedUntilUnix = nil
      }

      // Respect active rate-limit backoff.
      if Self.activeRateLimitUntil(nowUnix: checkNowUnix, storedUntil: state.rateLimitedUntilUnix) != nil {
        return self.buildStatus(
          gate: gate,
          checkEnabledLocally: enabledLocally,
          includePrereleases: includePrereleases,
          capabilities: capabilities,
          state: state,
          nowUnix: checkNowUnix
        )
      }

      // Enforce daily cadence across both successful checks and failed attempts.
      if let lastAttempt = Self.latestAttemptTimestamp(state) {
        let elapsed = abs(checkNowUnix - lastAttempt)
        if elapsed < self.checkIntervalSeconds {
          return self.buildStatus(
            gate: gate,
            checkEnabledLocally: enabledLocally,
            includePrereleases: includePrereleases,
            capabilities: capabilities,
            state: state,
            nowUnix: checkNowUnix
          )
        }
      }

      let updatedState = await self.performGitHubCheck(
        existingState: state,
        includePrereleases: includePrereleases,
        nowUnix: checkNowUnix
      )
      self.persistStateWithFallback(updatedState)
      return self.buildStatus(
        gate: gate,
        checkEnabledLocally: enabledLocally,
        includePrereleases: includePrereleases,
        capabilities: capabilities,
        state: updatedState,
        nowUnix: checkNowUnix
      )
    }
  }

  private func loadStateWithFallback() -> DriveUpdateCheckStateDocument {
    let disk = stateStore.load()
    let mem = fallbackLock.withLock { fallbackState }
    guard let mem else { return disk }
    let memRecency = Self.latestAttemptTimestamp(mem) ?? -1
    let diskRecency = Self.latestAttemptTimestamp(disk) ?? -1
    return memRecency > diskRecency ? mem : disk
  }

  private func persistStateWithFallback(_ state: DriveUpdateCheckStateDocument) {
    fallbackLock.withLock { fallbackState = state }
    try? stateStore.save(state)
  }

  // MARK: - Network Fetch (Zero Telemetry)

  private func performGitHubCheck(
    existingState: DriveUpdateCheckStateDocument,
    includePrereleases: Bool,
    nowUnix: Int64
  ) async -> DriveUpdateCheckStateDocument {
    var state = existingState
    state.checkedUrl = releasesURL.absoluteString
    state.checkedIncludePrereleases = includePrereleases

    let session = sessionFactory.makeSession(
      options: OutpostURLSessionOptions(
        timeoutIntervalForRequest: 15.0,
        timeoutIntervalForResource: 20.0
      ),
      delegate: NoRedirectTrustDelegate(trustDelegate: sessionFactory.makeTrustDelegate()),
      delegateQueue: nil
    )
    defer { session.finishTasksAndInvalidate() }

    var nextURL: URL? = releasesURL
    var pageOneETag: String?
    var bestRelease: (version: DriveSemanticVersion, tag: String, htmlURL: String, publishedAt: String?)?

    for pageIdx in 0..<Self.maxGitHubReleasePages {
      guard let pageURL = nextURL else { break }
      nextURL = nil

      var request = URLRequest(url: pageURL)
      request.httpMethod = "GET"
      request.setValue(Self.zeroTelemetryUserAgent, forHTTPHeaderField: "User-Agent")
      request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
      request.setValue("2022-11-28", forHTTPHeaderField: "X-GitHub-Api-Version")
      if pageIdx == 0,
         let etag = state.etag?.trimmingCharacters(in: .whitespacesAndNewlines),
         !etag.isEmpty {
        request.setValue(etag, forHTTPHeaderField: "If-None-Match")
      }

      let data: Data
      let http: HTTPURLResponse
      do {
        let (respData, rawResp) = try await session.data(for: request)
        guard let httpResp = rawResp as? HTTPURLResponse else {
          state.lastAttemptAtUnix = nowUnix
          state.rateLimitedUntilUnix = nil
          state.lastError = "Update check received a non-HTTP response."
          return state
        }
        data = respData
        http = httpResp
      } catch {
        state.lastAttemptAtUnix = nowUnix
        state.rateLimitedUntilUnix = nil
        state.lastError = "Update check unavailable: \(error.localizedDescription)"
        return state
      }

      if pageIdx == 0 && http.statusCode == 304 {
        state.lastCheckedAtUnix = nowUnix
        state.lastAttemptAtUnix = nowUnix
        state.rateLimitedUntilUnix = nil
        state.lastError = nil
        return state
      }

      if Self.isRateLimited(http) {
        state.rateLimitedUntilUnix = Self.computeRateLimitUntil(nowUnix: nowUnix, response: http)
        state.lastAttemptAtUnix = nowUnix
        state.lastError = "GitHub Releases API rate limit reached (HTTP \(http.statusCode))."
        return state
      }

      guard (200...299).contains(http.statusCode) else {
        state.lastAttemptAtUnix = nowUnix
        state.rateLimitedUntilUnix = nil
        state.lastError = "GitHub Releases API returned HTTP \(http.statusCode)."
        return state
      }

      if pageIdx == 0 {
        pageOneETag = Self.headerValue("ETag", in: http)
      }

      guard let releases = Self.decodeReleases(from: data) else {
        state.lastAttemptAtUnix = nowUnix
        state.rateLimitedUntilUnix = nil
        state.lastError = "Could not parse GitHub Releases JSON payload."
        return state
      }

      for release in releases {
        if release.draft { continue }
        guard let parsed = DriveSemanticVersion.parseReleaseTag(release.tagName) else {
          continue
        }
        let isPre = release.prerelease || parsed.isPrerelease
        if isPre && !includePrereleases { continue }

        let safeURL = Self.sanitizeReleaseHTMLURL(release.htmlURL, tagName: release.tagName)
        if let existingBest = bestRelease {
          if parsed > existingBest.version {
            bestRelease = (parsed, release.tagName, safeURL, release.publishedAt)
          }
        } else {
          bestRelease = (parsed, release.tagName, safeURL, release.publishedAt)
        }
      }

      if bestRelease != nil {
        break
      }

      if let linkHeader = Self.headerValue("Link", in: http),
         let parsedNext = Self.parseNextLinkURL(linkHeader, baseOrigin: releasesURL) {
        nextURL = parsedNext
      }
    }

    state.lastCheckedAtUnix = nowUnix
    state.lastAttemptAtUnix = nowUnix
    state.rateLimitedUntilUnix = nil
    state.lastError = nil
    if let pageOneETag {
      state.etag = pageOneETag
    }
    if let best = bestRelease {
      state.latestVersion = best.version.description
      state.releaseTag = best.tag
      state.releaseUrl = best.htmlURL
      state.publishedAt = best.publishedAt
    } else {
      state.latestVersion = nil
      state.releaseTag = nil
      state.releaseUrl = nil
      state.publishedAt = nil
    }
    return state
  }

  // MARK: - Status Synthesis

  private func buildStatus(
    gate: DriveUpdateCheckGate,
    checkEnabledLocally: Bool,
    includePrereleases: Bool,
    capabilities: DriveCapabilitiesSnapshot?,
    state: DriveUpdateCheckStateDocument,
    nowUnix: Int64
  ) -> DriveUpdateStatus {
    let lastCheckedAt = state.lastCheckedAtUnix.map {
      OutpostISO8601.format(Date(timeIntervalSince1970: TimeInterval($0)))
    }
    let nextCheckUnix = Self.activeRateLimitUntil(nowUnix: nowUnix, storedUntil: state.rateLimitedUntilUnix)
      ?? Self.latestAttemptTimestamp(state).map { $0 + checkIntervalSeconds }
    let nextCheckAfter = nextCheckUnix.map {
      OutpostISO8601.format(Date(timeIntervalSince1970: TimeInterval($0)))
    }
    let allowedByInstance = capabilities?.externalLookupsEnabled

    switch gate {
    case .disabledByUser:
      return DriveUpdateStatus(
        state: .disabledByUser,
        currentVersion: currentVersion.description,
        lastCheckedAt: lastCheckedAt,
        checkEnabledLocally: false,
        allowedByInstance: allowedByInstance
      )
    case .skippedSignedOut:
      return DriveUpdateStatus(
        state: .skippedSignedOut,
        currentVersion: currentVersion.description,
        lastCheckedAt: lastCheckedAt,
        checkEnabledLocally: checkEnabledLocally,
        allowedByInstance: nil
      )
    case .skippedCapabilitiesUnknown:
      return DriveUpdateStatus(
        state: .skippedCapabilitiesUnknown,
        currentVersion: currentVersion.description,
        lastCheckedAt: lastCheckedAt,
        checkEnabledLocally: checkEnabledLocally,
        allowedByInstance: nil
      )
    case .disabledByInstance:
      return DriveUpdateStatus(
        state: .disabledByInstance,
        currentVersion: currentVersion.description,
        lastCheckedAt: lastCheckedAt,
        checkEnabledLocally: checkEnabledLocally,
        allowedByInstance: false
      )
    case .allowed:
      break
    }

    if Self.activeRateLimitUntil(nowUnix: nowUnix, storedUntil: state.rateLimitedUntilUnix) != nil {
      return DriveUpdateStatus(
        state: .rateLimited,
        currentVersion: currentVersion.description,
        latestVersion: state.latestVersion,
        releaseTag: state.releaseTag,
        releaseUrl: state.releaseUrl,
        publishedAt: state.publishedAt,
        lastCheckedAt: lastCheckedAt,
        nextCheckAfter: nextCheckAfter,
        checkEnabledLocally: checkEnabledLocally,
        allowedByInstance: allowedByInstance,
        lastError: state.lastError
      )
    }

    if let latestStr = state.latestVersion,
       let latestVer = DriveSemanticVersion.parseAppVersion(latestStr),
       (includePrereleases || !latestVer.isPrerelease),
       latestVer > currentVersion {
      let url = state.releaseUrl ?? Self.githubReleasesPageURL
      return DriveUpdateStatus(
        state: .updateAvailable,
        currentVersion: currentVersion.description,
        latestVersion: latestVer.description,
        releaseTag: state.releaseTag ?? latestVer.releaseTag,
        releaseUrl: url,
        publishedAt: state.publishedAt,
        lastCheckedAt: lastCheckedAt,
        nextCheckAfter: nextCheckAfter,
        checkEnabledLocally: checkEnabledLocally,
        allowedByInstance: allowedByInstance,
        noticeHeadline: "Outpost Drive \(latestVer.description) is available",
        noticeDetail: "You are running \(currentVersion.description). Download \(latestVer.description) from GitHub Releases.",
        lastError: state.lastError
      )
    }

    if let err = state.lastError, state.lastCheckedAtUnix == nil {
      return DriveUpdateStatus(
        state: .checkFailed,
        currentVersion: currentVersion.description,
        lastCheckedAt: nil,
        nextCheckAfter: nextCheckAfter,
        checkEnabledLocally: checkEnabledLocally,
        allowedByInstance: allowedByInstance,
        lastError: err
      )
    }

    if state.lastCheckedAtUnix == nil {
      return DriveUpdateStatus(
        state: .notCheckedYet,
        currentVersion: currentVersion.description,
        checkEnabledLocally: checkEnabledLocally,
        allowedByInstance: allowedByInstance
      )
    }

    return DriveUpdateStatus(
      state: .upToDate,
      currentVersion: currentVersion.description,
      latestVersion: state.latestVersion,
      releaseTag: state.releaseTag,
      releaseUrl: state.releaseUrl,
      publishedAt: state.publishedAt,
      lastCheckedAt: lastCheckedAt,
      nextCheckAfter: nextCheckAfter,
      checkEnabledLocally: checkEnabledLocally,
      allowedByInstance: allowedByInstance,
      lastError: state.lastError
    )
  }

  // MARK: - Helpers

  private struct GitHubReleaseDTO: Decodable {
    let tagName: String
    let draft: Bool
    let prerelease: Bool
    let htmlURL: String?
    let publishedAt: String?

    enum CodingKeys: String, CodingKey {
      case tagName = "tag_name"
      case draft
      case prerelease
      case htmlURL = "html_url"
      case publishedAt = "published_at"
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      tagName = try c.decode(String.self, forKey: .tagName)
      draft = try c.decodeIfPresent(Bool.self, forKey: .draft) ?? false
      prerelease = try c.decodeIfPresent(Bool.self, forKey: .prerelease) ?? false
      htmlURL = try c.decodeIfPresent(String.self, forKey: .htmlURL)
      publishedAt = try c.decodeIfPresent(String.self, forKey: .publishedAt)
    }
  }

  private static func decodeReleases(from data: Data) -> [GitHubReleaseDTO]? {
    let decoder = JSONDecoder()
    if let list = try? decoder.decode([GitHubReleaseDTO].self, from: data) {
      return list
    }
    if let single = try? decoder.decode(GitHubReleaseDTO.self, from: data) {
      return [single]
    }
    return nil
  }

  private static func validateReleasesURL(_ raw: String) throws -> URL {
    guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
          let scheme = url.scheme?.lowercased(),
          let host = url.host?.lowercased(),
          !host.isEmpty else {
      throw DriveAPIError.invalidInstanceURL(raw)
    }
    if scheme == "https" {
      return url
    }
    if scheme == "http" && (host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]") {
      return url
    }
    throw DriveAPIError.invalidInstanceURL(raw)
  }

  private static func sanitizeReleaseHTMLURL(_ raw: String?, tagName: String) -> String {
    if let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
       let parsed = URL(string: raw),
       parsed.scheme?.lowercased() == "https",
       let host = parsed.host?.lowercased(),
       host == "github.com" || host.hasSuffix(".github.com") {
      return raw
    }
    return "\(githubReleaseTagBaseURL)\(tagName)"
  }

  private static func parseNextLinkURL(_ linkHeader: String, baseOrigin: URL) -> URL? {
    for part in linkHeader.split(separator: ",") {
      let segments = part.split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }
      guard segments.count >= 2 else { continue }
      let isNext = segments.dropFirst().contains { seg in
        seg.lowercased() == "rel=\"next\"" || seg.lowercased() == "rel=next"
      }
      guard isNext,
            let first = segments.first,
            first.hasPrefix("<"),
            first.hasSuffix(">") else {
        continue
      }
      let candidateStr = String(first.dropFirst().dropLast())
      guard let candidate = URL(string: candidateStr, relativeTo: baseOrigin)?.absoluteURL,
            candidate.scheme?.lowercased() == baseOrigin.scheme?.lowercased(),
            candidate.host?.lowercased() == baseOrigin.host?.lowercased(),
            candidate.port == baseOrigin.port else {
        continue
      }
      return candidate
    }
    return nil
  }

  private static func isRateLimited(_ response: HTTPURLResponse) -> Bool {
    if response.statusCode == 429 { return true }
    if response.statusCode == 403 {
      if headerValue("X-RateLimit-Remaining", in: response) == "0" {
        return true
      }
      if headerValue("Retry-After", in: response) != nil {
        return true
      }
    }
    return false
  }

  private static func computeRateLimitUntil(nowUnix: Int64, response: HTTPURLResponse) -> Int64 {
    if let retryAfter = headerValue("Retry-After", in: response), let secs = Int64(retryAfter) {
      let clamped = min(maxRateLimitBackoffSeconds, max(minRateLimitBackoffSeconds, secs))
      return nowUnix + clamped
    }
    if let resetStr = headerValue("X-RateLimit-Reset", in: response), let resetUnix = Int64(resetStr) {
      let delta = resetUnix - nowUnix
      let clamped = min(maxRateLimitBackoffSeconds, max(minRateLimitBackoffSeconds, delta))
      return nowUnix + clamped
    }
    return nowUnix + defaultRateLimitBackoffSeconds
  }

  private static func activeRateLimitUntil(nowUnix: Int64, storedUntil: Int64?) -> Int64? {
    guard let until = storedUntil, until > nowUnix else { return nil }
    // Guard against backwards clock jumps creating multi-year lockouts.
    if until - nowUnix > maxRateLimitBackoffSeconds {
      return nowUnix + maxRateLimitBackoffSeconds
    }
    return until
  }

  private static func latestAttemptTimestamp(_ state: DriveUpdateCheckStateDocument) -> Int64? {
    switch (state.lastCheckedAtUnix, state.lastAttemptAtUnix) {
    case (let a?, let b?): return max(a, b)
    case (let a?, nil): return a
    case (nil, let b?): return b
    case (nil, nil): return nil
    }
  }

  private static func headerValue(_ name: String, in response: HTTPURLResponse) -> String? {
    let target = name.lowercased()
    for (k, v) in response.allHeaderFields {
      if let key = k as? String, key.lowercased() == target {
        return String(describing: v).trimmingCharacters(in: .whitespacesAndNewlines)
      }
    }
    return nil
  }
}

private final class NoRedirectTrustDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  let trustDelegate: OutpostTLSTrustSessionDelegate

  init(trustDelegate: OutpostTLSTrustSessionDelegate) {
    self.trustDelegate = trustDelegate
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    trustDelegate.handleChallenge(challenge, completionHandler: completionHandler)
  }
}

private final class UpdateCheckSerialGate: @unchecked Sendable {
  private let lock = NSLock()
  private var locked = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func withExclusiveAccess<T: Sendable>(_ body: @Sendable () async -> T) async -> T {
    await acquire()
    defer { release() }
    return await body()
  }

  private func acquire() async {
    let immediate = lock.withLock { () -> Bool in
      if !locked {
        locked = true
        return true
      }
      return false
    }
    if immediate { return }
    await withCheckedContinuation { cont in
      let resumeNow = lock.withLock { () -> Bool in
        if !locked {
          locked = true
          return true
        }
        waiters.append(cont)
        return false
      }
      if resumeNow { cont.resume() }
    }
  }

  private func release() {
    let next = lock.withLock { () -> CheckedContinuation<Void, Never>? in
      if waiters.isEmpty {
        locked = false
        return nil
      }
      return waiters.removeFirst()
    }
    next?.resume()
  }
}
