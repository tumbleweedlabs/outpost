import FileProvider
import Foundation
import OutpostDriveMacCore

/// Single shared domain factory enforcing `domain.supportsSyncingTrash = false`
/// on every constructed `NSFileProviderDomain` (spike #1346 proved that constructing
/// a default domain without explicitly setting `supportsSyncingTrash = false` can
/// silently flip it back to `true` across `disconnect`/`reconnect`).
public enum OutpostDriveDomainFactory {
  public static func makeDomain(config: OutpostDriveMacConfig = .resolve()) -> NSFileProviderDomain {
    let domain = NSFileProviderDomain(
      identifier: NSFileProviderDomainIdentifier(config.domainIdentifier),
      displayName: config.domainDisplayName
    )
    domain.supportsSyncingTrash = false
    return domain
  }
}

/// Restricted `NSFileProviderServiceSource` (`isRestricted = true`) exporting
/// `OutpostDriveExtensionXPCProtocol` to the companion app and in-bundle CLI.
public final class OutpostDriveExtensionServiceSource: NSObject, NSFileProviderServiceSource, NSXPCListenerDelegate, @unchecked Sendable {
  public let serviceName: NSFileProviderServiceName
  public let isRestricted: Bool = true

  private let listener: NSXPCListener
  private let exportedHandler: any OutpostDriveExtensionXPCProtocol

  public init(
    config: OutpostDriveMacConfig = .resolve(),
    handler: any OutpostDriveExtensionXPCProtocol
  ) {
    self.serviceName = NSFileProviderServiceName(config.xpcServiceName)
    self.listener = NSXPCListener.anonymous()
    self.exportedHandler = handler
    super.init()
    self.listener.delegate = self
    self.listener.resume()
  }

  public func makeListenerEndpoint() throws -> NSXPCListenerEndpoint {
    listener.endpoint
  }

  public func listener(_ listener: NSXPCListener, shouldAcceptNewConnection newConnection: NSXPCConnection) -> Bool {
    newConnection.exportedInterface = OutpostDriveXPCInterface.makeExtensionInterface()
    newConnection.exportedObject = exportedHandler
    newConnection.resume()
    return true
  }
}

/// Minimal adapter-backed XPC handler scaffold (expanded with full live state in #1354).
public final class OutpostDriveExtensionScaffoldXPCHandler: NSObject, OutpostDriveExtensionXPCProtocol, @unchecked Sendable {
  private let config: OutpostDriveMacConfig

  public init(config: OutpostDriveMacConfig = .resolve()) {
    self.config = config
    super.init()
  }

  public func ping(reply: @escaping @Sendable (String) -> Void) {
    let response = XPCExtensionPingResponse(
      ok: false,
      extensionBundleId: config.extensionBundleID,
      domainIdentifier: config.domainIdentifier,
      supportsSyncingTrash: false,
      isPaused: false,
      appGroupReadable: false,
      pendingShareLinkHandoffs: 0
    )
    reply((try? OutpostDriveXPCCodec.encode(response)) ?? "{\"ok\":false}")
  }

  public func notifyControlStateChanged(reply: @escaping @Sendable (String) -> Void) {
    let ack = XPCSimpleAck(ok: false, message: "not_implemented: wired in #1354")
    reply((try? OutpostDriveXPCCodec.encode(ack)) ?? "{\"ok\":false}")
  }

  public func drainPendingShareLinkHandoffs(reply: @escaping @Sendable (String) -> Void) {
    let batch = XPCShareLinkHandoffBatch(records: [])
    reply((try? OutpostDriveXPCCodec.encode(batch)) ?? "{\"records\":[]}")
  }

  public func fetchDiagnostics(reply: @escaping @Sendable (String) -> Void) {
    let diag = XPCExtensionDiagnosticsResponse(
      ok: false,
      appGroupOk: false,
      keychainOk: false,
      supportsSyncingTrash: false,
      lastError: "not_implemented: wired in #1354"
    )
    reply((try? OutpostDriveXPCCodec.encode(diag)) ?? "{\"ok\":false}")
  }

  public func triggerRevocationCheck(reason: String, reply: @escaping @Sendable (String) -> Void) {
    let ack = XPCSimpleAck(ok: false, message: "not_implemented: revocation check (\(reason)) wired in #1354")
    reply((try? OutpostDriveXPCCodec.encode(ack)) ?? "{\"ok\":false}")
  }

  public func requestCredentialTokenForCLI(reply: @escaping @Sendable (String) -> Void) {
    let response = XPCCredentialFallbackResponse(
      ok: false,
      errorCode: "not_implemented",
      message: "Credential fallback handler is wired in #1354."
    )
    reply((try? OutpostDriveXPCCodec.encode(response)) ?? "{\"ok\":false}")
  }
}
