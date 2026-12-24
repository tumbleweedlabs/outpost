import FileProvider
import Foundation
import OutpostDriveFileProviderAdapter
import OutpostDriveMacCore

/// Thin `NSFileProviderReplicatedExtension` principal class delegating all real logic
/// into the importable `OutpostDriveFileProviderAdapter` library so `AdapterTests`
/// compiles and verifies the exact Apple `FileProvider.framework` adapter directly.
public final class OutpostDriveFileProviderExtension: NSObject,
  NSFileProviderReplicatedExtension,
  NSFileProviderPartialContentFetching,
  NSFileProviderThumbnailing,
  NSFileProviderServicing,
  NSFileProviderCustomAction,
  @unchecked Sendable
{
  private let adapter: OutpostDriveReplicatedExtensionAdapter

  public required init(domain: NSFileProviderDomain) {
    self.adapter = OutpostDriveReplicatedExtensionAdapter.makeProductionAdapter(
      domain: domain,
      config: OutpostDriveMacConfig.resolve()
    )
    super.init()
  }

  public func invalidate() {
    adapter.invalidate()
  }

  public func item(
    for identifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    adapter.item(for: identifier, request: request, completionHandler: completionHandler)
  }

  public func fetchContents(
    for itemIdentifier: NSFileProviderItemIdentifier,
    version requestedVersion: NSFileProviderItemVersion?,
    request: NSFileProviderRequest,
    completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    adapter.fetchContents(
      for: itemIdentifier,
      version: requestedVersion,
      request: request,
      completionHandler: completionHandler
    )
  }

  public func fetchPartialContents(
    for itemIdentifier: NSFileProviderItemIdentifier,
    version requestedVersion: NSFileProviderItemVersion,
    request: NSFileProviderRequest,
    minimalRange requestedRange: NSRange,
    aligningTo alignment: Int,
    options: NSFileProviderFetchContentsOptions = [],
    completionHandler: @escaping (URL?, NSFileProviderItem?, NSRange, NSFileProviderMaterializationFlags, Error?) -> Void
  ) -> Progress {
    adapter.fetchPartialContents(
      for: itemIdentifier,
      version: requestedVersion,
      request: request,
      minimalRange: requestedRange,
      aligningTo: alignment,
      options: options,
      completionHandler: completionHandler
    )
  }

  public func createItem(
    basedOn itemTemplate: NSFileProviderItem,
    fields: NSFileProviderItemFields,
    contents url: URL?,
    options: NSFileProviderCreateItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
  ) -> Progress {
    adapter.createItem(
      basedOn: itemTemplate,
      fields: fields,
      contents: url,
      options: options,
      request: request,
      completionHandler: completionHandler
    )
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
    adapter.modifyItem(
      item,
      baseVersion: version,
      changedFields: changedFields,
      contents: newContents,
      options: options,
      request: request,
      completionHandler: completionHandler
    )
  }

  public func deleteItem(
    identifier: NSFileProviderItemIdentifier,
    baseVersion version: NSFileProviderItemVersion,
    options: NSFileProviderDeleteItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    adapter.deleteItem(
      identifier: identifier,
      baseVersion: version,
      options: options,
      request: request,
      completionHandler: completionHandler
    )
  }

  public func enumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest
  ) throws -> NSFileProviderEnumerator {
    try adapter.enumerator(for: containerItemIdentifier, request: request)
  }

  public func fetchThumbnails(
    for itemIdentifiers: [NSFileProviderItemIdentifier],
    requestedSize size: CGSize,
    perThumbnailCompletionHandler: @escaping (NSFileProviderItemIdentifier, Data?, Error?) -> Void,
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    adapter.fetchThumbnails(
      for: itemIdentifiers,
      requestedSize: size,
      perThumbnailCompletionHandler: perThumbnailCompletionHandler,
      completionHandler: completionHandler
    )
  }

  public func supportedServiceSources(
    for itemIdentifier: NSFileProviderItemIdentifier,
    completionHandler: @escaping ([NSFileProviderServiceSource]?, Error?) -> Void
  ) -> Progress {
    adapter.supportedServiceSources(for: itemIdentifier, completionHandler: completionHandler)
  }

  public func performAction(
    identifier actionIdentifier: NSFileProviderExtensionActionIdentifier,
    onItemsWithIdentifiers itemIdentifiers: [NSFileProviderItemIdentifier],
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    adapter.performAction(
      identifier: actionIdentifier,
      onItemsWithIdentifiers: itemIdentifiers,
      completionHandler: completionHandler
    )
  }
}
