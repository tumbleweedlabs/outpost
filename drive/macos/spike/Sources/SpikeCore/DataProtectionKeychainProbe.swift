import Foundation
import Security

public enum KeychainStatusKind: String, Sendable, Codable, Equatable {
    case success
    case missingEntitlement
    case itemNotFound
    case duplicateItem
    case interactionNotAllowed
    case otherError
}

public struct KeychainStatusClassification: Sendable, Codable, Equatable {
    public let kind: KeychainStatusKind
    public let osStatus: OSStatus
    public let message: String
}

public struct KeychainProbeResult: Sendable, Codable, Equatable {
    public let status: SpikeStatus
    public let operation: String
    public let actor: String
    public let accessGroup: String
    public let classification: KeychainStatusClassification
    public let value: String?
    public let detail: String

    public init(
        status: SpikeStatus,
        operation: String,
        actor: String,
        accessGroup: String,
        classification: KeychainStatusClassification,
        value: String?,
        detail: String
    ) {
        self.status = status
        self.operation = operation
        self.actor = actor
        self.accessGroup = accessGroup
        self.classification = classification
        self.value = value
        self.detail = detail
    }
}

public enum DataProtectionKeychainProbe {
    public static func makeQuery(
        service: String,
        account: String,
        accessGroup: String
    ) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword as String,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: accessGroup,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String,
            kSecAttrSynchronizable as String: false,
        ]
    }

    public static func classifyStatus(_ status: OSStatus) -> KeychainStatusClassification {
        let message = (SecCopyErrorMessageString(status, nil) as String?) ?? "OSStatus(\(status))"
        let kind: KeychainStatusKind
        switch status {
        case errSecSuccess:
            kind = .success
        case errSecMissingEntitlement:
            kind = .missingEntitlement
        case errSecItemNotFound:
            kind = .itemNotFound
        case errSecDuplicateItem:
            kind = .duplicateItem
        case errSecInteractionNotAllowed:
            kind = .interactionNotAllowed
        default:
            kind = .otherError
        }
        return KeychainStatusClassification(kind: kind, osStatus: status, message: message)
    }

    public static func write(
        value: String,
        service: String,
        account: String,
        accessGroup: String,
        actor: String
    ) -> KeychainProbeResult {
        var deleteQuery = makeQuery(service: service, account: account, accessGroup: accessGroup)
        deleteQuery.removeValue(forKey: kSecAttrAccessible as String)
        _ = SecItemDelete(deleteQuery as CFDictionary)

        var addQuery = makeQuery(service: service, account: account, accessGroup: accessGroup)
        addQuery[kSecValueData as String] = Data(value.utf8)

        let status = SecItemAdd(addQuery as CFDictionary, nil)
        let classification = classifyStatus(status)
        let detail: String
        if status == errSecSuccess {
            detail = "Wrote Data Protection Keychain item in access group \(accessGroup)"
        } else if status == errSecMissingEntitlement {
            detail = "errSecMissingEntitlement (-34018): missing keychain-access-groups or macOS provisioning profile for \(accessGroup)"
        } else {
            detail = "SecItemAdd failed: \(classification.message) (\(status))"
        }
        return KeychainProbeResult(
            status: status == errSecSuccess ? .pass : .fail,
            operation: "write",
            actor: actor,
            accessGroup: accessGroup,
            classification: classification,
            value: status == errSecSuccess ? value : nil,
            detail: detail
        )
    }

    public static func read(
        service: String,
        account: String,
        accessGroup: String,
        actor: String
    ) -> KeychainProbeResult {
        var query = makeQuery(service: service, account: account, accessGroup: accessGroup)
        query.removeValue(forKey: kSecAttrAccessible as String)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        let classification = classifyStatus(status)
        let value = (item as? Data).flatMap { String(data: $0, encoding: .utf8) }
        let detail: String
        if status == errSecSuccess {
            detail = "Read Data Protection Keychain item from access group \(accessGroup)"
        } else if status == errSecMissingEntitlement {
            detail = "errSecMissingEntitlement (-34018): missing keychain-access-groups or macOS provisioning profile for \(accessGroup)"
        } else {
            detail = "SecItemCopyMatching failed: \(classification.message) (\(status))"
        }
        return KeychainProbeResult(
            status: status == errSecSuccess ? .pass : .fail,
            operation: "read",
            actor: actor,
            accessGroup: accessGroup,
            classification: classification,
            value: value,
            detail: detail
        )
    }

    public static func delete(
        service: String,
        account: String,
        accessGroup: String,
        actor: String
    ) -> KeychainProbeResult {
        var query = makeQuery(service: service, account: account, accessGroup: accessGroup)
        query.removeValue(forKey: kSecAttrAccessible as String)
        let status = SecItemDelete(query as CFDictionary)
        let classification = classifyStatus(status)
        let ok = (status == errSecSuccess || status == errSecItemNotFound)
        return KeychainProbeResult(
            status: ok ? .pass : .fail,
            operation: "delete",
            actor: actor,
            accessGroup: accessGroup,
            classification: classification,
            value: nil,
            detail: ok ? "Cleaned up Keychain probe item (\(classification.message))" : "SecItemDelete failed: \(classification.message) (\(status))"
        )
    }
}
