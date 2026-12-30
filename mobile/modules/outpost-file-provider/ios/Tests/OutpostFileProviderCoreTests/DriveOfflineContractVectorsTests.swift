import CryptoKit
import Foundation
import Network
import XCTest

@testable import OutpostAuthStoreCore
@testable import OutpostFileProviderCore
@testable import OutpostTusCore

// MARK: - Declarative Contract Vector JSON Model

private let defaultNowRFC3339 = "2026-12-01T12:00:00Z"
private let defaultMaxDrainPasses = 16
private let contractAccessToken = "contract-vector-access-token"
private let contractUserId = "usr_contract_test"
private let contractModernCapabilities = [
  "drive_write_etag",
  "drive_mutation_preconditions",
  "drive_content_sha256",
  "drive_device_attribution",
]

private enum KnownVectorTier: String, CaseIterable {
  case coreReplay = "core_replay"
  case tusWire = "tus_wire"
  case conflictResolution = "conflict_resolution"
  case mobileCapabilityGate = "mobile_capability_gate"

  var isSwiftTier: Bool {
    switch self {
    case .coreReplay, .tusWire, .mobileCapabilityGate:
      return true
    case .conflictResolution:
      return false
    }
  }
}

private enum JSONValue: Codable, Equatable, Sendable {
  case null
  case bool(Bool)
  case int(Int64)
  case double(Double)
  case string(String)
  case array([JSONValue])
  case object([String: JSONValue])

  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if container.decodeNil() {
      self = .null
    } else if let b = try? container.decode(Bool.self) {
      self = .bool(b)
    } else if let i = try? container.decode(Int64.self) {
      self = .int(i)
    } else if let d = try? container.decode(Double.self) {
      self = .double(d)
    } else if let s = try? container.decode(String.self) {
      self = .string(s)
    } else if let a = try? container.decode([JSONValue].self) {
      self = .array(a)
    } else if let o = try? container.decode([String: JSONValue].self) {
      self = .object(o)
    } else {
      throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
    }
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .null:
      try container.encodeNil()
    case .bool(let b):
      try container.encode(b)
    case .int(let i):
      try container.encode(i)
    case .double(let d):
      try container.encode(d)
    case .string(let s):
      try container.encode(s)
    case .array(let a):
      try container.encode(a)
    case .object(let o):
      try container.encode(o)
    }
  }

  var stringValue: String? {
    if case .string(let s) = self { return s }
    return nil
  }

  var intValue: Int64? {
    if case .int(let i) = self { return i }
    return nil
  }

  var objectValue: [String: JSONValue]? {
    if case .object(let o) = self { return o }
    return nil
  }

  var arrayValue: [JSONValue]? {
    if case .array(let a) = self { return a }
    return nil
  }

  subscript(key: String) -> JSONValue? {
    objectValue?[key]
  }

  func toFoundationObject() -> Any {
    switch self {
    case .null: return NSNull()
    case .bool(let b): return b
    case .int(let i): return i
    case .double(let d): return d
    case .string(let s): return s
    case .array(let a): return a.map { $0.toFoundationObject() }
    case .object(let o): return o.mapValues { $0.toFoundationObject() }
    }
  }

  static func from(data: Data) -> JSONValue? {
    try? JSONDecoder().decode(JSONValue.self, from: data)
  }

  func encodedData() -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return (try? encoder.encode(self)) ?? Data()
  }

  func subsetMatches(_ actual: JSONValue) -> Bool {
    switch (self, actual) {
    case (.object(let expMap), .object(let actMap)):
      return expMap.allSatisfy { key, expVal in
        guard let actVal = actMap[key] else { return false }
        return expVal.subsetMatches(actVal)
      }
    case (.array(let expArr), .array(let actArr)):
      guard expArr.count == actArr.count else { return false }
      return zip(expArr, actArr).allSatisfy { $0.subsetMatches($1) }
    case (.int(let e), .double(let a)):
      return Double(e) == a
    case (.double(let e), .int(let a)):
      return e == Double(a)
    default:
      return self == actual
    }
  }
}

private struct ContractVector: Decodable {
  let metadata: VectorMetadata
  let initialState: InitialState
  let scriptedServer: ScriptedServer
  let actions: [VectorAction]?
  let expected: ExpectedOutcome

  private enum CodingKeys: String, CodingKey {
    case metadata
    case initialState = "initial_state"
    case scriptedServer = "scripted_server"
    case actions
    case expected
  }
}

private struct VectorMetadata: Decodable {
  let id: String
  let title: String
  let description: String
  let tier: String
  let capabilities: [String]?
  let uploadLimits: UploadLimits?
  let deviceName: String?
  let now: String?

  private enum CodingKeys: String, CodingKey {
    case id, title, description, tier, capabilities
    case uploadLimits = "upload_limits"
    case deviceName = "device_name"
    case now
  }
}

private struct UploadLimits: Decodable {
  let simpleUploadMaxBytes: Int64?
  let tusChunkSizeBytes: Int?

  private enum CodingKeys: String, CodingKey {
    case simpleUploadMaxBytes = "simple_upload_max_bytes"
    case tusChunkSizeBytes = "tus_chunk_size_bytes"
  }
}

private struct InitialState: Decodable {
  let remoteItems: [InitialRemoteItem]
  let stagedFiles: [InitialStagedFile]
  let pendingChanges: [InitialPendingChange]

  private enum CodingKeys: String, CodingKey {
    case remoteItems = "remote_items"
    case stagedFiles = "staged_files"
    case pendingChanges = "pending_changes"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    remoteItems = try c.decodeIfPresent([InitialRemoteItem].self, forKey: .remoteItems) ?? []
    stagedFiles = try c.decodeIfPresent([InitialStagedFile].self, forKey: .stagedFiles) ?? []
    pendingChanges = try c.decode([InitialPendingChange].self, forKey: .pendingChanges)
  }
}

private struct InitialRemoteItem: Decodable {
  let id: String
  let parentId: String?
  let name: String
  let kind: String
  let sizeBytes: Int64?
  let path: String
  let mimeType: String?
  let writeEtag: String?
  let contentSha256: String?
  let contentUtf8: String?
  let contentBase64: String?
  let modifiedAt: String?
  let lastModifiedDeviceName: String?
  let lastModifiedSource: String?
  let starred: Bool
  let hidden: Bool
  let tags: [String]

  private enum CodingKeys: String, CodingKey {
    case id
    case parentId = "parent_id"
    case name, kind
    case sizeBytes = "size_bytes"
    case path
    case mimeType = "mime_type"
    case writeEtag = "write_etag"
    case contentSha256 = "content_sha256"
    case contentUtf8 = "content_utf8"
    case contentBase64 = "content_base64"
    case modifiedAt = "modified_at"
    case lastModifiedDeviceName = "last_modified_device_name"
    case lastModifiedSource = "last_modified_source"
    case starred, hidden, tags
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    parentId = try c.decodeIfPresent(String.self, forKey: .parentId)
    name = try c.decode(String.self, forKey: .name)
    kind = try c.decode(String.self, forKey: .kind)
    sizeBytes = try c.decodeIfPresent(Int64.self, forKey: .sizeBytes)
    path = try c.decode(String.self, forKey: .path)
    mimeType = try c.decodeIfPresent(String.self, forKey: .mimeType)
    writeEtag = try c.decodeIfPresent(String.self, forKey: .writeEtag)
    contentSha256 = try c.decodeIfPresent(String.self, forKey: .contentSha256)
    contentUtf8 = try c.decodeIfPresent(String.self, forKey: .contentUtf8)
    contentBase64 = try c.decodeIfPresent(String.self, forKey: .contentBase64)
    modifiedAt = try c.decodeIfPresent(String.self, forKey: .modifiedAt)
    lastModifiedDeviceName = try c.decodeIfPresent(String.self, forKey: .lastModifiedDeviceName)
    lastModifiedSource = try c.decodeIfPresent(String.self, forKey: .lastModifiedSource)
    starred = try c.decodeIfPresent(Bool.self, forKey: .starred) ?? false
    hidden = try c.decodeIfPresent(Bool.self, forKey: .hidden) ?? false
    tags = try c.decodeIfPresent([String].self, forKey: .tags) ?? []
  }

  func toDriveItem() -> FileProviderDriveItem {
    FileProviderDriveItem(
      id: id,
      parentId: parentId,
      name: name,
      kind: kind,
      sizeBytes: sizeBytes ?? 0,
      modifiedAt: modifiedAt,
      path: path,
      mimeType: mimeType,
      writeETag: writeEtag,
      contentSha256: contentSha256,
      lastModifiedDeviceName: lastModifiedDeviceName,
      lastModifiedSource: lastModifiedSource,
      starred: starred,
      hidden: hidden
    )
  }

  func toObservationalJSON() -> JSONValue {
    var obj: [String: JSONValue] = [
      "id": .string(id),
      "name": .string(name),
      "kind": .string(kind),
      "size_bytes": .int(sizeBytes ?? 0),
      "path": .string(path),
      "starred": .bool(starred),
      "hidden": .bool(hidden),
    ]
    if let parentId { obj["parent_id"] = .string(parentId) }
    if let mimeType { obj["mime_type"] = .string(mimeType) }
    if let writeEtag { obj["write_etag"] = .string(writeEtag) }
    if let contentSha256 { obj["content_sha256"] = .string(contentSha256) }
    if let modifiedAt { obj["modified_at"] = .string(modifiedAt) }
    if let lastModifiedDeviceName { obj["last_modified_device_name"] = .string(lastModifiedDeviceName) }
    if let lastModifiedSource { obj["last_modified_source"] = .string(lastModifiedSource) }
    return .object(obj)
  }

  func decodedBytes() -> Data? {
    if let utf8 = contentUtf8 {
      return Data(utf8.utf8)
    }
    if let b64 = contentBase64 {
      return Data(base64Encoded: b64)
    }
    return nil
  }
}

private struct InitialStagedFile: Decodable {
  let ref: String
  let contentUtf8: String?
  let contentBase64: String?
  let contentSha256: String?
  let mimeType: String?

  private enum CodingKeys: String, CodingKey {
    case ref
    case contentUtf8 = "content_utf8"
    case contentBase64 = "content_base64"
    case contentSha256 = "content_sha256"
    case mimeType = "mime_type"
  }

  func decodedBytes() throws -> Data {
    if let utf8 = contentUtf8 {
      return Data(utf8.utf8)
    }
    if let b64 = contentBase64, let data = Data(base64Encoded: b64) {
      return data
    }
    throw NSError(domain: "ContractVector", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid staged file \(ref)"])
  }
}

private struct InitialPendingChange: Decodable {
  let id: String
  let op: String
  let itemId: String
  let parentId: String?
  let destinationParentId: String?
  let name: String?
  let previousName: String?
  let stagedFileRef: String?
  let baseWriteEtag: String?
  let baseContentSha256: String?
  let idempotencyKey: String?
  let shareLinkConfirmed: Bool?
  let existingJobId: String?

  private enum CodingKeys: String, CodingKey {
    case id, op
    case itemId = "item_id"
    case parentId = "parent_id"
    case destinationParentId = "destination_parent_id"
    case name
    case previousName = "previous_name"
    case stagedFileRef = "staged_file_ref"
    case baseWriteEtag = "base_write_etag"
    case baseContentSha256 = "base_content_sha256"
    case idempotencyKey = "idempotency_key"
    case shareLinkConfirmed = "share_link_confirmed"
    case existingJobId = "existing_job_id"
  }
}

private struct ScriptedServer: Decodable {
  let bindings: [String: String]
  let stubs: [ServerStub]
  let jobTransitions: [JobTransition]
  let observationalDefaults: ObservationalDefaults?

  private enum CodingKeys: String, CodingKey {
    case bindings, stubs
    case jobTransitions = "job_transitions"
    case observationalDefaults = "observational_defaults"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    bindings = try c.decodeIfPresent([String: String].self, forKey: .bindings) ?? [:]
    stubs = try c.decode([ServerStub].self, forKey: .stubs)
    jobTransitions = try c.decodeIfPresent([JobTransition].self, forKey: .jobTransitions) ?? []
    observationalDefaults = try c.decodeIfPresent(ObservationalDefaults.self, forKey: .observationalDefaults)
  }
}

private struct ServerStub: Decodable, Sendable {
  let id: String
  let afterStub: String?
  let when: StubMatch
  let times: Int?
  let `repeat`: Bool
  let faultInjection: Bool
  let networkError: String?
  let respond: StubResponse?

  private enum CodingKeys: String, CodingKey {
    case id
    case afterStub = "after_stub"
    case when, times, `repeat`
    case faultInjection = "fault_injection"
    case networkError = "network_error"
    case respond
  }

  init(
    id: String,
    afterStub: String?,
    when: StubMatch,
    times: Int?,
    repeat isRepeat: Bool,
    faultInjection: Bool,
    networkError: String?,
    respond: StubResponse?
  ) {
    self.id = id
    self.afterStub = afterStub
    self.when = when
    self.times = times
    self.repeat = isRepeat
    self.faultInjection = faultInjection
    self.networkError = networkError
    self.respond = respond
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    afterStub = try c.decodeIfPresent(String.self, forKey: .afterStub)
    when = try c.decode(StubMatch.self, forKey: .when)
    times = try c.decodeIfPresent(Int.self, forKey: .times)
    `repeat` = try c.decodeIfPresent(Bool.self, forKey: .repeat) ?? false
    faultInjection = try c.decodeIfPresent(Bool.self, forKey: .faultInjection) ?? false
    networkError = try c.decodeIfPresent(String.self, forKey: .networkError)
    respond = try c.decodeIfPresent(StubResponse.self, forKey: .respond)
  }
}

private struct StubMatch: Decodable, Sendable {
  let method: String
  let path: String
  let query: [String: String]
  let headers: [String: String]
  let bodyJson: JSONValue?
  let tusMetadata: [String: String]
  let uploadLength: Int64?
  let uploadOffset: Int64?

  private enum CodingKeys: String, CodingKey {
    case method, path, query, headers
    case bodyJson = "body_json"
    case tusMetadata = "tus_metadata"
    case uploadLength = "upload_length"
    case uploadOffset = "upload_offset"
  }

  init(
    method: String,
    path: String,
    query: [String: String],
    headers: [String: String],
    bodyJson: JSONValue?,
    tusMetadata: [String: String],
    uploadLength: Int64?,
    uploadOffset: Int64?
  ) {
    self.method = method
    self.path = path
    self.query = query
    self.headers = headers
    self.bodyJson = bodyJson
    self.tusMetadata = tusMetadata
    self.uploadLength = uploadLength
    self.uploadOffset = uploadOffset
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    method = try c.decode(String.self, forKey: .method)
    path = try c.decode(String.self, forKey: .path)
    query = try c.decodeIfPresent([String: String].self, forKey: .query) ?? [:]
    headers = try c.decodeIfPresent([String: String].self, forKey: .headers) ?? [:]
    bodyJson = try c.decodeIfPresent(JSONValue.self, forKey: .bodyJson)
    tusMetadata = try c.decodeIfPresent([String: String].self, forKey: .tusMetadata) ?? [:]
    uploadLength = try c.decodeIfPresent(Int64.self, forKey: .uploadLength)
    uploadOffset = try c.decodeIfPresent(Int64.self, forKey: .uploadOffset)
  }
}

private struct StubResponse: Decodable, Sendable {
  let status: Int
  let headers: [String: String]
  let bodyJson: JSONValue?
  let bodyRaw: String?
  let bodyBase64: String?

  private enum CodingKeys: String, CodingKey {
    case status, headers
    case bodyJson = "body_json"
    case bodyRaw = "body_raw"
    case bodyBase64 = "body_base64"
  }

  init(
    status: Int,
    headers: [String: String],
    bodyJson: JSONValue?,
    bodyRaw: String?,
    bodyBase64: String?
  ) {
    self.status = status
    self.headers = headers
    self.bodyJson = bodyJson
    self.bodyRaw = bodyRaw
    self.bodyBase64 = bodyBase64
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    status = try c.decode(Int.self, forKey: .status)
    headers = try c.decodeIfPresent([String: String].self, forKey: .headers) ?? [:]
    bodyJson = try c.decodeIfPresent(JSONValue.self, forKey: .bodyJson)
    bodyRaw = try c.decodeIfPresent(String.self, forKey: .bodyRaw)
    bodyBase64 = try c.decodeIfPresent(String.self, forKey: .bodyBase64)
  }
}

private struct JobTransition: Decodable, Sendable {
  let jobId: String
  let kind: String
  let operation: String?
  let itemName: String?
  let minJobLookups: Int?
  let steps: [JobStep]

  private enum CodingKeys: String, CodingKey {
    case jobId = "job_id"
    case kind, operation
    case itemName = "item_name"
    case minJobLookups = "min_job_lookups"
    case steps
  }
}

private struct JobStep: Decodable, Sendable {
  let status: String?
  let httpStatus: Int?
  let faultInjection: Bool
  let errorCode: String?
  let attempts: Int?
  let maxAttempts: Int?
  let lastError: String?
  let progress: JSONValue?
  let `repeat`: Bool

  private enum CodingKeys: String, CodingKey {
    case status
    case httpStatus = "http_status"
    case faultInjection = "fault_injection"
    case errorCode = "error_code"
    case attempts
    case maxAttempts = "max_attempts"
    case lastError = "last_error"
    case progress, `repeat`
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    status = try c.decodeIfPresent(String.self, forKey: .status)
    httpStatus = try c.decodeIfPresent(Int.self, forKey: .httpStatus)
    faultInjection = try c.decodeIfPresent(Bool.self, forKey: .faultInjection) ?? false
    errorCode = try c.decodeIfPresent(String.self, forKey: .errorCode)
    attempts = try c.decodeIfPresent(Int.self, forKey: .attempts)
    maxAttempts = try c.decodeIfPresent(Int.self, forKey: .maxAttempts)
    lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
    progress = try c.decodeIfPresent(JSONValue.self, forKey: .progress)
    `repeat` = try c.decodeIfPresent(Bool.self, forKey: .repeat) ?? false
  }
}

private struct ObservationalDefaults: Decodable {
  let driveJobs: [JSONValue]?
  let items: [JSONValue]?
  let strictUnmatchedMutations: Bool?

  private enum CodingKeys: String, CodingKey {
    case driveJobs = "drive_jobs"
    case items
    case strictUnmatchedMutations = "strict_unmatched_mutations"
  }
}

private enum VectorAction: Decodable {
  case drainUntilQuiescent(maxPasses: Int?, expect: ExpectedOutcome?)
  case confirmShareLinkHold(itemId: String)
  case cancelShareLinkHold(itemId: String)
  case resolveConflict(itemId: String, resolution: String, deviceName: String?)
  case upgradeCapabilities(capabilities: [String])

  private enum CodingKeys: String, CodingKey {
    case type
    case maxPasses = "max_passes"
    case expect
    case itemId = "item_id"
    case resolution
    case deviceName = "device_name"
    case capabilities
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let type = try c.decode(String.self, forKey: .type)
    switch type {
    case "drain_until_quiescent":
      self = .drainUntilQuiescent(
        maxPasses: try c.decodeIfPresent(Int.self, forKey: .maxPasses),
        expect: try c.decodeIfPresent(ExpectedOutcome.self, forKey: .expect)
      )
    case "confirm_share_link_hold":
      self = .confirmShareLinkHold(itemId: try c.decode(String.self, forKey: .itemId))
    case "cancel_share_link_hold":
      self = .cancelShareLinkHold(itemId: try c.decode(String.self, forKey: .itemId))
    case "resolve_conflict":
      self = .resolveConflict(
        itemId: try c.decode(String.self, forKey: .itemId),
        resolution: try c.decode(String.self, forKey: .resolution),
        deviceName: try c.decodeIfPresent(String.self, forKey: .deviceName)
      )
    case "upgrade_capabilities":
      self = .upgradeCapabilities(capabilities: try c.decode([String].self, forKey: .capabilities))
    default:
      throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "Unknown action type \(type)")
    }
  }
}

private struct ExpectedOutcome: Decodable {
  let requestOrder: [OrderEdge]
  let mustCall: [CallCountExpectation]
  let mustNotCall: [ForbiddenCall]
  let headerInvariants: [HeaderInvariant]
  let changeOutcomes: [ChangeOutcome]
  let conflicts: [ConflictExpectation]
  let expectNoConflicts: Bool?
  let shareLinkHolds: [ShareLinkHoldExpectation]
  let finalItems: [FinalItemExpectation]
  let instanceReachable: Bool?

  private enum CodingKeys: String, CodingKey {
    case requestOrder = "request_order"
    case mustCall = "must_call"
    case mustNotCall = "must_not_call"
    case headerInvariants = "header_invariants"
    case changeOutcomes = "change_outcomes"
    case conflicts
    case expectNoConflicts = "expect_no_conflicts"
    case shareLinkHolds = "share_link_holds"
    case finalItems = "final_items"
    case instanceReachable = "instance_reachable"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    requestOrder = try c.decodeIfPresent([OrderEdge].self, forKey: .requestOrder) ?? []
    mustCall = try c.decodeIfPresent([CallCountExpectation].self, forKey: .mustCall) ?? []
    mustNotCall = try c.decodeIfPresent([ForbiddenCall].self, forKey: .mustNotCall) ?? []
    headerInvariants = try c.decodeIfPresent([HeaderInvariant].self, forKey: .headerInvariants) ?? []
    changeOutcomes = try c.decodeIfPresent([ChangeOutcome].self, forKey: .changeOutcomes) ?? []
    conflicts = try c.decodeIfPresent([ConflictExpectation].self, forKey: .conflicts) ?? []
    expectNoConflicts = try c.decodeIfPresent(Bool.self, forKey: .expectNoConflicts)
    shareLinkHolds = try c.decodeIfPresent([ShareLinkHoldExpectation].self, forKey: .shareLinkHolds) ?? []
    finalItems = try c.decodeIfPresent([FinalItemExpectation].self, forKey: .finalItems) ?? []
    instanceReachable = try c.decodeIfPresent(Bool.self, forKey: .instanceReachable)
  }
}

private struct OrderEdge: Decodable {
  let before: String
  let beforeOccurrence: Int?
  let after: String
  let afterOccurrence: Int?

  private enum CodingKeys: String, CodingKey {
    case before
    case beforeOccurrence = "before_occurrence"
    case after
    case afterOccurrence = "after_occurrence"
  }
}

private struct CallCountExpectation: Decodable {
  let stubId: String
  let calls: Int?
  let minCalls: Int?
  let maxCalls: Int?

  private enum CodingKeys: String, CodingKey {
    case stubId = "stub_id"
    case calls
    case minCalls = "min_calls"
    case maxCalls = "max_calls"
  }
}

private struct ForbiddenCall: Decodable {
  let method: String
  let path: String
}

private enum HeaderInvariant: Decodable {
  case headerEquals(stubId: String, occurrence: Int?, header: String, value: String)
  case headerPresent(stubId: String, occurrence: Int?, header: String)
  case headerAbsent(stubId: String, occurrence: Int?, header: String)
  case jsonFieldEquals(stubId: String, occurrence: Int?, path: String, value: JSONValue)
  case idempotencyKeyReused(firstStubId: String, firstOccurrence: Int?, secondStubId: String, secondOccurrence: Int?)
  case idempotencyKeyRotated(firstStubId: String, firstOccurrence: Int?, secondStubId: String, secondOccurrence: Int?)

  private enum CodingKeys: String, CodingKey {
    case kind
    case stubId = "stub_id"
    case occurrence, header, value, path
    case firstStubId = "first_stub_id"
    case firstOccurrence = "first_occurrence"
    case secondStubId = "second_stub_id"
    case secondOccurrence = "second_occurrence"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let kind = try c.decode(String.self, forKey: .kind)
    switch kind {
    case "header_equals":
      self = .headerEquals(
        stubId: try c.decode(String.self, forKey: .stubId),
        occurrence: try c.decodeIfPresent(Int.self, forKey: .occurrence),
        header: try c.decode(String.self, forKey: .header),
        value: try c.decode(String.self, forKey: .value)
      )
    case "header_present":
      self = .headerPresent(
        stubId: try c.decode(String.self, forKey: .stubId),
        occurrence: try c.decodeIfPresent(Int.self, forKey: .occurrence),
        header: try c.decode(String.self, forKey: .header)
      )
    case "header_absent":
      self = .headerAbsent(
        stubId: try c.decode(String.self, forKey: .stubId),
        occurrence: try c.decodeIfPresent(Int.self, forKey: .occurrence),
        header: try c.decode(String.self, forKey: .header)
      )
    case "json_field_equals":
      self = .jsonFieldEquals(
        stubId: try c.decode(String.self, forKey: .stubId),
        occurrence: try c.decodeIfPresent(Int.self, forKey: .occurrence),
        path: try c.decode(String.self, forKey: .path),
        value: try c.decode(JSONValue.self, forKey: .value)
      )
    case "idempotency_key_reused":
      self = .idempotencyKeyReused(
        firstStubId: try c.decode(String.self, forKey: .firstStubId),
        firstOccurrence: try c.decodeIfPresent(Int.self, forKey: .firstOccurrence),
        secondStubId: try c.decode(String.self, forKey: .secondStubId),
        secondOccurrence: try c.decodeIfPresent(Int.self, forKey: .secondOccurrence)
      )
    case "idempotency_key_rotated":
      self = .idempotencyKeyRotated(
        firstStubId: try c.decode(String.self, forKey: .firstStubId),
        firstOccurrence: try c.decodeIfPresent(Int.self, forKey: .firstOccurrence),
        secondStubId: try c.decode(String.self, forKey: .secondStubId),
        secondOccurrence: try c.decodeIfPresent(Int.self, forKey: .secondOccurrence)
      )
    default:
      throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "Unknown header invariant \(kind)")
    }
  }
}

private struct EngineClassOutcome: Decodable {
  let interactive: String
  let headlessExtension: String

  private enum CodingKeys: String, CodingKey {
    case interactive
    case headlessExtension = "headless_extension"
  }
}

private struct ChangeOutcome: Decodable {
  let changeId: String
  let status: String?
  let engineClassOutcome: EngineClassOutcome?
  let jobIdCleared: Bool?
  let idempotencyKeyRotated: Bool?

  private enum CodingKeys: String, CodingKey {
    case changeId = "change_id"
    case status
    case engineClassOutcome = "engine_class_outcome"
    case jobIdCleared = "job_id_cleared"
    case idempotencyKeyRotated = "idempotency_key_rotated"
  }
}

private struct ConflictExpectation: Decodable {
  let itemId: String
  let kind: String
  let state: String?
  let remoteWriteEtag: String?
  let lastModifiedDeviceName: String?
  let lastModifiedSource: String?
  let strandedChildren: [String]?

  private enum CodingKeys: String, CodingKey {
    case itemId = "item_id"
    case kind, state
    case remoteWriteEtag = "remote_write_etag"
    case lastModifiedDeviceName = "last_modified_device_name"
    case lastModifiedSource = "last_modified_source"
    case strandedChildren = "stranded_children"
  }
}

private struct ShareLinkHoldExpectation: Decodable {
  let itemId: String
  let state: String
  let activeShareCount: Int?

  private enum CodingKeys: String, CodingKey {
    case itemId = "item_id"
    case state
    case activeShareCount = "active_share_count"
  }
}

private struct FinalItemExpectation: Decodable {
  let logicalId: String?
  let serverId: String?
  /// `.none` = omitted from JSON; `.some(nil)` = explicit JSON `null`; `.some(id)` = non-null parent ID.
  let parentId: String??
  let name: String?
  let kind: String?
  let writeEtag: String?
  let contentSha256: String?
  let contentUtf8: String?
  let trashed: Bool?
  let tags: [String]?
  let conflictCopyOf: String?

  private enum CodingKeys: String, CodingKey {
    case logicalId = "logical_id"
    case serverId = "server_id"
    case parentId = "parent_id"
    case name, kind
    case writeEtag = "write_etag"
    case contentSha256 = "content_sha256"
    case contentUtf8 = "content_utf8"
    case trashed, tags
    case conflictCopyOf = "conflict_copy_of"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    logicalId = try c.decodeIfPresent(String.self, forKey: .logicalId)
    serverId = try c.decodeIfPresent(String.self, forKey: .serverId)
    if c.contains(.parentId) {
      parentId = .some(try c.decodeIfPresent(String.self, forKey: .parentId))
    } else {
      parentId = .none
    }
    name = try c.decodeIfPresent(String.self, forKey: .name)
    kind = try c.decodeIfPresent(String.self, forKey: .kind)
    writeEtag = try c.decodeIfPresent(String.self, forKey: .writeEtag)
    contentSha256 = try c.decodeIfPresent(String.self, forKey: .contentSha256)
    contentUtf8 = try c.decodeIfPresent(String.self, forKey: .contentUtf8)
    trashed = try c.decodeIfPresent(Bool.self, forKey: .trashed)
    tags = try c.decodeIfPresent([String].self, forKey: .tags)
    conflictCopyOf = try c.decodeIfPresent(String.self, forKey: .conflictCopyOf)
  }
}

// MARK: - Template Expansion & Helpers

private func expandTemplate(_ input: String, bindings: [String: String]) throws -> String {
  var result = ""
  var rest = input[...]
  while let openRange = rest.range(of: "{{") {
    result.append(contentsOf: rest[..<openRange.lowerBound])
    let afterOpen = rest[openRange.upperBound...]
    guard let closeRange = afterOpen.range(of: "}}") else {
      result.append(contentsOf: rest[openRange.lowerBound...])
      return result
    }
    let key = String(afterOpen[..<closeRange.lowerBound])
    guard let bound = bindings[key] else {
      throw NSError(
        domain: "ContractVector",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "Unresolved template placeholder {{\(key)}}"]
      )
    }
    result.append(bound)
    rest = afterOpen[closeRange.upperBound...]
  }
  result.append(contentsOf: rest)
  return result
}

private func expandTemplate(_ value: JSONValue, bindings: [String: String]) throws -> JSONValue {
  switch value {
  case .string(let s):
    return .string(try expandTemplate(s, bindings: bindings))
  case .array(let arr):
    return .array(try arr.map { try expandTemplate($0, bindings: bindings) })
  case .object(let map):
    var out: [String: JSONValue] = [:]
    out.reserveCapacity(map.count)
    for (k, v) in map {
      let expandedKey = try expandTemplate(k, bindings: bindings)
      out[expandedKey] = try expandTemplate(v, bindings: bindings)
    }
    return .object(out)
  default:
    return value
  }
}

private func expandStub(_ stub: ServerStub, bindings: [String: String]) throws -> ServerStub {
  let expandedQuery = try Dictionary(
    uniqueKeysWithValues: stub.when.query.map { (try expandTemplate($0.key, bindings: bindings), try expandTemplate($0.value, bindings: bindings)) }
  )
  let expandedHeaders = try Dictionary(
    uniqueKeysWithValues: stub.when.headers.map { ($0.key, try expandTemplate($0.value, bindings: bindings)) }
  )
  let expandedTusMeta = try Dictionary(
    uniqueKeysWithValues: stub.when.tusMetadata.map { ($0.key, try expandTemplate($0.value, bindings: bindings)) }
  )
  let expandedBody = try stub.when.bodyJson.map { try expandTemplate($0, bindings: bindings) }
  let expandedMatch = StubMatch(
    method: stub.when.method,
    path: try expandTemplate(stub.when.path, bindings: bindings),
    query: expandedQuery,
    headers: expandedHeaders,
    bodyJson: expandedBody,
    tusMetadata: expandedTusMeta,
    uploadLength: stub.when.uploadLength,
    uploadOffset: stub.when.uploadOffset
  )
  let expandedResp: StubResponse? = try stub.respond.map { resp in
    let respHeaders = try Dictionary(
      uniqueKeysWithValues: resp.headers.map { ($0.key, try expandTemplate($0.value, bindings: bindings)) }
    )
    return StubResponse(
      status: resp.status,
      headers: respHeaders,
      bodyJson: try resp.bodyJson.map { try expandTemplate($0, bindings: bindings) },
      bodyRaw: try resp.bodyRaw.map { try expandTemplate($0, bindings: bindings) },
      bodyBase64: resp.bodyBase64
    )
  }
  return ServerStub(
    id: stub.id,
    afterStub: stub.afterStub,
    when: expandedMatch,
    times: stub.times,
    repeat: stub.repeat,
    faultInjection: stub.faultInjection,
    networkError: stub.networkError,
    respond: expandedResp
  )
}

private func sha256Hex(_ data: Data) -> String {
  SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

private func parseRFC3339Date(_ raw: String) -> Date? {
  let fractional = ISO8601DateFormatter()
  fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  if let d = fractional.date(from: raw) { return d }
  let whole = ISO8601DateFormatter()
  whole.formatOptions = [.withInternetDateTime]
  return whole.date(from: raw)
}

private func parseTusMetadataHeader(_ raw: String) -> [String: String] {
  var result: [String: String] = [:]
  for entry in raw.split(separator: ",") {
    let trimmed = entry.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { continue }
    let parts = trimmed.split(separator: " ", maxSplits: 1)
    let key = String(parts[0]).trimmingCharacters(in: .whitespacesAndNewlines)
    if parts.count == 2 {
      let b64 = String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines)
      if let data = Data(base64Encoded: b64), let val = String(data: data, encoding: .utf8) {
        result[key] = val
      }
    } else {
      result[key] = ""
    }
  }
  return result
}

private func resolveDottedJSONPath(_ root: JSONValue, dottedPath: String) -> JSONValue? {
  var current: JSONValue = root
  for segment in dottedPath.split(separator: ".") {
    guard let next = current[String(segment)] else {
      return nil
    }
    current = next
  }
  return current
}

private func isMutatingMethod(_ method: String) -> Bool {
  switch method.uppercased() {
  case "POST", "PUT", "PATCH", "DELETE":
    return true
  default:
    return false
  }
}

private func httpReasonPhrase(_ status: Int) -> String {
  switch status {
  case 200: return "OK"
  case 201: return "Created"
  case 202: return "Accepted"
  case 204: return "No Content"
  case 400: return "Bad Request"
  case 401: return "Unauthorized"
  case 403: return "Forbidden"
  case 404: return "Not Found"
  case 405: return "Method Not Allowed"
  case 408: return "Request Timeout"
  case 409: return "Conflict"
  case 410: return "Gone"
  case 412: return "Precondition Failed"
  case 413: return "Payload Too Large"
  case 422: return "Unprocessable Entity"
  case 426: return "Upgrade Required"
  case 429: return "Too Many Requests"
  case 500: return "Internal Server Error"
  case 501: return "Not Implemented"
  case 502: return "Bad Gateway"
  case 503: return "Service Unavailable"
  default: return "Status"
  }
}

// MARK: - Scripted Contract Server Engine (Shared by In-Process HTTP, tus Dispatcher & NWListener Loopback)

private struct RecordedContractRequest: Sendable {
  let orderIdx: Int
  let stubId: String?
  let method: String
  let path: String
  let query: [String: String]
  let headers: [String: String] // lowercased keys
  let body: Data
}

private enum ContractDispatchResult: Sendable {
  case response(status: Int, headers: [String: String], body: Data)
  case networkError(String)
}

private final class ContractScriptedServer: @unchecked Sendable {
  private struct JobRuntimeState {
    let spec: JobTransition
    var stepIdx: Int = 0
    var lookups: Int = 0
  }

  private let lock = NSLock()
  private let stubs: [ServerStub]
  private var stubMatchCounts: [String: Int] = [:]
  private var jobs: [String: JobRuntimeState] = [:]
  private let observationalDriveJobs: [JSONValue]
  private var observationalItems: [String: JSONValue] = [:]
  private var remoteItemBytes: [String: Data] = [:]
  private let strictUnmatchedMutations: Bool
  private var recorded: [RecordedContractRequest] = []
  private var unmatchedErrors: [String] = []
  private var committedUploadServerIds: Set<String> = []
  private var uploadedBytesByServerId: [String: Data] = [:]
  private var tusBuffers: [String: Data] = [:]

  init(vector: ContractVector) throws {
    let bindings = vector.scriptedServer.bindings
    self.stubs = try vector.scriptedServer.stubs.map { try expandStub($0, bindings: bindings) }

    for jt in vector.scriptedServer.jobTransitions {
      self.jobs[jt.jobId] = JobRuntimeState(spec: jt)
    }

    for item in vector.initialState.remoteItems {
      self.observationalItems[item.id] = item.toObservationalJSON()
      if let bytes = item.decodedBytes() {
        self.remoteItemBytes[item.id] = bytes
      }
    }

    let obs = vector.scriptedServer.observationalDefaults
    if let obsItems = obs?.items {
      for raw in obsItems {
        let expanded = try expandTemplate(raw, bindings: bindings)
        if let id = expanded["id"]?.stringValue {
          self.observationalItems[id] = expanded
        }
      }
    }

    self.observationalDriveJobs = try (obs?.driveJobs ?? []).map { try expandTemplate($0, bindings: bindings) }
    self.strictUnmatchedMutations = obs?.strictUnmatchedMutations ?? true
  }

  func recordedRequests() -> [RecordedContractRequest] {
    lock.lock()
    defer { lock.unlock() }
    return recorded
  }

  func unmatchedMutations() -> [String] {
    lock.lock()
    defer { lock.unlock() }
    return unmatchedErrors
  }

  func jobLookupCount(_ jobId: String) -> Int {
    lock.lock()
    defer { lock.unlock() }
    return jobs[jobId]?.lookups ?? 0
  }

  func wasUploaded(_ serverId: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return committedUploadServerIds.contains(serverId)
  }

  func uploadedBytes(for serverId: String) -> Data? {
    lock.lock()
    defer { lock.unlock() }
    return uploadedBytesByServerId[serverId]
  }

  func dispatch(
    method rawMethod: String,
    path: String,
    query: [String: String],
    headers rawHeaders: [String: String],
    body: Data
  ) -> ContractDispatchResult {
    let method = rawMethod.uppercased()
    var headers: [String: String] = [:]
    for (k, v) in rawHeaders {
      headers[k.lowercased()] = v
    }

    lock.lock()
    defer { lock.unlock() }

    // 1. Evaluate explicit stubs in array order (respecting after_stub, times, repeat).
    for stub in stubs {
      if let afterId = stub.afterStub, (stubMatchCounts[afterId] ?? 0) == 0 {
        continue
      }
      let hits = stubMatchCounts[stub.id] ?? 0
      if !stub.repeat {
        let maxHits = stub.times ?? 1
        if hits >= maxHits {
          continue
        }
      }
      if stubMatchesLocked(stub, method: method, path: path, query: query, headers: headers, body: body) {
        stubMatchCounts[stub.id] = hits + 1
        recordLocked(stubId: stub.id, method: method, path: path, query: query, headers: headers, body: body)

        if let netErr = stub.networkError {
          return .networkError(netErr)
        }
        guard let resp = stub.respond else {
          return .response(status: 500, headers: [:], body: Data())
        }

        trackUploadedBytesLocked(method: method, path: path, headers: headers, body: body, response: resp)
        if (200...299).contains(resp.status), let bodyJson = resp.bodyJson {
          updateObservationalItemsLocked(from: bodyJson)
        }

        let (respBody, defaultCT) = encodeStubResponseBody(resp)
        var respHeaders = resp.headers
        if let ct = defaultCT, !respHeaders.keys.contains(where: { $0.lowercased() == "content-type" }) {
          respHeaders["Content-Type"] = ct
        }
        if method == "GET" && path == "/api/v1/drive/items" && resp.status == 200
          && !respHeaders.keys.contains(where: { $0.lowercased() == "x-outpost-latest-seq" })
        {
          respHeaders["X-Outpost-Latest-Seq"] = "0"
        }
        return .response(status: resp.status, headers: respHeaders, body: respBody)
      }
    }

    // 2. `GET /api/v1/jobs/{id}` translated from `job_transitions`.
    if method == "GET", path.hasPrefix("/api/v1/jobs/") {
      let jobId = String(path.dropFirst("/api/v1/jobs/".count))
      if !jobId.isEmpty && !jobId.contains("/") {
        recordLocked(stubId: nil, method: method, path: path, query: query, headers: headers, body: body)
        return dispatchJobLookupLocked(jobId: jobId)
      }
    }

    // 3. Observational defaults (still recorded so `must_not_call` catches forbidden reads!).
    recordLocked(stubId: nil, method: method, path: path, query: query, headers: headers, body: body)

    if method == "GET" && path == "/api/v1/drive/jobs" {
      let payload = JSONValue.object(["jobs": .array(observationalDriveJobs)]).encodedData()
      return .response(status: 200, headers: ["Content-Type": "application/json"], body: payload)
    }

    if method == "GET" && path == "/api/v1/drive/items" {
      let isRecursive = query["recursive"]?.lowercased() == "true"
      let parentFilter = query["parent_id"]
      let matchingItems: [JSONValue] = observationalItems.values.filter { item in
        if isRecursive { return true }
        let itemParent = item["parent_id"]?.stringValue
        if let parentFilter, !parentFilter.isEmpty {
          return itemParent == parentFilter
        }
        return itemParent == nil || itemParent?.isEmpty == true
      }
      let payload = JSONValue.object([
        "items": .array(matchingItems),
        "breadcrumbs": .array([]),
        "next_cursor": .string(""),
        "has_more": .bool(false),
      ]).encodedData()
      return .response(
        status: 200,
        headers: [
          "Content-Type": "application/json",
          "X-Outpost-Latest-Seq": "0",
        ],
        body: payload
      )
    }

    if method == "GET", path.hasPrefix("/api/v1/drive/items/") {
      let rest = String(path.dropFirst("/api/v1/drive/items/".count))
      if rest.hasSuffix("/download") {
        let itemId = String(rest.dropLast("/download".count))
        if !itemId.isEmpty && !itemId.contains("/") {
          let bytes = remoteItemBytes[itemId] ?? Data("observational-remote-bytes:\(itemId)".utf8)
          var respHeaders = ["Content-Type": "application/octet-stream"]
          if let etag = observationalItems[itemId]?["write_etag"]?.stringValue {
            respHeaders["ETag"] = etag
            respHeaders["X-Outpost-Write-ETag"] = etag
          }
          return .response(status: 200, headers: respHeaders, body: bytes)
        }
      } else if !rest.isEmpty && !rest.contains("/") {
        if let item = observationalItems[rest] {
          return .response(status: 200, headers: ["Content-Type": "application/json"], body: item.encodedData())
        }
        let notFound = JSONValue.object([
          "type": .string("urn:outpost:error:not_found"),
          "title": .string("Not Found"),
          "status": .int(404),
          "code": .string("not_found"),
          "detail": .string("Drive item not found"),
        ]).encodedData()
        return .response(status: 404, headers: ["Content-Type": "application/problem+json"], body: notFound)
      }
    }

    // 4. Unmatched request -> record failure strictly.
    if !isMutatingMethod(method) || strictUnmatchedMutations {
      let preview = String(data: body.prefix(256), encoding: .utf8) ?? "<\(body.count) bytes>"
      unmatchedErrors.append(
        "unmatched request: \(method) \(path) query=\(query) headers=\(headers) body=\(preview)"
      )
    }
    let errPayload = JSONValue.object([
      "type": .string("urn:outpost:error:unmatched_request"),
      "title": .string("Unmatched Contract Stub"),
      "status": .int(500),
      "code": .string("unmatched_request"),
      "detail": .string("No contract stub matched \(method) \(path)"),
    ]).encodedData()
    return .response(status: 500, headers: ["Content-Type": "application/problem+json"], body: errPayload)
  }

  private func recordLocked(
    stubId: String?,
    method: String,
    path: String,
    query: [String: String],
    headers: [String: String],
    body: Data
  ) {
    let idx = recorded.count
    recorded.append(
      RecordedContractRequest(
        orderIdx: idx,
        stubId: stubId,
        method: method,
        path: path,
        query: query,
        headers: headers,
        body: body
      )
    )
  }

  private func stubMatchesLocked(
    _ stub: ServerStub,
    method: String,
    path: String,
    query: [String: String],
    headers: [String: String],
    body: Data
  ) -> Bool {
    guard stub.when.method.caseInsensitiveCompare(method) == .orderedSame else { return false }
    guard stub.when.path == path else { return false }

    // Subset matching on query + create_only collision guard on simple upload.
    for (k, v) in stub.when.query {
      if query[k] != v { return false }
    }
    if method == "POST" && path == "/api/v1/drive/items/upload" && stub.when.query["collision"] == nil {
      if let actualCollision = query["collision"], actualCollision != "create_only" {
        return false
      }
    }

    // Case-insensitive subset matching on headers.
    for (k, v) in stub.when.headers {
      if headers[k.lowercased()] != v { return false }
    }

    if let expectedLen = stub.when.uploadLength {
      let actualLen = headers["upload-length"].flatMap { Int64($0.trimmingCharacters(in: .whitespaces)) }
      if actualLen != expectedLen { return false }
    }

    if let expectedOffset = stub.when.uploadOffset {
      let actualOffset = headers["upload-offset"].flatMap { Int64($0.trimmingCharacters(in: .whitespaces)) }
      if actualOffset != expectedOffset { return false }
    }

    if !stub.when.tusMetadata.isEmpty || (method == "POST" && path == "/api/v1/uploads") {
      let parsedMeta = headers["upload-metadata"].map(parseTusMetadataHeader) ?? [:]
      for (k, v) in stub.when.tusMetadata {
        if parsedMeta[k] != v { return false }
      }
      if method == "POST" && path == "/api/v1/uploads" && stub.when.tusMetadata["collision"] == nil {
        if let actualCollision = parsedMeta["collision"], actualCollision != "create_only" {
          return false
        }
      }
    }

    if let expectedBody = stub.when.bodyJson {
      guard let actualBody = JSONValue.from(data: body) else { return false }
      if !expectedBody.subsetMatches(actualBody) { return false }
    }

    return true
  }

  private func dispatchJobLookupLocked(jobId: String) -> ContractDispatchResult {
    guard var job = jobs[jobId] else {
      let body = JSONValue.object([
        "type": .string("urn:outpost:error:not_found"),
        "title": .string("Not Found"),
        "status": .int(404),
        "code": .string("not_found"),
        "detail": .string("Job not found"),
      ]).encodedData()
      return .response(status: 404, headers: ["Content-Type": "application/problem+json"], body: body)
    }

    job.lookups += 1
    let idx = min(job.stepIdx, max(0, job.spec.steps.count - 1))
    let step = job.spec.steps[idx]
    if !step.repeat && idx + 1 < job.spec.steps.count {
      job.stepIdx = idx + 1
    }
    jobs[jobId] = job

    if let httpStatus = step.httpStatus {
      let code = step.errorCode ?? "job_error"
      let body = JSONValue.object([
        "type": .string("urn:outpost:error:\(code)"),
        "title": .string(httpReasonPhrase(httpStatus)),
        "status": .int(Int64(httpStatus)),
        "code": .string(code),
        "detail": .string("Job \(jobId) returned HTTP \(httpStatus) (\(code))"),
      ]).encodedData()
      return .response(status: httpStatus, headers: ["Content-Type": "application/problem+json"], body: body)
    }

    var obj: [String: JSONValue] = [
      "id": .string(job.spec.jobId),
      "kind": .string(job.spec.kind),
      "status": .string(step.status ?? "succeeded"),
      "attempts": .int(Int64(step.attempts ?? 1)),
      "max_attempts": .int(Int64(step.maxAttempts ?? 3)),
    ]
    if let progress = step.progress {
      obj["progress"] = progress
    }
    if let lastError = step.lastError {
      obj["last_error"] = .string(lastError)
    }
    return .response(
      status: 200,
      headers: ["Content-Type": "application/json"],
      body: JSONValue.object(obj).encodedData()
    )
  }

  private func trackUploadedBytesLocked(
    method: String,
    path: String,
    headers: [String: String],
    body: Data,
    response: StubResponse
  ) {
    if method == "POST" && path == "/api/v1/drive/items/upload" && (200...299).contains(response.status) {
      if let id = response.bodyJson?["id"]?.stringValue {
        committedUploadServerIds.insert(id)
        uploadedBytesByServerId[id] = body
      }
      return
    }
    if method == "PATCH", path.hasPrefix("/api/v1/uploads/") {
      let uploadId = String(path.dropFirst("/api/v1/uploads/".count))
      let offset = headers["upload-offset"].flatMap { Int($0.trimmingCharacters(in: .whitespaces)) } ?? 0
      if (200...299).contains(response.status) {
        var buf = tusBuffers[uploadId] ?? Data()
        if buf.count < offset + body.count {
          buf.append(Data(repeating: 0, count: offset + body.count - buf.count))
        }
        buf.replaceSubrange(offset..<(offset + body.count), with: body)
        tusBuffers[uploadId] = buf
        if let itemId = response.headers.first(where: { $0.key.lowercased() == "x-outpost-item-id" })?.value {
          committedUploadServerIds.insert(itemId)
          uploadedBytesByServerId[itemId] = buf
        }
      } else if response.status == 409, response.bodyJson?["code"]?.stringValue == "upload_offset_mismatch" {
        let serverOffset: Int? = response.headers
          .first(where: { $0.key.lowercased() == "upload-offset" })
          .flatMap { Int($0.value.trimmingCharacters(in: .whitespaces)) }
          ?? response.bodyJson?["upload_offset"]?.intValue.map(Int.init)
        if let srvOff = serverOffset, offset <= srvOff, offset + body.count >= srvOff {
          let prefixLen = srvOff - offset
          var buf = tusBuffers[uploadId] ?? Data()
          if buf.count < srvOff {
            buf.append(Data(repeating: 0, count: srvOff - buf.count))
          }
          buf.replaceSubrange(offset..<srvOff, with: body.prefix(prefixLen))
          tusBuffers[uploadId] = buf
        }
      }
    }
  }

  private func updateObservationalItemsLocked(from bodyJson: JSONValue) {
    if let id = bodyJson["id"]?.stringValue, bodyJson["kind"]?.stringValue != nil {
      observationalItems[id] = bodyJson
    }
    if let items = bodyJson["items"]?.arrayValue {
      for item in items {
        if let id = item["id"]?.stringValue, item["kind"]?.stringValue != nil {
          observationalItems[id] = item
        }
      }
    }
  }

  private func encodeStubResponseBody(_ resp: StubResponse) -> (Data, String?) {
    if let json = resp.bodyJson {
      return (json.encodedData(), "application/json")
    }
    if let raw = resp.bodyRaw {
      return (Data(raw.utf8), nil)
    }
    if let b64 = resp.bodyBase64, let data = Data(base64Encoded: b64) {
      return (data, nil)
    }
    return (Data(), nil)
  }
}

// MARK: - In-Process HTTP Client & Real `FileProviderTusEventDispatcher` Uploader (`core_replay` & `mobile_capability_gate`)

private final class ContractInProcessHttpClient: FileProviderHttpClient, @unchecked Sendable {
  private let server: ContractScriptedServer

  init(server: ContractScriptedServer) {
    self.server = server
  }

  private static func parsePathAndQuery(from url: URL) -> (String, [String: String]) {
    let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
    let path = components?.path ?? url.path
    var query: [String: String] = [:]
    for item in components?.queryItems ?? [] {
      query[item.name] = item.value ?? ""
    }
    return (path, query)
  }

  private static func networkErrorToURLError(_ kind: String) -> URLError {
    switch kind {
    case "timeout": return URLError(.timedOut)
    case "dns_failure": return URLError(.cannotFindHost)
    case "offline": return URLError(.notConnectedToInternet)
    default: return URLError(.networkConnectionLost)
    }
  }

  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    let (path, query) = Self.parsePathAndQuery(from: request.url)
    switch server.dispatch(
      method: request.method,
      path: path,
      query: query,
      headers: request.headers,
      body: request.body ?? Data()
    ) {
    case .response(let status, let headers, let body):
      return FileProviderHttpResponse(statusCode: status, headers: headers, body: body)
    case .networkError(let kind):
      throw Self.networkErrorToURLError(kind)
    }
  }

  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL
  ) throws -> FileProviderDownloadResponse {
    let (path, query) = Self.parsePathAndQuery(from: request.url)
    switch server.dispatch(
      method: request.method,
      path: path,
      query: query,
      headers: request.headers,
      body: Data()
    ) {
    case .response(let status, let headers, let body):
      if (200...299).contains(status) {
        try FileManager.default.createDirectory(
          at: destinationURL.deletingLastPathComponent(),
          withIntermediateDirectories: true
        )
        try body.write(to: destinationURL, options: .atomic)
        return FileProviderDownloadResponse(statusCode: status, headers: headers, fileURL: destinationURL)
      }
      return FileProviderDownloadResponse(statusCode: status, headers: headers, fileURL: nil, errorBody: body)
    case .networkError(let kind):
      throw Self.networkErrorToURLError(kind)
    }
  }

  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL
  ) throws -> FileProviderHttpResponse {
    let data = try Data(contentsOf: fileURL)
    let (path, query) = Self.parsePathAndQuery(from: request.url)
    switch server.dispatch(
      method: request.method,
      path: path,
      query: query,
      headers: request.headers,
      body: data
    ) {
    case .response(let status, let headers, let body):
      return FileProviderHttpResponse(statusCode: status, headers: headers, body: body)
    case .networkError(let kind):
      throw Self.networkErrorToURLError(kind)
    }
  }
}

/// Routes scripted `tus` upload responses through the REAL `FileProviderTusEventDispatcher`
/// so `core_replay` and `mobile_capability_gate` exercise production `FileProviderTusEventDispatcher`
/// + `StreamingTusFileProviderUploader.mapTusHTTPFailure` mapping instead of a test shortcut.
private final class ContractTusDispatcherUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  private let server: ContractScriptedServer
  private let dispatcher = FileProviderTusEventDispatcher()

  init(server: ContractScriptedServer) {
    self.server = server
  }

  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    try dispatcher.executeUpload(transferId: request.transferId, timeoutSeconds: 5.0) {
      var createHeaders: [String: String] = [
        "Authorization": "Bearer \(contractAccessToken)",
        "Tus-Resumable": StreamingTusUploader.tusVersion,
        "Upload-Length": String(request.byteSize),
        "Upload-Metadata": StreamingTusUploader.encodeUploadMetadata(
          fileName: request.fileName,
          parentId: request.parentId,
          collision: request.collision
        ),
        "Idempotency-Key": request.idempotencyKey,
        OutpostClientProfile.mobile.protocolHeaderName: String(request.protocolRevision),
      ]
      if let ifMatch = request.ifMatch, !ifMatch.isEmpty {
        createHeaders["If-Match"] = ifMatch
      }

      let createOutcome = server.dispatch(
        method: "POST",
        path: "/api/v1/uploads",
        query: [:],
        headers: createHeaders,
        body: Data()
      )

      switch createOutcome {
      case .networkError(let kind):
        emitFailure(
          transferId: request.transferId,
          httpStatus: nil,
          code: "network_error",
          message: "Simulated transport error: \(kind)",
          etag: nil
        )
        return
      case .response(let status, let headers, let body):
        guard (200...299).contains(status) else {
          emitHTTPFailure(transferId: request.transferId, status: status, headers: headers, body: body)
          return
        }
        guard let rawLocation = headers.first(where: { $0.key.lowercased() == "location" })?.value else {
          emitFailure(
            transferId: request.transferId,
            httpStatus: 502,
            code: "malformed_response",
            message: "tus POST missing Location header",
            etag: nil
          )
          return
        }
        let uploadPath = URL(string: rawLocation)?.path ?? rawLocation
        let fileBytes = (try? Data(contentsOf: request.sourceURL)) ?? Data()
        let patchHeaders: [String: String] = [
          "Authorization": "Bearer \(contractAccessToken)",
          "Tus-Resumable": StreamingTusUploader.tusVersion,
          "Upload-Offset": "0",
          "Content-Type": "application/offset+octet-stream",
          "Content-Length": String(fileBytes.count),
          OutpostClientProfile.mobile.protocolHeaderName: String(request.protocolRevision),
        ]
        let patchOutcome = server.dispatch(
          method: "PATCH",
          path: uploadPath,
          query: [:],
          headers: patchHeaders,
          body: fileBytes
        )
        switch patchOutcome {
        case .networkError(let kind):
          emitFailure(
            transferId: request.transferId,
            httpStatus: nil,
            code: "network_error",
            message: "Simulated transport error: \(kind)",
            etag: nil
          )
        case .response(let patchStatus, let patchRespHeaders, let patchBody):
          guard (200...299).contains(patchStatus) else {
            emitHTTPFailure(transferId: request.transferId, status: patchStatus, headers: patchRespHeaders, body: patchBody)
            return
          }
          let itemId = patchRespHeaders.first(where: { $0.key.lowercased() == "x-outpost-item-id" })?.value ?? ""
          let etag = patchRespHeaders.first(where: { $0.key.lowercased() == "etag" })?.value
            ?? patchRespHeaders.first(where: { $0.key.lowercased() == "x-outpost-write-etag" })?.value
          var resultDict: [String: Any] = ["itemId": itemId]
          if let etag {
            resultDict["etag"] = etag
          }
          dispatcher.handleEvent(
            eventName: FileProviderTusEventDispatcher.defaultStateChangeEventName,
            body: [
              "transferId": request.transferId,
              "state": "completed",
              "result": resultDict,
            ]
          )
        }
      }
    }
  }

  private func emitHTTPFailure(transferId: String, status: Int, headers: [String: String], body: Data) {
    let etagHeader = headers.first(where: { $0.key.lowercased() == "etag" })?.value
    let info = TransferHTTP.errorInfo(
      status: status,
      body: body,
      fallbackCode: "upload_failed",
      etagHeader: etagHeader
    )
    dispatcher.handleEvent(
      eventName: FileProviderTusEventDispatcher.defaultStateChangeEventName,
      body: [
        "transferId": transferId,
        "state": "failed",
        "error": info.toDictionary(),
      ]
    )
  }

  private func emitFailure(transferId: String, httpStatus: Int?, code: String, message: String, etag: String?) {
    let info = TransferErrorInfo(code: code, message: message, httpStatus: httpStatus, etag: etag)
    dispatcher.handleEvent(
      eventName: FileProviderTusEventDispatcher.defaultStateChangeEventName,
      body: [
        "transferId": transferId,
        "state": "failed",
        "error": info.toDictionary(),
      ]
    )
  }
}

// MARK: - In-Process Plain-HTTP Loopback Server (`NWListener`, Zero `Thread.sleep`) for `tus_wire`

private final class ContractLoopbackHTTPServer: @unchecked Sendable {
  private struct ParsedHTTPRequest {
    let method: String
    let path: String
    let query: [String: String]
    let headers: [String: String]
    let body: Data
  }

  private let server: ContractScriptedServer
  private let listener: NWListener
  private let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.contract.loopback", attributes: .concurrent)
  private let lock = NSLock()
  private var connections: [ObjectIdentifier: NWConnection] = [:]
  private(set) var port: UInt16 = 0

  var baseURL: String { "http://127.0.0.1:\(port)" }

  init(server: ContractScriptedServer) throws {
    self.server = server
    let params = NWParameters(tls: nil, tcp: NWProtocolTCP.Options())
    params.allowLocalEndpointReuse = true
    params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let listener = try NWListener(using: params)
    self.listener = listener

    let readySem = DispatchSemaphore(value: 0)
    let stateLock = NSLock()
    var readyError: Error?
    var resolvedPort: UInt16 = 0
    var signalled = false

    listener.stateUpdateHandler = { state in
      stateLock.lock()
      defer { stateLock.unlock() }
      guard !signalled else { return }
      switch state {
      case .ready:
        resolvedPort = listener.port?.rawValue ?? 0
        signalled = true
        readySem.signal()
      case .failed(let err):
        readyError = err
        signalled = true
        readySem.signal()
      default:
        break
      }
    }

    listener.newConnectionHandler = { [weak self] conn in
      self?.accept(conn)
    }

    listener.start(queue: queue)
    guard readySem.wait(timeout: .now() + 5.0) == .success else {
      listener.cancel()
      throw NSError(domain: "ContractLoopbackHTTPServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "NWListener timed out starting"])
    }
    if let readyError {
      listener.cancel()
      throw readyError
    }
    self.port = resolvedPort
  }

  deinit { stop() }

  func stop() {
    listener.cancel()
    lock.lock()
    let all = Array(connections.values)
    connections.removeAll()
    lock.unlock()
    for conn in all {
      conn.cancel()
    }
  }

  private func accept(_ conn: NWConnection) {
    let id = ObjectIdentifier(conn)
    lock.lock()
    connections[id] = conn
    lock.unlock()
    conn.stateUpdateHandler = { [weak self] st in
      if case .cancelled = st { self?.drop(id) }
      else if case .failed = st { self?.drop(id) }
    }
    conn.start(queue: queue)
    readFullRequest(from: conn) { [weak self] parsed in
      guard let self, let parsed else {
        conn.cancel()
        return
      }
      let result = self.server.dispatch(
        method: parsed.method,
        path: parsed.path,
        query: parsed.query,
        headers: parsed.headers,
        body: parsed.body
      )
      switch result {
      case .networkError:
        conn.cancel()
      case .response(let status, let headers, let body):
        let isHead = parsed.method.uppercased() == "HEAD"
        let sendBody = isHead ? Data() : body
        var head = "HTTP/1.1 \(status) \(httpReasonPhrase(status))\r\n"
        if !headers.keys.contains(where: { $0.lowercased() == "content-length" }) {
          head += "Content-Length: \(sendBody.count)\r\n"
        }
        head += "Connection: close\r\n"
        for (k, v) in headers {
          head += "\(k): \(v)\r\n"
        }
        head += "\r\n"
        var wire = Data(head.utf8)
        if !sendBody.isEmpty {
          wire.append(sendBody)
        }
        conn.send(content: wire, isComplete: true, completion: .contentProcessed { _ in
          conn.cancel()
        })
      }
    }
  }

  private func drop(_ id: ObjectIdentifier) {
    lock.lock()
    connections.removeValue(forKey: id)
    lock.unlock()
  }

  private func readFullRequest(from conn: NWConnection, completion: @escaping (ParsedHTTPRequest?) -> Void) {
    func loop(_ acc: Data) {
      conn.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, isComplete, error in
        var next = acc
        if let data, !data.isEmpty {
          next.append(data)
        }
        if let parsed = Self.tryParse(next) {
          completion(parsed)
          return
        }
        if isComplete || error != nil {
          completion(nil)
          return
        }
        loop(next)
      }
    }
    loop(Data())
  }

  private static func tryParse(_ data: Data) -> ParsedHTTPRequest? {
    let delim = Data("\r\n\r\n".utf8)
    guard let endRange = data.range(of: delim),
          let head = String(data: data[..<endRange.lowerBound], encoding: .utf8) else {
      return nil
    }
    let lines = head.components(separatedBy: "\r\n")
    guard let reqLine = lines.first else { return nil }
    let parts = reqLine.split(separator: " ", maxSplits: 2)
    guard parts.count >= 2 else { return nil }
    let method = String(parts[0]).uppercased()
    let rawTarget = String(parts[1])

    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { continue }
      let k = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
      let v = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      headers[k] = v
    }

    let bodySlice = data[endRange.upperBound...]
    let body: Data
    if let te = headers["transfer-encoding"], te.lowercased().contains("chunked") {
      guard let decoded = decodeChunkedBody(bodySlice) else { return nil }
      body = decoded
    } else if let lenStr = headers["content-length"], let expected = Int(lenStr) {
      guard bodySlice.count >= expected else { return nil }
      body = Data(bodySlice.prefix(expected))
    } else {
      body = Data(bodySlice)
    }

    let (path, query) = splitPathAndQuery(rawTarget)
    return ParsedHTTPRequest(method: method, path: path, query: query, headers: headers, body: body)
  }

  private static func decodeChunkedBody(_ raw: Data) -> Data? {
    var cursor = raw.startIndex
    var out = Data()
    let crlf = Data("\r\n".utf8)
    while true {
      guard let lineEnd = raw[cursor...].range(of: crlf),
            let sizeStr = String(data: raw[cursor..<lineEnd.lowerBound], encoding: .utf8) else {
        return nil
      }
      let hexPart = sizeStr.split(separator: ";").first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
      guard let chunkSize = Int(hexPart, radix: 16) else { return nil }
      cursor = lineEnd.upperBound
      if chunkSize == 0 {
        guard raw.distance(from: cursor, to: raw.endIndex) >= 2 else { return nil }
        return out
      }
      guard raw.distance(from: cursor, to: raw.endIndex) >= chunkSize + 2 else { return nil }
      let chunkEnd = raw.index(cursor, offsetBy: chunkSize)
      out.append(raw[cursor..<chunkEnd])
      cursor = raw.index(chunkEnd, offsetBy: 2)
    }
  }

  private static func splitPathAndQuery(_ rawTarget: String) -> (String, [String: String]) {
    if let components = URLComponents(string: "http://127.0.0.1\(rawTarget)") {
      var query: [String: String] = [:]
      for item in components.queryItems ?? [] {
        query[item.name] = item.value ?? ""
      }
      return (components.path, query)
    }
    return (rawTarget, [:])
  }
}

// MARK: - Minimal Auth Store Test Doubles

private final class ContractCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var record: AuthCredentialRecord?

  init(initial: AuthCredentialRecord) {
    self.record = initial
  }

  func read() -> CredentialReadResult {
    lock.lock()
    defer { lock.unlock() }
    guard let record else { return .empty }
    return .ok(record)
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.lock()
    defer { lock.unlock() }
    self.record = record
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    self.record = nil
  }
}

private final class ContractSignInMarkerStorage: SignInMarkerStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var marker: SignInMarker

  init(initial: SignInMarker) {
    self.marker = initial
  }

  func read() -> SignInMarker {
    lock.lock()
    defer { lock.unlock() }
    return marker
  }

  func write(_ marker: SignInMarker) throws {
    lock.lock()
    defer { lock.unlock() }
    self.marker = marker
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    self.marker = .signedOut
  }
}

private final class ContractInstallMarkerStorage: InstallMarkerStorage, @unchecked Sendable {
  func exists() -> Bool { true }
  func write() throws {}
}

private final class ContractSharedMetadataStorage: SharedMetadataStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var capabilities: SharedCapabilitiesMetadata?
  private var appLock: SharedAppLockMetadata = .disabled
  private var folders: SharedDriveFolderSnapshot?

  init(capabilities: SharedCapabilitiesMetadata?) {
    self.capabilities = capabilities
  }

  func readCapabilities() -> SharedCapabilitiesMetadata? {
    lock.lock()
    defer { lock.unlock() }
    return capabilities
  }

  func writeCapabilities(_ metadata: SharedCapabilitiesMetadata) throws {
    lock.lock()
    defer { lock.unlock() }
    self.capabilities = metadata
  }

  func readAppLock() -> SharedAppLockMetadata {
    lock.lock()
    defer { lock.unlock() }
    return appLock
  }

  func writeAppLock(_ metadata: SharedAppLockMetadata) throws {
    lock.lock()
    defer { lock.unlock() }
    self.appLock = metadata
  }

  func readDriveFolderSnapshot() -> SharedDriveFolderSnapshot? {
    lock.lock()
    defer { lock.unlock() }
    return folders
  }

  func writeDriveFolderSnapshot(_ snapshot: SharedDriveFolderSnapshot) throws {
    lock.lock()
    defer { lock.unlock() }
    self.folders = snapshot
  }

  func clearShareHandoff() throws {}

  func clearAll() throws {
    lock.lock()
    defer { lock.unlock() }
    capabilities = nil
    appLock = .disabled
    folders = nil
  }
}

private final class ContractNoOpAuthLock: AuthLock, @unchecked Sendable {
  func withLock<T>(_ body: () throws -> T) throws -> T { try body() }
  func withLock<T>(timeout: TimeInterval?, _ body: () throws -> T) throws -> T { try body() }
}

private final class ContractAuthRefreshClient: AuthHttpClient, @unchecked Sendable {
  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    // Simulates a non-revoked token refresh (HTTP 200) without touching the scripted Drive server,
    // so V13's post-refresh 401 retains the queue without triggering ADR-0036 revoked-auth wipe.
    let body = Data(
      """
      {"access_token":"contract-refreshed-access-token","refresh_token":"contract-refreshed-refresh-token","expires_in":3600}
      """.utf8
    )
    return AuthHttpResponse(statusCode: 200, body: body)
  }
}

private final class ContractFakeClock: @unchecked Sendable {
  private let lock = NSLock()
  private var current: Date

  init(start: Date) {
    self.current = start
  }

  func now() -> Date {
    lock.lock()
    defer { lock.unlock() }
    return current
  }

  func advance(by seconds: TimeInterval) {
    lock.lock()
    defer { lock.unlock() }
    current = current.addingTimeInterval(seconds)
  }
}

// MARK: - Per-Vector Runner

private final class SwiftContractVectorRunner {
  let vector: ContractVector
  let tier: KnownVectorTier
  let tempDir: URL
  let server: ContractScriptedServer
  let loopbackServer: ContractLoopbackHTTPServer?
  let instanceUrl: String
  let authStore: OutpostAuthStoreCore
  let sharedMetadata: ContractSharedMetadataStorage
  let stateStore: FileProviderStateStore
  let conflictStore: FileProviderConflictHandoffStore
  let clock: ContractFakeClock
  let service: FileProviderService

  private var logicalToSwift: [String: String] = [:]
  private var swiftToLogical: [String: String] = [:]
  private var initialIdempotencyKeys: [String: String] = [:]
  private var initialChangeItemIds: [String: String] = [:]
  private var initialChangeSourceParents: [String: String?] = [:]
  private var initialChangeDestinations: [String: String?] = [:]
  private var initialChangeOps: [String: String] = [:]

  private var completedChangeIds: Set<String> = []
  private var discardedChangeIds: Set<String> = []
  private var rootConflictChangeIds: Set<String> = []
  private var strandedDependentChangeIds: Set<String> = []
  private var observedRetainedChangeIds: Set<String> = []
  private var confirmedHolds: Set<String> = []
  private var cancelledHolds: Set<String> = []
  private var lastDrainStoppedTransient = false

  init(vector: ContractVector, tier: KnownVectorTier) throws {
    self.vector = vector
    self.tier = tier
    self.tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-fp-contract-\(vector.metadata.id)-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)

    self.server = try ContractScriptedServer(vector: vector)

    let httpClient: FileProviderHttpClient
    let backgroundUploader: FileProviderBackgroundUploader
    if tier == .tusWire {
      let loopback = try ContractLoopbackHTTPServer(server: server)
      self.loopbackServer = loopback
      self.instanceUrl = loopback.baseURL
      httpClient = URLSessionFileProviderHttpClient(mode: .mobile)
      backgroundUploader = StreamingTusFileProviderUploader(
        tokenProvider: StaticTusTokenProvider(token: contractAccessToken),
        protocolHeaderName: OutpostClientProfile.mobile.protocolHeaderName
      )
    } else {
      self.loopbackServer = nil
      self.instanceUrl = "https://outpost.example.com"
      httpClient = ContractInProcessHttpClient(server: server)
      backgroundUploader = ContractTusDispatcherUploader(server: server)
    }

    let nowStr = vector.metadata.now ?? defaultNowRFC3339
    guard let startDate = parseRFC3339Date(nowStr) else {
      throw NSError(domain: "ContractVector", code: 3, userInfo: [NSLocalizedDescriptionKey: "Invalid metadata.now \(nowStr)"])
    }
    self.clock = ContractFakeClock(start: startDate)

    let caps = vector.metadata.capabilities ?? contractModernCapabilities
    let sharedMeta = ContractSharedMetadataStorage(
      capabilities: SharedCapabilitiesMetadata(
        instanceUrl: instanceUrl,
        capabilities: caps,
        serverVersion: caps.contains("drive_mutation_preconditions") ? "1.1.0" : "1.0.5",
        updatedAt: OutpostAuthStoreCore.formatISO8601(startDate)
      )
    )
    self.sharedMetadata = sharedMeta

    let creds = AuthCredentialRecord(
      instanceUrl: instanceUrl,
      clientId: "outpost-mobile",
      familyId: "fam_contract",
      refreshToken: "contract-refresh-token",
      accessToken: contractAccessToken,
      accessExpiresAt: OutpostAuthStoreCore.formatISO8601(startDate.addingTimeInterval(3600)),
      pendingAttemptId: nil
    )
    let marker = SignInMarker(
      signedIn: true,
      instanceUrl: instanceUrl,
      familyId: "fam_contract",
      userId: contractUserId,
      updatedAt: OutpostAuthStoreCore.formatISO8601(startDate)
    )
    let fakeClock = self.clock
    self.authStore = OutpostAuthStoreCore(
      profile: .mobile,
      lock: ContractNoOpAuthLock(),
      credentialStorage: ContractCredentialStorage(initial: creds),
      signInMarkerStorage: ContractSignInMarkerStorage(initial: marker),
      installMarkerStorage: ContractInstallMarkerStorage(),
      sharedMetadataStorage: sharedMeta,
      httpClient: ContractAuthRefreshClient(),
      clock: { fakeClock.now() }
    )

    self.stateStore = FileProviderStateStore(
      rootDirectoryURL: tempDir.appendingPathComponent("state", isDirectory: true)
    )
    self.conflictStore = FileProviderConflictHandoffStore(
      rootDirectoryURL: tempDir.appendingPathComponent("conflicts", isDirectory: true)
    )

    let simpleMax = vector.metadata.uploadLimits?.simpleUploadMaxBytes ?? FileProviderConstants.simpleUploadThresholdBytes
    let chunkBytes = vector.metadata.uploadLimits?.tusChunkSizeBytes ?? FileProviderTusUploadRequest.defaultChunkSizeBytes
    let deviceName = vector.metadata.deviceName ?? "iPhone 16 Pro"

    self.service = FileProviderService(
      authStore: authStore,
      httpClient: httpClient,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      backgroundUploader: backgroundUploader,
      profile: .mobile,
      simpleUploadThresholdBytes: simpleMax,
      tusChunkSizeBytes: chunkBytes,
      localDeviceName: { deviceName },
      clock: { fakeClock.now() },
      sleep: { interval in fakeClock.advance(by: interval) }
    )

    try seedInitialState(startDate: startDate)
  }

  func cleanup() {
    loopbackServer?.stop()
    try? FileManager.default.removeItem(at: tempDir)
  }

  private func registerTempId(_ raw: String) {
    guard raw.hasPrefix("tmp_"), logicalToSwift[raw] == nil else { return }
    let swiftId = "\(FileProviderConstants.pendingItemPrefix)\(raw)"
    logicalToSwift[raw] = swiftId
    swiftToLogical[swiftId] = raw
  }

  private func toSwiftItemId(_ logicalOrServer: String) -> String {
    if let swiftTemp = logicalToSwift[logicalOrServer] {
      return stateStore.mappedServerId(for: swiftTemp) ?? swiftTemp
    }
    return logicalOrServer
  }

  private func toSwiftTempOrServerId(_ logicalOrServer: String) -> String {
    logicalToSwift[logicalOrServer] ?? logicalOrServer
  }

  private func toLogicalItemId(_ swiftOrServer: String) -> String {
    swiftToLogical[swiftOrServer] ?? swiftOrServer
  }

  private func seedInitialState(startDate: Date) throws {
    for key in vector.scriptedServer.bindings.keys {
      registerTempId(key)
    }
    for chg in vector.initialState.pendingChanges {
      registerTempId(chg.itemId)
      if let p = chg.parentId { registerTempId(p) }
      if let d = chg.destinationParentId { registerTempId(d) }
    }

    // Seed remote items into stateStore item-cache & write-etags.
    let remoteDriveItems = vector.initialState.remoteItems.map { $0.toDriveItem() }
    stateStore.saveWriteETags(from: remoteDriveItems, updatedAt: startDate)

    var itemIsFolder: [String: Bool] = [:]
    var remoteById: [String: InitialRemoteItem] = [:]
    for item in vector.initialState.remoteItems {
      itemIsFolder[item.id] = item.kind.lowercased() == "folder"
      remoteById[item.id] = item
    }

    // Materialize staged files on disk and verify declared SHA-256.
    let stagedDir = tempDir.appendingPathComponent("staged-inputs", isDirectory: true)
    try FileManager.default.createDirectory(at: stagedDir, withIntermediateDirectories: true)
    var stagedURLs: [String: (url: URL, mimeType: String?)] = [:]
    for sf in vector.initialState.stagedFiles {
      let bytes = try sf.decodedBytes()
      let actualSha = sha256Hex(bytes)
      if let declared = sf.contentSha256 {
        XCTAssertEqual(
          actualSha.lowercased(),
          declared.lowercased(),
          "[\(vector.metadata.id)] staged file \(sf.ref) SHA-256 mismatch"
        )
      }
      let url = stagedDir.appendingPathComponent("\(sf.ref).bin", isDirectory: false)
      try bytes.write(to: url, options: .atomic)
      stagedURLs[sf.ref] = (url, sf.mimeType)
    }

    // Enqueue pending changes in exact vector array order.
    var createdOfflineIds: Set<String> = []
    for chg in vector.initialState.pendingChanges {
      let kind: PendingDriveMutationKind
      switch chg.op {
      case "create_folder": kind = .folderCreate
      case "create_file": kind = .fileCreate
      case "edit_file": kind = .fileEdit
      case "rename": kind = .itemRename
      case "move": kind = .itemMove
      case "trash": kind = .itemTrash
      default:
        throw NSError(domain: "ContractVector", code: 4, userInfo: [NSLocalizedDescriptionKey: "Unsupported op \(chg.op)"])
      }

      let swiftItemId = toSwiftTempOrServerId(chg.itemId)
      let swiftParentId = chg.parentId.map(toSwiftTempOrServerId)
      let swiftDestId = chg.destinationParentId.map(toSwiftTempOrServerId)

      if kind == .folderCreate {
        itemIsFolder[swiftItemId] = true
        createdOfflineIds.insert(swiftItemId)
      } else if kind == .fileCreate {
        itemIsFolder[swiftItemId] = false
        createdOfflineIds.insert(swiftItemId)
      }

      let isFolder = itemIsFolder[swiftItemId] ?? false
      let remote = remoteById[swiftItemId]
      let name = chg.name ?? remote?.name ?? swiftItemId

      let isCreateOrLocal = kind == .folderCreate || kind == .fileCreate || createdOfflineIds.contains(swiftItemId)
      let baseWriteETag: String? = (isFolder || isCreateOrLocal)
        ? chg.baseWriteEtag
        : (chg.baseWriteEtag ?? remote?.writeEtag)
      let baseContentSha256: String? = (isFolder || isCreateOrLocal)
        ? chg.baseContentSha256
        : (chg.baseContentSha256 ?? remote?.contentSha256)

      var sourceFileURL: URL?
      var mimeType = remote?.mimeType
      if let ref = chg.stagedFileRef {
        guard let staged = stagedURLs[ref] else {
          throw NSError(domain: "ContractVector", code: 5, userInfo: [NSLocalizedDescriptionKey: "Unknown staged_file_ref \(ref)"])
        }
        sourceFileURL = staged.url
        mimeType = staged.mimeType ?? mimeType
      }

      let idemKey = chg.idempotencyKey ?? UUID().uuidString.lowercased()
      initialIdempotencyKeys[chg.id] = idemKey
      initialChangeItemIds[chg.id] = swiftItemId
      initialChangeSourceParents[chg.id] = swiftParentId
      initialChangeDestinations[chg.id] = swiftDestId
      initialChangeOps[chg.id] = chg.op

      _ = try stateStore.enqueuePendingMutation(
        mutationId: chg.id,
        kind: kind,
        itemId: swiftItemId,
        isFolder: isFolder,
        parentId: swiftParentId,
        destinationId: swiftDestId,
        name: name,
        previousName: chg.previousName,
        mimeType: mimeType,
        baseWriteETag: baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: sourceFileURL,
        idempotencyKey: idemKey,
        instanceUrl: instanceUrl,
        userId: contractUserId,
        now: startDate
      )

      if let existingJobId = chg.existingJobId {
        _ = try stateStore.updatePendingMutation(id: chg.id) { $0.withPendingJobId(existingJobId) }
      }
      if chg.shareLinkConfirmed == true {
        _ = try stateStore.updatePendingMutation(id: chg.id) {
          $0.withConfirmedActiveShareCount(1_000_000)
        }
      }
    }
  }

  func run() throws {
    let defaultActions: [VectorAction] = [.drainUntilQuiescent(maxPasses: nil, expect: nil)]
    let actions = vector.actions ?? defaultActions

    for (idx, action) in actions.enumerated() {
      switch action {
      case .drainUntilQuiescent(let maxPasses, let intermediateExpect):
        drainUntilQuiescent(maxPasses: maxPasses ?? defaultMaxDrainPasses)
        if let intermediateExpect {
          try assertExpected(intermediateExpect, context: "[\(vector.metadata.id)] action[\(idx)] drain_until_quiescent")
        }
      case .confirmShareLinkHold(let itemId):
        let swiftTarget = toSwiftItemId(itemId)
        guard let held = stateStore.listPendingMutations().first(where: {
          $0.kind == .itemTrash && $0.heldForActiveShareLinks && $0.itemId == swiftTarget
        }) else {
          XCTFail("[\(vector.metadata.id)] confirm_share_link_hold: no active hold for \(itemId)")
          return
        }
        try service.confirmHeldTrash(mutationId: held.id)
        confirmedHolds.insert(itemId)
      case .cancelShareLinkHold(let itemId):
        let swiftTarget = toSwiftItemId(itemId)
        guard let held = stateStore.listPendingMutations().first(where: {
          $0.kind == .itemTrash && $0.heldForActiveShareLinks && $0.itemId == swiftTarget
        }) else {
          XCTFail("[\(vector.metadata.id)] cancel_share_link_hold: no active hold for \(itemId)")
          return
        }
        service.cancelHeldTrash(mutationId: held.id)
        discardedChangeIds.insert(held.id)
        cancelledHolds.insert(itemId)
      case .upgradeCapabilities(let capabilities):
        try sharedMetadata.writeCapabilities(
          SharedCapabilitiesMetadata(
            instanceUrl: instanceUrl,
            capabilities: capabilities,
            serverVersion: "1.1.0",
            updatedAt: OutpostAuthStoreCore.formatISO8601(clock.now())
          )
        )
      case .resolveConflict:
        XCTFail("[\(vector.metadata.id)] resolve_conflict action is not part of Swift tiers")
        return
      }
    }

    try assertExpected(vector.expected, context: "[\(vector.metadata.id)] final")
  }

  private func drainUntilQuiescent(maxPasses: Int) {
    let scratchDir = tempDir.appendingPathComponent("replay-scratch", isDirectory: true)
    try? FileManager.default.createDirectory(at: scratchDir, withIntermediateDirectories: true)

    var deferredInThisDrain: Set<String> = []
    var seenHeldShareLinkIds: Set<String> = []
    var quiescent = false
    lastDrainStoppedTransient = false

    for _ in 0..<maxPasses {
      let beforePending = stateStore.listPendingMutations()
      let summary = service.replayPendingMutations(
        temporaryDirectoryURL: scratchDir,
        skipMutationIds: deferredInThisDrain
      )

      for id in summary.succeededIds {
        completedChangeIds.insert(id)
      }
      for id in summary.discardedMismatchedIds {
        discardedChangeIds.insert(id)
      }
      if !summary.handedOffConflictIds.isEmpty {
        classifyHandedOffChanges(summary.handedOffConflictIds, previousPending: beforePending)
      }
      for id in summary.retainedOfflineIds {
        observedRetainedChangeIds.insert(id)
      }
      for id in summary.terminalRetainedIds {
        deferredInThisDrain.insert(id)
      }
      for id in summary.heldCapabilityIds {
        deferredInThisDrain.insert(id)
      }
      let newlyHeldShareLinks = summary.heldShareLinkIds.filter { !seenHeldShareLinkIds.contains($0) }
      for id in summary.heldShareLinkIds {
        seenHeldShareLinkIds.insert(id)
      }

      if summary.stoppedForTransientFailure {
        lastDrainStoppedTransient = true
        quiescent = true
        break
      }

      let madeStateTransition =
        !summary.retryableBusyOrJobIds.isEmpty
        || !summary.succeededIds.isEmpty
        || !summary.handedOffConflictIds.isEmpty
        || !summary.discardedMismatchedIds.isEmpty
        || !newlyHeldShareLinks.isEmpty

      if !madeStateTransition {
        quiescent = true
        break
      }
    }

    XCTAssertTrue(
      quiescent,
      "[\(vector.metadata.id)] drain_until_quiescent did not reach quiescence within \(maxPasses) passes"
    )
  }

  /// Distinguishes root conflicted changes from stranded descendant creates that were
  /// cascade-evicted into `conflictHandoffStore` by `handOffStrandedDependents` (e.g. V17).
  private func classifyHandedOffChanges(
    _ handedOffIds: [String],
    previousPending: [PendingDriveMutation]
  ) {
    let byId = Dictionary(uniqueKeysWithValues: previousPending.map { ($0.id, $0) })
    let handedOffItemIds = Set(handedOffIds.compactMap { byId[$0]?.itemId })

    for id in handedOffIds {
      guard let mut = byId[id] else {
        rootConflictChangeIds.insert(id)
        continue
      }
      // Walk parent chain to see if an ancestor item was ALSO handed off in this pass.
      var isStrandedDescendant = false
      var cursor = mut.parentId
      var visited: Set<String> = [mut.itemId]
      while let parent = cursor, !visited.contains(parent) {
        visited.insert(parent)
        if handedOffItemIds.contains(parent) {
          isStrandedDescendant = true
          break
        }
        cursor = previousPending.first(where: { $0.itemId == parent })?.parentId
      }
      if isStrandedDescendant {
        strandedDependentChangeIds.insert(id)
      } else {
        rootConflictChangeIds.insert(id)
      }
    }
  }

  // MARK: - Behavioral Assertions

  private func assertExpected(_ expected: ExpectedOutcome, context ctx: String) throws {
    let unmatched = server.unmatchedMutations()
    XCTAssertTrue(unmatched.isEmpty, "\(ctx) server saw unexpected unmatched requests: \(unmatched)")

    // Verify `job_transitions[].min_job_lookups`.
    for jt in vector.scriptedServer.jobTransitions {
      if let minLookups = jt.minJobLookups {
        let actual = server.jobLookupCount(jt.jobId)
        XCTAssertGreaterThanOrEqual(
          actual,
          minLookups,
          "\(ctx) job \(jt.jobId) lookup count \(actual) < min_job_lookups \(minLookups)"
        )
      }
    }

    let requests = server.recordedRequests()

    // 1. Request causal ordering.
    for edge in expected.requestOrder {
      let beforeOcc = edge.beforeOccurrence ?? 1
      let afterOcc = edge.afterOccurrence ?? 1
      guard let beforeReq = nthStubRequest(requests, stubId: edge.before, occurrence: beforeOcc) else {
        XCTFail("\(ctx) request_order missing before stub '\(edge.before)'#\(beforeOcc); recorded=\(summarize(requests))")
        continue
      }
      guard let afterReq = nthStubRequest(requests, stubId: edge.after, occurrence: afterOcc) else {
        XCTFail("\(ctx) request_order missing after stub '\(edge.after)'#\(afterOcc); recorded=\(summarize(requests))")
        continue
      }
      XCTAssertLessThan(
        beforeReq.orderIdx,
        afterReq.orderIdx,
        "\(ctx) request_order violated: \(edge.before)#\(beforeOcc) (idx \(beforeReq.orderIdx)) must precede \(edge.after)#\(afterOcc) (idx \(afterReq.orderIdx)); recorded=\(summarize(requests))"
      )
    }

    // 2. Required stub call counts.
    for mc in expected.mustCall {
      let actual = requests.filter { $0.stubId == mc.stubId }.count
      if let exact = mc.calls {
        XCTAssertEqual(actual, exact, "\(ctx) must_call exact mismatch for '\(mc.stubId)'; recorded=\(summarize(requests))")
      }
      if let minCalls = mc.minCalls {
        XCTAssertGreaterThanOrEqual(actual, minCalls, "\(ctx) must_call min mismatch for '\(mc.stubId)'; recorded=\(summarize(requests))")
      }
      if let maxCalls = mc.maxCalls {
        XCTAssertLessThanOrEqual(actual, maxCalls, "\(ctx) must_call max mismatch for '\(mc.stubId)'; recorded=\(summarize(requests))")
      }
    }

    // 3. Forbidden calls.
    for fc in expected.mustNotCall {
      let forbiddenPath = try expandTemplate(fc.path, bindings: vector.scriptedServer.bindings)
      let hit = requests.first {
        $0.method.caseInsensitiveCompare(fc.method) == .orderedSame && $0.path == forbiddenPath
      }
      XCTAssertNil(hit, "\(ctx) must_not_call violated: \(fc.method) \(forbiddenPath) was invoked")
    }

    // 4. Header & JSON body invariants.
    for inv in expected.headerInvariants {
      switch inv {
      case .headerEquals(let stubId, let occ, let header, let value):
        let n = occ ?? 1
        guard let req = nthStubRequest(requests, stubId: stubId, occurrence: n) else {
          XCTFail("\(ctx) header_equals missing stub '\(stubId)'#\(n)")
          continue
        }
        let expectedVal = try expandTemplate(value, bindings: vector.scriptedServer.bindings)
        XCTAssertEqual(
          req.headers[header.lowercased()],
          expectedVal,
          "\(ctx) header_equals mismatch on \(stubId)#\(n) header \(header)"
        )
      case .headerPresent(let stubId, let occ, let header):
        let n = occ ?? 1
        guard let req = nthStubRequest(requests, stubId: stubId, occurrence: n) else {
          XCTFail("\(ctx) header_present missing stub '\(stubId)'#\(n)")
          continue
        }
        let val = req.headers[header.lowercased()]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        XCTAssertFalse(val.isEmpty, "\(ctx) header_present missing '\(header)' on \(stubId)#\(n)")
      case .headerAbsent(let stubId, let occ, let header):
        let n = occ ?? 1
        guard let req = nthStubRequest(requests, stubId: stubId, occurrence: n) else {
          XCTFail("\(ctx) header_absent missing stub '\(stubId)'#\(n)")
          continue
        }
        XCTAssertNil(req.headers[header.lowercased()], "\(ctx) header_absent violated for '\(header)' on \(stubId)#\(n)")
      case .jsonFieldEquals(let stubId, let occ, let path, let value):
        let n = occ ?? 1
        guard let req = nthStubRequest(requests, stubId: stubId, occurrence: n) else {
          XCTFail("\(ctx) json_field_equals missing stub '\(stubId)'#\(n)")
          continue
        }
        guard let bodyJson = JSONValue.from(data: req.body) else {
          XCTFail("\(ctx) json_field_equals non-JSON body on \(stubId)#\(n)")
          continue
        }
        let expandedPath = try expandTemplate(path, bindings: vector.scriptedServer.bindings)
        let expectedVal = try expandTemplate(value, bindings: vector.scriptedServer.bindings)
        let actualVal = resolveDottedJSONPath(bodyJson, dottedPath: expandedPath)
        XCTAssertEqual(actualVal, expectedVal, "\(ctx) json_field_equals mismatch on \(stubId)#\(n) path=\(expandedPath)")
      case .idempotencyKeyReused(let s1, let o1, let s2, let o2):
        let n1 = o1 ?? 1
        let n2 = o2 ?? 1
        guard let r1 = nthStubRequest(requests, stubId: s1, occurrence: n1),
              let r2 = nthStubRequest(requests, stubId: s2, occurrence: n2) else {
          XCTFail("\(ctx) idempotency_key_reused missing \(s1)#\(n1) or \(s2)#\(n2)")
          continue
        }
        let k1 = r1.headers["idempotency-key"]
        let k2 = r2.headers["idempotency-key"]
        XCTAssertNotNil(k1, "\(ctx) missing Idempotency-Key on \(s1)#\(n1)")
        XCTAssertEqual(k1, k2, "\(ctx) expected Idempotency-Key reuse between \(s1)#\(n1) and \(s2)#\(n2)")
      case .idempotencyKeyRotated(let s1, let o1, let s2, let o2):
        let n1 = o1 ?? 1
        let n2 = o2 ?? 1
        guard let r1 = nthStubRequest(requests, stubId: s1, occurrence: n1),
              let r2 = nthStubRequest(requests, stubId: s2, occurrence: n2) else {
          XCTFail("\(ctx) idempotency_key_rotated missing \(s1)#\(n1) or \(s2)#\(n2)")
          continue
        }
        let k1 = r1.headers["idempotency-key"]
        let k2 = r2.headers["idempotency-key"]
        XCTAssertNotNil(k1, "\(ctx) missing Idempotency-Key on \(s1)#\(n1)")
        XCTAssertNotNil(k2, "\(ctx) missing Idempotency-Key on \(s2)#\(n2)")
        XCTAssertNotEqual(k1, k2, "\(ctx) expected Idempotency-Key rotation between \(s1)#\(n1) and \(s2)#\(n2)")
      }
    }

    // Snapshot current pending mutations, Share Link holds, and Sync Conflict envelopes.
    let pendingMutations = stateStore.listPendingMutations()
    let activeShareHolds = pendingMutations.filter {
      $0.kind == .itemTrash
        && $0.heldForActiveShareLinks
        && $0.observedActiveShareCount > $0.confirmedActiveShareCount
    }
    let heldTrashKeys = Set(activeShareHolds.map { "\($0.itemId)|\($0.idempotencyKey)" })
    let allEnvelopes = conflictStore.listConflictEnvelopes()
    let syncConflicts = allEnvelopes.filter { env in
      if env.conflictKind == .trashImpactHold { return false }
      if env.conflictKind == .trashConflict
        && env.mutationKind == .itemTrash
        && heldTrashKeys.contains("\(env.itemId)|\(env.idempotencyKey)")
      {
        return false
      }
      return true
    }

    // 5. Pending-change outcomes (headless_extension engine class).
    let preconditionsSupported = service.supportsMutationPreconditions()
    for co in expected.changeOutcomes {
      guard let expectedStatus = co.status ?? co.engineClassOutcome?.headlessExtension else {
        XCTFail("\(ctx) change_outcome missing status/engine_class_outcome for \(co.changeId)")
        continue
      }
      let actualStatus = classifyChangeStatus(
        changeId: co.changeId,
        pendingMutations: pendingMutations,
        syncConflicts: syncConflicts,
        activeShareHolds: activeShareHolds,
        preconditionsSupported: preconditionsSupported
      )
      XCTAssertEqual(
        actualStatus,
        expectedStatus,
        "\(ctx) change_outcome mismatch for \(co.changeId); pending=\(pendingMutations.map(\.id))"
      )

      let pendingRow = pendingMutations.first(where: { $0.id == co.changeId })
      if let expectJobCleared = co.jobIdCleared {
        if let row = pendingRow {
          XCTAssertEqual(row.pendingJobId == nil, expectJobCleared, "\(ctx) job_id_cleared mismatch for \(co.changeId)")
        } else {
          let hasKnownTerminalOutcome =
            completedChangeIds.contains(co.changeId)
            || rootConflictChangeIds.contains(co.changeId)
            || discardedChangeIds.contains(co.changeId)
          XCTAssertTrue(
            hasKnownTerminalOutcome,
            "\(ctx) job_id_cleared checked for missing pending change '\(co.changeId)' with no recorded outcome"
          )
          XCTAssertTrue(expectJobCleared, "\(ctx) job_id_cleared=false expected pending row for '\(co.changeId)'")
        }
      }
      if let expectRotated = co.idempotencyKeyRotated {
        let initKey = initialIdempotencyKeys[co.changeId] ?? ""
        let rotated: Bool
        if let row = pendingRow {
          rotated = !row.idempotencyKey.isEmpty && row.idempotencyKey != initKey
        } else if let itemId = initialChangeItemIds[co.changeId],
                  let env = syncConflicts.first(where: { $0.itemId == itemId || $0.itemId == toSwiftItemId(itemId) })
        {
          rotated = !env.idempotencyKey.isEmpty && env.idempotencyKey != initKey
        } else if let itemId = initialChangeItemIds[co.changeId] {
          let resolvedTarget = toSwiftItemId(itemId)
          let matchingKeys = requests
            .filter { req in
              guard isMutatingMethod(req.method) else { return false }
              if req.headers["idempotency-key"] == initKey { return true }
              if req.path.contains(resolvedTarget) { return true }
              if let bodyStr = String(data: req.body, encoding: .utf8), bodyStr.contains(resolvedTarget) { return true }
              return false
            }
            .compactMap { $0.headers["idempotency-key"] }
          rotated = matchingKeys.contains(initKey) && matchingKeys.contains(where: { $0 != initKey })
        } else {
          rotated = false
        }
        XCTAssertEqual(rotated, expectRotated, "\(ctx) idempotency_key_rotated mismatch for \(co.changeId)")
      }
    }

    // 6. Sync Conflicts, device attribution, and stranded children.
    if expected.expectNoConflicts == true {
      XCTAssertTrue(syncConflicts.isEmpty, "\(ctx) expected zero Sync Conflicts, found: \(syncConflicts)")
    }

    for ce in expected.conflicts {
      let expectedState = ce.state ?? "staged"
      let swiftTarget = toSwiftItemId(ce.itemId)
      let active = syncConflicts.first {
        $0.itemId == swiftTarget || toLogicalItemId($0.itemId) == ce.itemId
      }

      switch expectedState {
      case "staged":
        guard let conflict = active else {
          XCTFail("\(ctx) expected staged Sync Conflict for \(ce.itemId) (\(swiftTarget)), active=\(syncConflicts.map { ($0.itemId, $0.conflictKind.rawValue) })")
          continue
        }
        XCTAssertEqual(conflict.conflictKind.rawValue, ce.kind, "\(ctx) Sync Conflict kind mismatch for \(ce.itemId)")
        // Verify structural move collisions preserve source parentId and destinationId cleanly (never swapping destination into parentId).
        if conflict.mutationKind == .itemMove,
           let changeId = initialChangeItemIds.first(where: { $0.value == conflict.itemId && initialChangeOps[$0.key] == "move" })?.key
        {
          let expectedSourceParent = initialChangeSourceParents[changeId] ?? nil
          let expectedDestination = initialChangeDestinations[changeId] ?? nil
          XCTAssertEqual(
            conflict.parentId,
            expectedSourceParent,
            "\(ctx) move conflict envelope parentId (source folder) mismatch for \(ce.itemId)"
          )
          XCTAssertEqual(
            conflict.destinationId,
            expectedDestination,
            "\(ctx) move conflict envelope destinationId mismatch for \(ce.itemId)"
          )
        }
        if let expEtag = ce.remoteWriteEtag {
          XCTAssertEqual(
            conflict.serverVersion?.writeEtag,
            expEtag,
            "\(ctx) Sync Conflict remote_write_etag mismatch for \(ce.itemId)"
          )
        }
        if let expDev = ce.lastModifiedDeviceName {
          XCTAssertEqual(
            conflict.serverVersion?.lastModifiedDeviceName,
            expDev,
            "\(ctx) Sync Conflict last_modified_device_name mismatch for \(ce.itemId)"
          )
        }
        if let expSrc = ce.lastModifiedSource {
          XCTAssertEqual(
            conflict.serverVersion?.lastModifiedSource,
            expSrc,
            "\(ctx) Sync Conflict last_modified_source mismatch for \(ce.itemId)"
          )
        }
        if let expStranded = ce.strandedChildren {
          let actualStranded = collectStrandedChildren(
            of: conflict.itemId,
            pendingMutations: pendingMutations,
            syncConflicts: syncConflicts
          )
          XCTAssertEqual(
            actualStranded,
            Set(expStranded),
            "\(ctx) Sync Conflict stranded_children mismatch for \(ce.itemId)"
          )
        }
      case "absent":
        XCTAssertNil(active, "\(ctx) expected absent Sync Conflict for \(ce.itemId), found: \(String(describing: active))")
      default:
        XCTFail("\(ctx) unexpected conflict state '\(expectedState)' for Swift tier")
      }
    }

    // 7. Active Share Link holds.
    for holdExp in expected.shareLinkHolds {
      let swiftTarget = toSwiftItemId(holdExp.itemId)
      let activeHold = activeShareHolds.first(where: { $0.itemId == swiftTarget })
      switch holdExp.state {
      case "held":
        guard let hold = activeHold else {
          XCTFail("\(ctx) expected active Share Link hold for \(holdExp.itemId)")
          continue
        }
        if let expCount = holdExp.activeShareCount {
          XCTAssertEqual(hold.observedActiveShareCount, expCount, "\(ctx) active_share_count mismatch for \(holdExp.itemId)")
        }
      case "confirmed_revoked":
        XCTAssertNil(activeHold, "\(ctx) expected Share Link hold confirmed_revoked for \(holdExp.itemId)")
        XCTAssertTrue(confirmedHolds.contains(holdExp.itemId), "\(ctx) expected \(holdExp.itemId) in confirmedHolds")
      case "cancelled_kept":
        XCTAssertNil(activeHold, "\(ctx) expected Share Link hold cancelled_kept for \(holdExp.itemId)")
        XCTAssertTrue(cancelledHolds.contains(holdExp.itemId), "\(ctx) expected \(holdExp.itemId) in cancelledHolds")
      case "absent":
        XCTAssertNil(activeHold, "\(ctx) expected absent Share Link hold for \(holdExp.itemId)")
      default:
        XCTFail("\(ctx) unknown share_link_hold state '\(holdExp.state)'")
      }
    }

    // 8. Final local item metadata, temp-ID bindings, write_etag, and uploaded bytes.
    for fi in expected.finalItems {
      var resolvedSid = fi.serverId
      if let logicalId = fi.logicalId {
        guard let swiftTemp = logicalToSwift[logicalId] else {
          XCTFail("\(ctx) final_items references unknown logical_id \(logicalId)")
          continue
        }
        let mapped = stateStore.mappedServerId(for: swiftTemp)
        if let expSid = fi.serverId {
          XCTAssertEqual(mapped, expSid, "\(ctx) logical-to-server ID mapping mismatch for \(logicalId)")
        }
        if resolvedSid == nil {
          resolvedSid = mapped
        }
      }
      guard let sid = resolvedSid else {
        XCTFail("\(ctx) final_item could not resolve server_id: \(fi)")
        continue
      }

      let cached = stateStore.cachedItem(for: sid)
      let savedETag = stateStore.writeETag(for: sid)

      if fi.trashed == true {
        XCTAssertNil(cached, "\(ctx) expected item \(sid) to be trashed (removed from stateStore), found \(String(describing: cached))")
        continue
      }
      if fi.trashed == false {
        XCTAssertNotNil(cached, "\(ctx) expected item \(sid) to NOT be trashed, but absent from stateStore")
      }

      let needsItem = fi.parentId != nil || fi.name != nil || fi.kind != nil || fi.writeEtag != nil || fi.contentSha256 != nil
      if needsItem {
        guard let item = cached else {
          XCTFail("\(ctx) expected final item \(sid) in stateStore")
          continue
        }
        if let expectedParentOpt = fi.parentId {
          XCTAssertEqual(item.parentId, expectedParentOpt, "\(ctx) final item \(sid) parent_id mismatch")
        }
        if let expName = fi.name {
          XCTAssertEqual(item.name, expName, "\(ctx) final item \(sid) name mismatch")
        }
        if let expKind = fi.kind {
          let actualKind = item.isFolder ? "folder" : "file"
          XCTAssertEqual(actualKind, expKind, "\(ctx) final item \(sid) kind mismatch")
        }
        if let expEtag = fi.writeEtag {
          let actualEtag = item.writeETag ?? savedETag
          XCTAssertEqual(actualEtag, expEtag, "\(ctx) final item \(sid) write_etag mismatch")
        }
        if let expSha = fi.contentSha256 {
          XCTAssertEqual(item.contentSha256?.lowercased(), expSha.lowercased(), "\(ctx) final item \(sid) content_sha256 metadata mismatch")
          if server.wasUploaded(sid) {
            guard let uploaded = server.uploadedBytes(for: sid) else {
              XCTFail("\(ctx) final item \(sid) was uploaded but no bytes were captured")
              continue
            }
            XCTAssertEqual(
              sha256Hex(uploaded).lowercased(),
              expSha.lowercased(),
              "\(ctx) final item \(sid) uploaded bytes SHA-256 mismatch"
            )
          }
        }
      }

      XCTAssertNil(fi.tags, "\(ctx) final_items.tags is not supported in Swift tier adapter")
      XCTAssertNil(fi.conflictCopyOf, "\(ctx) final_items.conflict_copy_of is not supported in Swift tier adapter")

      if let expUtf8 = fi.contentUtf8 {
        guard let uploaded = server.uploadedBytes(for: sid) else {
          XCTFail("\(ctx) final item \(sid) expected content_utf8 but no uploaded bytes were captured")
          continue
        }
        XCTAssertEqual(String(data: uploaded, encoding: .utf8), expUtf8, "\(ctx) final item \(sid) uploaded content_utf8 mismatch")
      }
    }

    // 9. Instance reachability.
    if let expectReachable = expected.instanceReachable {
      XCTAssertEqual(!lastDrainStoppedTransient, expectReachable, "\(ctx) instance_reachable mismatch")
    }
  }

  private func classifyChangeStatus(
    changeId: String,
    pendingMutations: [PendingDriveMutation],
    syncConflicts: [FileProviderConflictEnvelope],
    activeShareHolds: [PendingDriveMutation],
    preconditionsSupported: Bool
  ) -> String {
    guard let row = pendingMutations.first(where: { $0.id == changeId }) else {
      if discardedChangeIds.contains(changeId) {
        return "discarded"
      }
      if strandedDependentChangeIds.contains(changeId) {
        return "blocked_by_conflict"
      }
      if rootConflictChangeIds.contains(changeId) {
        return "conflict"
      }
      XCTAssertTrue(
        completedChangeIds.contains(changeId),
        "[\(vector.metadata.id)] pending change '\(changeId)' disappeared without recorded outcome"
      )
      return "completed"
    }

    if row.kind == .itemTrash
      && row.heldForActiveShareLinks
      && row.observedActiveShareCount > row.confirmedActiveShareCount
    {
      return "held_share_link"
    }

    if (row.kind == .itemRename || row.kind == .itemMove || row.kind == .itemTrash) && !preconditionsSupported {
      return "held_capability"
    }

    let conflictItemIds = Set(syncConflicts.map(\.itemId))
    if isMutationBlocked(row, byItemIds: conflictItemIds, allPending: pendingMutations) {
      return "blocked_by_conflict"
    }

    let holdItemIds = Set(activeShareHolds.map(\.itemId))
    if isMutationBlocked(row, byItemIds: holdItemIds, allPending: pendingMutations) {
      return "blocked_by_hold"
    }

    XCTAssertTrue(
      observedRetainedChangeIds.contains(changeId),
      "[\(vector.metadata.id)] pending change '\(changeId)' was never reported as retained in replay summary"
    )
    return "retained_retryable"
  }

  private func isMutationBlocked(
    _ mutation: PendingDriveMutation,
    byItemIds blockedIds: Set<String>,
    allPending: [PendingDriveMutation]
  ) -> Bool {
    guard !blockedIds.isEmpty else { return false }
    let seeds = [mutation.itemId, mutation.parentId, mutation.destinationId].compactMap { $0 }
    for seed in seeds {
      var cursor: String? = seed
      var visited: Set<String> = []
      while let current = cursor, !visited.contains(current) {
        visited.insert(current)
        if blockedIds.contains(current) {
          return true
        }
        if let cachedParent = stateStore.cachedItem(for: current)?.parentId {
          cursor = cachedParent
        } else if let pendingParent = allPending.first(where: { $0.itemId == current })?.parentId {
          cursor = pendingParent
        } else {
          cursor = nil
        }
      }
    }
    return false
  }

  private func collectStrandedChildren(
    of rootConflictItemId: String,
    pendingMutations: [PendingDriveMutation],
    syncConflicts: [FileProviderConflictEnvelope]
  ) -> Set<String> {
    var subtree: Set<String> = [rootConflictItemId]
    var changed = true
    while changed {
      changed = false
      for mut in pendingMutations {
        if let pid = mut.parentId, subtree.contains(pid), !subtree.contains(mut.itemId) {
          subtree.insert(mut.itemId)
          changed = true
        }
      }
      for env in syncConflicts {
        if let pid = env.parentId, subtree.contains(pid), !subtree.contains(env.itemId) {
          subtree.insert(env.itemId)
          changed = true
        }
      }
    }
    subtree.remove(rootConflictItemId)
    return Set(subtree.map(toLogicalItemId))
  }

  private func nthStubRequest(
    _ requests: [RecordedContractRequest],
    stubId: String,
    occurrence: Int
  ) -> RecordedContractRequest? {
    let matches = requests.filter { $0.stubId == stubId }
    guard occurrence >= 1, occurrence <= matches.count else { return nil }
    return matches[occurrence - 1]
  }

  private func summarize(_ requests: [RecordedContractRequest]) -> [String] {
    requests.map { "#\($0.orderIdx)[\($0.stubId ?? "default")] \($0.method) \($0.path)" }
  }
}

// MARK: - XCTest Suite

final class DriveOfflineContractVectorsTests: XCTestCase {
  /// Resolves `testdata/drive-offline-contract` via `OUTPOST_DRIVE_OFFLINE_CONTRACT_DIR`
  /// environment override or upward directory walk from `#filePath` (never SwiftPM `resources`).
  static func resolveContractDirectory(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    sourceFilePath: String = #filePath
  ) throws -> URL {
    let fm = FileManager.default
    if let overridePath = environment["OUTPOST_DRIVE_OFFLINE_CONTRACT_DIR"]?
      .trimmingCharacters(in: .whitespacesAndNewlines),
      !overridePath.isEmpty
    {
      let url = URL(fileURLWithPath: overridePath, isDirectory: true)
      var isDir: ObjCBool = false
      guard fm.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue else {
        throw NSError(
          domain: "DriveOfflineContractVectorsTests",
          code: 1,
          userInfo: [NSLocalizedDescriptionKey: "OUTPOST_DRIVE_OFFLINE_CONTRACT_DIR does not exist: \(overridePath)"]
        )
      }
      return url
    }

    var dir = URL(fileURLWithPath: sourceFilePath).deletingLastPathComponent()
    while true {
      let candidate = dir
        .appendingPathComponent("testdata", isDirectory: true)
        .appendingPathComponent("drive-offline-contract", isDirectory: true)
      let vectorsDir = candidate.appendingPathComponent("vectors", isDirectory: true)
      var isDir: ObjCBool = false
      if fm.fileExists(atPath: vectorsDir.path, isDirectory: &isDir), isDir.boolValue {
        return candidate
      }
      let parent = dir.deletingLastPathComponent()
      if parent.path == dir.path {
        throw NSError(
          domain: "DriveOfflineContractVectorsTests",
          code: 2,
          userInfo: [NSLocalizedDescriptionKey: "Could not locate testdata/drive-offline-contract walking upward from \(sourceFilePath)"]
        )
      }
      dir = parent
    }
  }

  private static func discoverVectorURLs(in contractDir: URL) throws -> [URL] {
    let vectorsDir = contractDir.appendingPathComponent("vectors", isDirectory: true)
    let entries = try FileManager.default.contentsOfDirectory(
      at: vectorsDir,
      includingPropertiesForKeys: nil,
      options: [.skipsHiddenFiles]
    )
    return entries
      .filter { $0.pathExtension.lowercased() == "json" }
      .sorted { $0.lastPathComponent < $1.lastPathComponent }
  }

  private static func validateTier(_ rawTier: String, vectorId: String) throws -> KnownVectorTier {
    guard let tier = KnownVectorTier(rawValue: rawTier) else {
      throw NSError(
        domain: "DriveOfflineContractVectorsTests",
        code: 3,
        userInfo: [NSLocalizedDescriptionKey: "Vector '\(vectorId)' declares unknown tier '\(rawTier)'"]
      )
    }
    return tier
  }

  func testUnknownTierFailsValidation() {
    XCTAssertThrowsError(try Self.validateTier("future_unregistered_tier", vectorId: "99-unknown"))
  }

  func testContractDirectoryEnvOverrideResolvesAndRejectsMissingPath() throws {
    let defaultDir = try Self.resolveContractDirectory()
    let overridden = try Self.resolveContractDirectory(
      environment: ["OUTPOST_DRIVE_OFFLINE_CONTRACT_DIR": defaultDir.path],
      sourceFilePath: "/nonexistent/path/File.swift"
    )
    XCTAssertEqual(overridden.standardizedFileURL.path, defaultDir.standardizedFileURL.path)

    let missingDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-missing-contract-dir-\(UUID().uuidString)", isDirectory: true)
    XCTAssertThrowsError(
      try Self.resolveContractDirectory(
        environment: ["OUTPOST_DRIVE_OFFLINE_CONTRACT_DIR": missingDir.path],
        sourceFilePath: "/nonexistent/path/File.swift"
      )
    )
  }

  func testExecuteAllSwiftTierOfflineDriveContractVectors() throws {
    let contractDir = try Self.resolveContractDirectory()
    let vectorURLs = try Self.discoverVectorURLs(in: contractDir)
    XCTAssertFalse(vectorURLs.isEmpty, "Contract vector catalog at \(contractDir.path) must not be empty")

    var seenIds: Set<String> = []
    var tierCounts: [KnownVectorTier: Int] = [:]
    var executedIds: [String] = []

    for url in vectorURLs {
      let data = try Data(contentsOf: url)
      let vector = try JSONDecoder().decode(ContractVector.self, from: data)
      let expectedStem = url.deletingPathExtension().lastPathComponent
      XCTAssertEqual(vector.metadata.id, expectedStem, "Vector metadata.id must match filename stem \(expectedStem)")
      XCTAssertTrue(seenIds.insert(vector.metadata.id).inserted, "Duplicate vector id \(vector.metadata.id)")

      let tier = try Self.validateTier(vector.metadata.tier, vectorId: vector.metadata.id)
      tierCounts[tier, default: 0] += 1

      guard tier.isSwiftTier else {
        continue
      }

      let runner = try SwiftContractVectorRunner(vector: vector, tier: tier)
      defer { runner.cleanup() }
      try runner.run()
      executedIds.append(vector.metadata.id)
    }

    // Zero-skip conformance assertions across all Swift tiers.
    let expectedSwiftCount =
      (tierCounts[.coreReplay] ?? 0)
      + (tierCounts[.tusWire] ?? 0)
      + (tierCounts[.mobileCapabilityGate] ?? 0)

    XCTAssertGreaterThanOrEqual(tierCounts[.coreReplay] ?? 0, 19, "Expected at least 19 core_replay vectors")
    XCTAssertGreaterThanOrEqual(tierCounts[.tusWire] ?? 0, 1, "Expected at least 1 tus_wire vector")
    XCTAssertGreaterThanOrEqual(tierCounts[.mobileCapabilityGate] ?? 0, 1, "Expected at least 1 mobile_capability_gate vector")
    XCTAssertEqual(executedIds.count, expectedSwiftCount, "Zero-skip requirement: must execute 100% of Swift-tier vectors")
  }
}
