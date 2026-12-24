import FileProvider
import Foundation
import OutpostDriveFileProviderAdapter
import OutpostDriveMacCore

/// Thin `NSFileProviderReplicatedExtension` entrypoint delegating logic to the
/// importable `OutpostDriveFileProviderAdapter` library (#1352 / #1354).
public final class OutpostDriveFileProviderExtension: NSObject,
  NSFileProviderReplicatedExtension,
  NSFileProviderServicing,
  NSFileProviderCustomAction,
  @unchecked Sendable
{
  private let domain: NSFileProviderDomain
  private let config: OutpostDriveMacConfig
  private let xpcServiceSource: OutpostDriveExtensionServiceSource

  public required init(domain: NSFileProviderDomain) {
    self.domain = domain
    let resolvedConfig = OutpostDriveMacConfig.resolve()
    self.config = resolvedConfig
    self.xpcServiceSource = OutpostDriveExtensionServiceSource(
      config: resolvedConfig,
      handler: OutpostDriveExtensionScaffoldXPCHandler(config: resolvedConfig)
    )
    super.init()
  }

  public func invalidate() {}

  public func item(
    for identifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    completionHandler(nil, NSFileProviderError(.notAuthenticated))
    return Progress()
  }

  public func fetchContents(
    for itemIdentifier: NSFileProviderItemIdentifier,
    version requestedVersion: NSFileProviderItemVersion?,
    request: NSFileProviderRequest,
    completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    completionHandler(nil, nil, NSFileProviderError(.notAuthenticated))
    return Progress()
  }

  public func createItem(
    basedOn itemTemplate: NSFileProviderItem,
    fields: NSFileProviderItemFields,
    contents url: URL?,
    options: NSFileProviderCreateItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
  ) -> Progress {
    completionHandler(nil, [], false, NSFileProviderError(.notAuthenticated))
    return Progress()
  }

  public func modifyItem(
    _ item: NSFileProviderItem,
    baseVersion version: NSFileProviderItemVersion,
    changedFields: NSFileProviderItemFields,
    contents newContents: URL?,
    options: NSFileProviderModifyItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
  ) -> Progress {
    completionHandler(nil, [], false, NSFileProviderError(.notAuthenticated))
    return Progress()
  }

  public func deleteItem(
    identifier: NSFileProviderItemIdentifier,
    baseVersion version: NSFileProviderItemVersion,
    options: NSFileProviderDeleteItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    completionHandler(NSFileProviderError(.notAuthenticated))
    return Progress()
  }

  public func enumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest
  ) throws -> NSFileProviderEnumerator {
    throw NSFileProviderError(.notAuthenticated)
  }

  public func supportedServiceSources(
    for itemIdentifier: NSFileProviderItemIdentifier,
    completionHandler: @escaping ([NSFileProviderServiceSource]?, Error?) -> Void
  ) -> Progress {
    completionHandler([xpcServiceSource], nil)
    return Progress()
  }

  public func performAction(
    identifier actionIdentifier: NSFileProviderExtensionActionIdentifier,
    onItemsWithIdentifiers itemIdentifiers: [NSFileProviderItemIdentifier],
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    completionHandler(NSFileProviderError(.notAuthenticated))
    return Progress()
  }
}
