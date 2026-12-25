import CryptoKit
import Foundation
import OutpostAuthStoreCore

/// Persisted custom PEM CA certificate document stored atomically in the backup-excluded
/// App Group container so `.app`, `.appex`, and CLI share identical private-PKI TLS anchors
/// alongside the macOS system root store (never disabling TLS verification).
public struct CustomCACertificateDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let pem: String
  public let certificateCount: Int
  public let sha256Fingerprints: [String]
  public let sourceFilename: String?
  public let importedAt: String

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case pem
    case certificateCount = "certificate_count"
    case sha256Fingerprints = "sha256_fingerprints"
    case sourceFilename = "source_filename"
    case importedAt = "imported_at"
  }

  public init(
    schemaVersion: Int = CustomCACertificateDocument.supportedSchemaVersion,
    pem: String,
    certificateCount: Int,
    sha256Fingerprints: [String],
    sourceFilename: String? = nil,
    importedAt: String
  ) {
    self.schemaVersion = schemaVersion
    self.pem = pem
    self.certificateCount = certificateCount
    self.sha256Fingerprints = sha256Fingerprints
    self.sourceFilename = sourceFilename
    self.importedAt = importedAt
  }
}

/// Cross-process atomic store for custom PEM CA certificates wired directly into
/// `OutpostURLSessionFactory`.
public final class OutpostDriveCustomCAStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<CustomCACertificateDocument>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.customCACertificateURL,
      lockFileURL: layout.lockURL(named: "custom-ca")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<CustomCACertificateDocument> {
    storage.readStatus()
  }

  public func load() -> CustomCACertificateDocument? {
    storage.read()
  }

  public func loadChecked() throws -> CustomCACertificateDocument? {
    try storage.readChecked()
  }

  /// Validates every X.509 certificate block in `pemString` via `OutpostTLSTrustConfiguration`
  /// before atomically persisting the PEM into the backup-excluded App Group container.
  @discardableResult
  public func importPEMString(
    _ pemString: String,
    sourceFilename: String? = nil,
    now: String = OutpostISO8601.format()
  ) throws -> CustomCACertificateDocument {
    let trimmed = pemString.trimmingCharacters(in: .whitespacesAndNewlines)
    let trustConfig = try OutpostTLSTrustConfiguration(pemString: trimmed)
    let fingerprints = trustConfig.additionalAnchorCertificatesDER.map { der in
      SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined()
    }
    let cleanFilename = sourceFilename?.trimmingCharacters(in: .whitespacesAndNewlines)
    let document = CustomCACertificateDocument(
      pem: trimmed + "\n",
      certificateCount: trustConfig.additionalAnchorCertificatesDER.count,
      sha256Fingerprints: fingerprints,
      sourceFilename: (cleanFilename?.isEmpty == false) ? cleanFilename : nil,
      importedAt: now
    )
    try storage.write(document)
    return document
  }

  @discardableResult
  public func importPEMData(
    _ data: Data,
    sourceFilename: String? = nil,
    now: String = OutpostISO8601.format()
  ) throws -> CustomCACertificateDocument {
    guard let text = String(data: data, encoding: .utf8) else {
      throw OutpostTLSTrustError.unreadablePEMData
    }
    return try importPEMString(text, sourceFilename: sourceFilename, now: now)
  }

  @discardableResult
  public func importPEMFile(
    at fileURL: URL,
    now: String = OutpostISO8601.format()
  ) throws -> CustomCACertificateDocument {
    let data = try Data(contentsOf: fileURL)
    return try importPEMData(data, sourceFilename: fileURL.lastPathComponent, now: now)
  }

  /// Loads the effective `OutpostTLSTrustConfiguration` (OS roots + persisted custom CA
  /// anchors if configured). Fails closed by throwing on a corrupted store file or invalid PEM.
  public func loadTrustConfiguration() throws -> OutpostTLSTrustConfiguration {
    guard let doc = try storage.readChecked() else {
      return .systemDefault
    }
    return try OutpostTLSTrustConfiguration(pemString: doc.pem)
  }

  /// Builds an `OutpostURLSessionFactory` configured with the persisted custom CA trust anchors.
  public func makeSessionFactory(protocolClasses: [AnyClass]? = nil) throws -> OutpostURLSessionFactory {
    let trustConfig = try loadTrustConfiguration()
    return OutpostURLSessionFactory(
      trustConfiguration: trustConfig,
      protocolClasses: protocolClasses
    )
  }

  @discardableResult
  public func quarantineCorruptedFile(token: String = UUID().uuidString.lowercased()) throws -> URL? {
    try storage.quarantineCorruptedFile(token: token)
  }

  public func clear() throws {
    try storage.clear()
  }
}

/// Delegates every session creation and trust-configuration read to the latest
/// `OutpostDriveCustomCAStore` trust anchors so importing, changing, or clearing
/// a custom PEM CA certificate takes effect immediately across `.app`, `.appex`,
/// and CLI without restarting any process.
public final class DynamicCustomCASessionFactory: OutpostURLSessionFactoring, @unchecked Sendable {
  public let customCAStore: OutpostDriveCustomCAStore
  private let protocolClasses: [AnyClass]?

  public init(
    customCAStore: OutpostDriveCustomCAStore,
    protocolClasses: [AnyClass]? = nil
  ) {
    self.customCAStore = customCAStore
    self.protocolClasses = protocolClasses
  }

  public var trustConfiguration: OutpostTLSTrustConfiguration {
    (try? customCAStore.loadTrustConfiguration()) ?? .systemDefault
  }

  public func makeConfiguration(options: OutpostURLSessionOptions) -> URLSessionConfiguration {
    resolveFactory().makeConfiguration(options: options)
  }

  public func makeTrustDelegate() -> OutpostTLSTrustSessionDelegate {
    resolveFactory().makeTrustDelegate()
  }

  public func makeSession(
    options: OutpostURLSessionOptions,
    delegate: URLSessionDelegate?,
    delegateQueue: OperationQueue?
  ) -> URLSession {
    resolveFactory().makeSession(options: options, delegate: delegate, delegateQueue: delegateQueue)
  }

  private func resolveFactory() -> OutpostURLSessionFactory {
    if let loaded = try? customCAStore.makeSessionFactory(protocolClasses: protocolClasses) {
      return loaded
    }
    return OutpostURLSessionFactory(
      trustConfiguration: .systemDefault,
      protocolClasses: protocolClasses
    )
  }
}
