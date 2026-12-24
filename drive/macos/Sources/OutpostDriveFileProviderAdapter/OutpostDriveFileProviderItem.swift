import FileProvider
import Foundation
import OutpostFileProviderCore
import UniformTypeIdentifiers

/// macOS `NSFileProviderItem` bridge wrapping `FileProviderItemMetadata` with
/// `NSFileProviderContentPolicy`, macOS bundle `UTType` resolution, and
/// `NSFileProviderItemDecorating` (Conflict / Sync Error badges + active Share Link label).
public final class OutpostDriveFileProviderItem: NSObject, NSFileProviderItem, NSFileProviderItemDecorating, @unchecked Sendable {
  public let metadata: FileProviderItemMetadata
  public let resolvedContentPolicy: NSFileProviderContentPolicy
  public let resolvedDecorations: [NSFileProviderItemDecorationIdentifier]
  public let metadataVersionSuffix: String?
  private let overrideItemVersion: NSFileProviderItemVersion?
  private let overrideContentType: UTType?

  public init(
    metadata: FileProviderItemMetadata,
    contentPolicy: NSFileProviderContentPolicy,
    decorations: [NSFileProviderItemDecorationIdentifier] = [],
    metadataVersionSuffix: String? = nil,
    overrideItemVersion: NSFileProviderItemVersion? = nil,
    overrideContentType: UTType? = nil
  ) {
    self.metadata = metadata
    self.resolvedContentPolicy = contentPolicy
    self.resolvedDecorations = decorations
    self.metadataVersionSuffix = metadataVersionSuffix
    self.overrideItemVersion = overrideItemVersion
    self.overrideContentType = overrideContentType
    super.init()
  }

  public var decorations: [NSFileProviderItemDecorationIdentifier]? {
    resolvedDecorations.isEmpty ? nil : resolvedDecorations
  }

  public var itemIdentifier: NSFileProviderItemIdentifier {
    if metadata.itemIdentifier == FileProviderConstants.rootIdentifier {
      return .rootContainer
    }
    return NSFileProviderItemIdentifier(metadata.itemIdentifier)
  }

  public var parentItemIdentifier: NSFileProviderItemIdentifier {
    if metadata.parentItemIdentifier == FileProviderConstants.rootIdentifier {
      return .rootContainer
    }
    return NSFileProviderItemIdentifier(metadata.parentItemIdentifier)
  }

  public var filename: String {
    metadata.filename
  }

  public var contentType: UTType {
    overrideContentType ?? OutpostDriveFileTypePolicy.resolveItemContentType(metadata: metadata)
  }

  public var documentSize: NSNumber? {
    guard let size = metadata.documentSize else { return nil }
    return NSNumber(value: size)
  }

  public var contentModificationDate: Date? {
    metadata.contentModificationDate
  }

  public var itemVersion: NSFileProviderItemVersion {
    if let overrideItemVersion {
      return overrideItemVersion
    }
    var metadataVersionData = metadata.metadataVersion
    var suffix = "|cp:\(resolvedContentPolicy.rawValue)"
    if !resolvedDecorations.isEmpty {
      suffix += "|dec:\(resolvedDecorations.map(\.rawValue).joined(separator: ","))"
    }
    if let metadataVersionSuffix {
      suffix += "|\(metadataVersionSuffix)"
    }
    metadataVersionData.append(Data(suffix.utf8))
    return NSFileProviderItemVersion(
      contentVersion: metadata.contentVersion,
      metadataVersion: metadataVersionData
    )
  }

  public var capabilities: NSFileProviderItemCapabilities {
    var result: NSFileProviderItemCapabilities = []
    if metadata.capabilities.contains(.allowsReading) {
      result.insert(.allowsReading)
    }
    if metadata.capabilities.contains(.allowsWriting) {
      result.insert(.allowsWriting)
    }
    if metadata.capabilities.contains(.allowsRenaming) {
      result.insert(.allowsRenaming)
    }
    if metadata.capabilities.contains(.allowsReparenting) {
      result.insert(.allowsReparenting)
    }
    if metadata.capabilities.contains(.allowsDeleting) {
      result.insert(.allowsDeleting)
    }
    if metadata.capabilities.contains(.allowsAddingSubItems) {
      result.insert(.allowsAddingSubItems)
    }
    if metadata.capabilities.contains(.allowsContentEnumerating) {
      result.insert(.allowsContentEnumerating)
    }
    return result
  }

  public var contentPolicy: NSFileProviderContentPolicy {
    resolvedContentPolicy
  }

  /// Constructs an unchanged item for local-only metadata no-op `modifyItem` responses
  /// without requiring a network round-trip.
  public static func metadataNoOpItem(
    basedOn item: NSFileProviderItem,
    baseVersion: NSFileProviderItemVersion,
    cachedRecord: CachedDriveItemRecord?,
    writeEnabled: Bool,
    contentPolicy: NSFileProviderContentPolicy,
    decorations: [NSFileProviderItemDecorationIdentifier] = []
  ) -> OutpostDriveFileProviderItem {
    let coreId = item.itemIdentifier == .rootContainer
      ? FileProviderConstants.rootIdentifier
      : item.itemIdentifier.rawValue
    let coreParentId = item.parentItemIdentifier == .rootContainer
      ? FileProviderConstants.rootIdentifier
      : item.parentItemIdentifier.rawValue
    let isFolder = cachedRecord?.isFolder
      ?? (item.contentType?.conforms(to: .directory) ?? false)
    let filename = cachedRecord?.name ?? item.filename
    let writeETag = cachedRecord?.writeETag
      ?? FileProviderItemMetadata.extractWriteETag(fromContentVersion: baseVersion.contentVersion)
    let utTypeId = item.contentType?.identifier
      ?? FileProviderItemMetadata.resolveUTTypeIdentifier(
        isFolder: isFolder,
        mimeType: cachedRecord?.mimeType,
        filename: filename
      )
    let capabilities = FileProviderItemMetadata.capabilitiesFor(
      isFolder: isFolder,
      isRoot: coreId == FileProviderConstants.rootIdentifier,
      writeEnabled: writeEnabled
    )
    let metadata = FileProviderItemMetadata(
      itemIdentifier: coreId,
      parentItemIdentifier: cachedRecord?.parentId ?? coreParentId,
      filename: filename,
      isFolder: isFolder,
      documentSize: isFolder ? nil : item.documentSize??.int64Value,
      contentModificationDate: item.contentModificationDate ?? nil,
      mimeType: cachedRecord?.mimeType,
      utTypeIdentifier: utTypeId,
      writeETag: writeETag,
      contentVersion: baseVersion.contentVersion,
      metadataVersion: baseVersion.metadataVersion,
      capabilities: capabilities
    )
    return OutpostDriveFileProviderItem(
      metadata: metadata,
      contentPolicy: contentPolicy,
      decorations: decorations,
      overrideItemVersion: baseVersion,
      overrideContentType: item.contentType
    )
  }
}
