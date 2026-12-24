import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostFileProviderCore

/// Decoded Drive protocol compatibility metadata from unauthenticated `GET /api/v1/meta`.
public struct DriveServerMeta: Codable, Equatable, Sendable {
  public let serverVersion: String?
  public let driveProtocolRevision: Int?
  public let minDriveProtocolRevision: Int?
  public let warnDriveProtocolRevision: Int?

  public enum CodingKeys: String, CodingKey {
    case serverVersion = "server_version"
    case driveProtocolRevision = "drive_protocol_revision"
    case minDriveProtocolRevision = "min_drive_protocol_revision"
    case warnDriveProtocolRevision = "warn_drive_protocol_revision"
  }

  public init(
    serverVersion: String? = nil,
    driveProtocolRevision: Int? = nil,
    minDriveProtocolRevision: Int? = nil,
    warnDriveProtocolRevision: Int? = nil
  ) {
    self.serverVersion = serverVersion
    self.driveProtocolRevision = driveProtocolRevision
    self.minDriveProtocolRevision = minDriveProtocolRevision
    self.warnDriveProtocolRevision = warnDriveProtocolRevision
  }

  public var hasProtocolRevisions: Bool {
    minDriveProtocolRevision != nil || warnDriveProtocolRevision != nil || driveProtocolRevision != nil
  }
}

public struct DriveServerMetaCompatibilityResult: Equatable, Sendable {
  public let meta: DriveServerMeta
  public let compatibility: DriveCompatibilityState
  public let liftedCompatibilityPause: Bool

  public init(
    meta: DriveServerMeta,
    compatibility: DriveCompatibilityState,
    liftedCompatibilityPause: Bool
  ) {
    self.meta = meta
    self.compatibility = compatibility
    self.liftedCompatibilityPause = liftedCompatibilityPause
  }
}

/// Fetches unauthenticated `GET /api/v1/meta` and reconciles `min_drive_protocol_revision`
/// and `warn_drive_protocol_revision` against `OutpostClientProfile.driveProtocolRevision`:
/// - `current < min_drive_protocol_revision` -> `.appTooOld`
/// - `current < warn_drive_protocol_revision` -> `.updateSoon`
/// - `current >= warn_drive_protocol_revision` -> `.ok`
///
/// When a previously recorded `.appTooOld` / `.compatibility` pause resolves, atomically
/// clears both (strictly preserving manual user pauses) and signals File Provider error
/// resolution + `.workingSet` refresh so sync resumes automatically.
public final class DriveServerMetaChecker: @unchecked Sendable {
  public let customCAStore: OutpostDriveCustomCAStore
  public let controlStateStore: ControlStateStore
  public let domainController: DriveDomainLifecycleController?
  public let xpcClient: DriveExtensionXPCClient?
  public let protocolRevision: Int

  private let httpClientOverride: FileProviderHttpClient?
  private let sessionFactoryOverride: OutpostURLSessionFactoring?
  private let clock: @Sendable () -> Date
  private let ioQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.drive.server-meta",
    attributes: .concurrent
  )

  public init(
    customCAStore: OutpostDriveCustomCAStore,
    controlStateStore: ControlStateStore,
    domainController: DriveDomainLifecycleController? = nil,
    xpcClient: DriveExtensionXPCClient? = nil,
    protocolRevision: Int = OutpostClientProfile.driveProtocolRevision,
    httpClientOverride: FileProviderHttpClient? = nil,
    sessionFactoryOverride: OutpostURLSessionFactoring? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.customCAStore = customCAStore
    self.controlStateStore = controlStateStore
    self.domainController = domainController
    self.xpcClient = xpcClient
    self.protocolRevision = protocolRevision
    self.httpClientOverride = httpClientOverride
    self.sessionFactoryOverride = sessionFactoryOverride
    self.clock = clock
  }

  /// Pure compatibility evaluation comparing `clientProtocolRevision` against server meta thresholds.
  public static func evaluateCompatibility(
    meta: DriveServerMeta,
    clientProtocolRevision: Int = OutpostClientProfile.driveProtocolRevision,
    now: String
  ) -> DriveCompatibilityState {
    if let minRev = meta.minDriveProtocolRevision, minRev > 0, clientProtocolRevision < minRev {
      return DriveCompatibilityState(
        status: .appTooOld,
        clientProtocolRevision: clientProtocolRevision,
        serverMinProtocolRevision: minRev,
        serverWarnProtocolRevision: meta.warnDriveProtocolRevision,
        message: "This version of Outpost Drive is too old (server requires Drive protocol revision \(minRev)).",
        recordedAt: now
      )
    }

    if let warnRev = meta.warnDriveProtocolRevision, warnRev > 0, clientProtocolRevision < warnRev {
      return DriveCompatibilityState(
        status: .updateSoon,
        clientProtocolRevision: clientProtocolRevision,
        serverMinProtocolRevision: meta.minDriveProtocolRevision,
        serverWarnProtocolRevision: warnRev,
        message: "A newer version of Outpost Drive will soon be required (protocol revision \(warnRev)).",
        recordedAt: now
      )
    }

    return DriveCompatibilityState(
      status: .ok,
      clientProtocolRevision: clientProtocolRevision,
      serverMinProtocolRevision: meta.minDriveProtocolRevision,
      serverWarnProtocolRevision: meta.warnDriveProtocolRevision,
      message: nil,
      recordedAt: now
    )
  }

  /// Applies a fetched `DriveServerMeta` document to `ControlStateStore` and signals
  /// File Provider recovery if an `.appTooOld` / `.compatibility` pause just resolved.
  @discardableResult
  public func applyMeta(_ meta: DriveServerMeta) async throws -> DriveServerMetaCompatibilityResult {
    let now = OutpostISO8601.format(clock())
    let compatibility = Self.evaluateCompatibility(
      meta: meta,
      clientProtocolRevision: protocolRevision,
      now: now
    )

    if compatibility.status == .appTooOld {
      try controlStateStore.setCompatibility(compatibility, now: now)
      if controlStateStore.load()?.pauseState.isPaused != true {
        try? controlStateStore.setPaused(
          true,
          by: .compatibility,
          reason: compatibility.message,
          now: now
        )
      }
      return DriveServerMetaCompatibilityResult(
        meta: meta,
        compatibility: compatibility,
        liftedCompatibilityPause: false
      )
    }

    let lifted = try controlStateStore.resolveCompatibilityIfNeeded(
      nextCompatibility: compatibility,
      protocolRevision: protocolRevision,
      now: now
    )
    if lifted {
      _ = try? await xpcClient?.notifyControlStateChanged()
      if let domainController {
        try? await domainController.signalErrorResolved(NSFileProviderError(.cannotSynchronize))
        if !controlStateStore.isPaused() && !controlStateStore.isLocked() {
          try? await domainController.signalWorkingSet()
        }
      }
    }
    return DriveServerMetaCompatibilityResult(
      meta: meta,
      compatibility: compatibility,
      liftedCompatibilityPause: lifted
    )
  }

  /// Fetches `GET /api/v1/meta` from `instanceUrl` (best-effort) and updates compatibility state.
  /// Returns `nil` if the endpoint is unreachable, non-2xx, or omits Drive protocol revision fields.
  @discardableResult
  public func checkCompatibility(instanceUrl: String) async -> DriveServerMetaCompatibilityResult? {
    guard let meta = await fetchMeta(instanceUrl: instanceUrl), meta.hasProtocolRevisions else {
      return nil
    }
    return try? await applyMeta(meta)
  }

  /// Fetches and decodes `GET /api/v1/meta` from `instanceUrl`.
  public func fetchMeta(instanceUrl: String) async -> DriveServerMeta? {
    guard let url = try? DriveOAuthService.resolveEndpointURL(
      instanceUrl: instanceUrl,
      path: "/api/v1/meta"
    ) else {
      return nil
    }

    let headers: [String: String] = [
      "Accept": "application/json",
      OutpostClientProfile.drive.protocolHeaderName: String(protocolRevision),
    ]

    if let httpClientOverride {
      let req = FileProviderHttpRequest(method: "GET", url: url, headers: headers, body: nil)
      let response: FileProviderHttpResponse? = await withCheckedContinuation { continuation in
        ioQueue.async {
          let resp = try? httpClientOverride.send(req)
          continuation.resume(returning: resp)
        }
      }
      guard let response, (200...299).contains(response.statusCode) else {
        return nil
      }
      return try? JSONDecoder().decode(DriveServerMeta.self, from: response.body)
    }

    let factory: OutpostURLSessionFactoring
    if let override = sessionFactoryOverride {
      factory = override
    } else if let loaded = try? customCAStore.makeSessionFactory() {
      factory = loaded
    } else {
      return nil
    }

    let session = factory.makeSession(
      options: OutpostURLSessionOptions(
        timeoutIntervalForRequest: 15.0,
        timeoutIntervalForResource: 20.0
      ),
      delegate: SameOriginRedirectSessionDelegate(trustDelegate: factory.makeTrustDelegate()),
      delegateQueue: nil
    )
    defer { session.finishTasksAndInvalidate() }

    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    for (name, value) in headers {
      request.setValue(value, forHTTPHeaderField: name)
    }

    do {
      let (data, rawResp) = try await session.data(for: request)
      guard let http = rawResp as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
        return nil
      }
      return try? JSONDecoder().decode(DriveServerMeta.self, from: data)
    } catch {
      return nil
    }
  }
}
