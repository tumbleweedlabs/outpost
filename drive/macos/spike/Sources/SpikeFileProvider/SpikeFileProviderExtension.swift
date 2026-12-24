import AppKit
@preconcurrency import FileProvider
import Foundation
import SpikeCore
import UniformTypeIdentifiers

// MARK: - Virtual Item Model

struct SpikeVirtualItemRecord: Codable, Sendable {
    var itemID: String
    var parentID: String
    var filename: String
    var content: String
    var isDirectory: Bool
    var eagerKeepDownloaded: Bool
    var contentVersion: Int
    var metadataVersion: Int
    var modifiedAt: Date
}

final class SpikeVirtualItem: NSObject, NSFileProviderItem, @unchecked Sendable {
    private let record: SpikeVirtualItemRecord

    init(record: SpikeVirtualItemRecord) {
        self.record = record
    }

    var itemIdentifier: NSFileProviderItemIdentifier {
        if record.itemID == NSFileProviderItemIdentifier.rootContainer.rawValue {
            return .rootContainer
        }
        return NSFileProviderItemIdentifier(record.itemID)
    }

    var parentItemIdentifier: NSFileProviderItemIdentifier {
        if record.parentID == NSFileProviderItemIdentifier.rootContainer.rawValue {
            return .rootContainer
        }
        return NSFileProviderItemIdentifier(record.parentID)
    }

    var filename: String { record.filename }

    var contentType: UTType {
        record.isDirectory ? .folder : .plainText
    }

    var documentSize: NSNumber? {
        record.isDirectory ? nil : NSNumber(value: record.content.utf8.count)
    }

    var contentModificationDate: Date? { record.modifiedAt }
    var creationDate: Date? { record.modifiedAt }

    var itemVersion: NSFileProviderItemVersion {
        NSFileProviderItemVersion(
            contentVersion: Data("c\(record.contentVersion)".utf8),
            metadataVersion: Data("m\(record.metadataVersion)".utf8)
        )
    }

    var capabilities: NSFileProviderItemCapabilities {
        if record.isDirectory {
            return [.allowsReading, .allowsWriting, .allowsAddingSubItems, .allowsContentEnumerating, .allowsRenaming, .allowsReparenting, .allowsDeleting]
        }
        return [.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsDeleting, .allowsTrashing]
    }

    var contentPolicy: NSFileProviderContentPolicy {
        if record.itemID == NSFileProviderItemIdentifier.rootContainer.rawValue {
            return .downloadLazily
        }
        return record.eagerKeepDownloaded ? .downloadEagerlyAndKeepDownloaded : .inherited
    }
}

// MARK: - Thread-safe Catalog Store

final class SpikeCatalogStore: @unchecked Sendable {
    private let lock = NSLock()
    private let containerURL: URL?
    private var items: [String: SpikeVirtualItemRecord]
    private var anchorCounter: Int = 1

    init(containerURL: URL?) {
        self.containerURL = containerURL
        let now = Date()
        let defaults: [SpikeVirtualItemRecord] = [
            SpikeVirtualItemRecord(
                itemID: "spike-hello",
                parentID: NSFileProviderItemIdentifier.rootContainer.rawValue,
                filename: "spike-hello.txt",
                content: "Hello from Outpost Drive macOS Spike!\n",
                isDirectory: false,
                eagerKeepDownloaded: false,
                contentVersion: 1,
                metadataVersion: 1,
                modifiedAt: now
            ),
            SpikeVirtualItemRecord(
                itemID: "spike-pinned",
                parentID: NSFileProviderItemIdentifier.rootContainer.rawValue,
                filename: "spike-pinned.txt",
                content: "Marked downloadEagerlyAndKeepDownloaded\n",
                isDirectory: false,
                eagerKeepDownloaded: true,
                contentVersion: 1,
                metadataVersion: 1,
                modifiedAt: now
            ),
            SpikeVirtualItemRecord(
                itemID: "spike-delete-me",
                parentID: NSFileProviderItemIdentifier.rootContainer.rawValue,
                filename: "spike-delete-me.txt",
                content: "Delete me in Finder to test supportsSyncingTrash=false\n",
                isDirectory: false,
                eagerKeepDownloaded: false,
                contentVersion: 1,
                metadataVersion: 1,
                modifiedAt: now
            ),
            SpikeVirtualItemRecord(
                itemID: "spike-delete-folder",
                parentID: NSFileProviderItemIdentifier.rootContainer.rawValue,
                filename: "spike-delete-folder",
                content: "",
                isDirectory: true,
                eagerKeepDownloaded: false,
                contentVersion: 1,
                metadataVersion: 1,
                modifiedAt: now
            ),
            SpikeVirtualItemRecord(
                itemID: "spike-delete-folder-child",
                parentID: "spike-delete-folder",
                filename: "nested.txt",
                content: "Nested file inside folder for Trash gate test\n",
                isDirectory: false,
                eagerKeepDownloaded: false,
                contentVersion: 1,
                metadataVersion: 1,
                modifiedAt: now
            ),
        ]
        var initial: [String: SpikeVirtualItemRecord] = [:]
        for item in defaults {
            initial[item.itemID] = item
        }
        self.items = initial
        loadFromDiskIfPresent()
    }

    private var catalogFileURL: URL? {
        containerURL?
            .appendingPathComponent("spike-state", isDirectory: true)
            .appendingPathComponent("catalog.json", isDirectory: false)
    }

    private func loadFromDiskIfPresent() {
        guard let url = catalogFileURL,
              let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode([String: SpikeVirtualItemRecord].self, from: data),
              !decoded.isEmpty else {
            return
        }
        items = decoded
    }

    private func persistLocked() {
        guard let url = catalogFileURL else { return }
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        if let data = try? JSONEncoder().encode(items) {
            try? data.write(to: url, options: .atomic)
        }
    }

    func item(for id: String) -> SpikeVirtualItemRecord? {
        lock.lock()
        defer { lock.unlock() }
        if id == NSFileProviderItemIdentifier.rootContainer.rawValue {
            return SpikeVirtualItemRecord(
                itemID: NSFileProviderItemIdentifier.rootContainer.rawValue,
                parentID: NSFileProviderItemIdentifier.rootContainer.rawValue,
                filename: "Outpost Drive Spike",
                content: "",
                isDirectory: true,
                eagerKeepDownloaded: false,
                contentVersion: 1,
                metadataVersion: 1,
                modifiedAt: Date()
            )
        }
        return items[id]
    }

    func children(of parentID: String) -> [SpikeVirtualItemRecord] {
        lock.lock()
        defer { lock.unlock() }
        return items.values
            .filter { $0.parentID == parentID }
            .sorted { $0.filename < $1.filename }
    }

    func allItems() -> [SpikeVirtualItemRecord] {
        lock.lock()
        defer { lock.unlock() }
        return items.values.sorted { $0.filename < $1.filename }
    }

    func upsert(_ record: SpikeVirtualItemRecord) {
        lock.lock()
        defer { lock.unlock() }
        items[record.itemID] = record
        anchorCounter += 1
        persistLocked()
    }

    func remove(itemID: String) {
        lock.lock()
        defer { lock.unlock() }
        var toRemove: Set<String> = [itemID]
        var changed = true
        while changed {
            changed = false
            for (id, rec) in items where toRemove.contains(rec.parentID) && !toRemove.contains(id) {
                toRemove.insert(id)
                changed = true
            }
        }
        for id in toRemove {
            items.removeValue(forKey: id)
        }
        anchorCounter += 1
        persistLocked()
    }

    func currentAnchor() -> NSFileProviderSyncAnchor {
        lock.lock()
        defer { lock.unlock() }
        return NSFileProviderSyncAnchor(Data("anchor-\(anchorCounter)".utf8))
    }
}

// MARK: - Enumerator

final class SpikeEnumerator: NSObject, NSFileProviderEnumerator, @unchecked Sendable {
    private let containerIdentifier: NSFileProviderItemIdentifier
    private let store: SpikeCatalogStore

    init(containerIdentifier: NSFileProviderItemIdentifier, store: SpikeCatalogStore) {
        self.containerIdentifier = containerIdentifier
        self.store = store
    }

    func invalidate() {}

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        let records: [SpikeVirtualItemRecord]
        if containerIdentifier == .workingSet {
            records = store.allItems()
        } else {
            records = store.children(of: containerIdentifier.rawValue)
        }
        observer.didEnumerate(records.map { SpikeVirtualItem(record: $0) })
        observer.finishEnumerating(upTo: nil)
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        let records = store.allItems()
        observer.didUpdate(records.map { SpikeVirtualItem(record: $0) })
        observer.finishEnumeratingChanges(upTo: store.currentAnchor(), moreComing: false)
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        completionHandler(store.currentAnchor())
    }
}

// MARK: - Restricted XPC Control Service

final class SpikeControlServiceSource: NSObject, NSFileProviderServiceSource, NSXPCListenerDelegate, SpikeControlXPCProtocol, @unchecked Sendable {
    let serviceName: NSFileProviderServiceName
    let isRestricted: Bool = true

    private let domain: NSFileProviderDomain
    private let config: SpikeConfig
    private let containerURL: URL?
    private let listener: NSXPCListener

    init(domain: NSFileProviderDomain, config: SpikeConfig, containerURL: URL?) {
        self.domain = domain
        self.config = config
        self.containerURL = containerURL
        self.serviceName = NSFileProviderServiceName(config.xpcServiceName)
        self.listener = NSXPCListener.anonymous()
        super.init()
        self.listener.delegate = self
        self.listener.resume()
    }

    func makeListenerEndpoint() throws -> NSXPCListenerEndpoint {
        listener.endpoint
    }

    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection newConnection: NSXPCConnection) -> Bool {
        newConnection.exportedInterface = NSXPCInterface(with: SpikeControlXPCProtocol.self)
        newConnection.exportedObject = self
        newConnection.resume()
        return true
    }

    func ping(reply: @escaping @Sendable (String) -> Void) {
        let result = SpikeProbeResult(
            probe: "xpc-ping",
            actor: "appex",
            status: .pass,
            detail: "Restricted NSFileProviderServiceSource XPC connected to sandboxed .appex",
            metadata: [
                "pid": String(ProcessInfo.processInfo.processIdentifier),
                "bundleID": Bundle.main.bundleIdentifier ?? "<nil>",
                "domainID": domain.identifier.rawValue,
                "supportsSyncingTrash": String(domain.supportsSyncingTrash),
            ]
        )
        reply(SpikeJSON.encode(result))
    }

    func probeAppGroup(nonce: String, reply: @escaping @Sendable (String) -> Void) {
        guard let container = containerURL else {
            let res = SpikeProbeResult(
                probe: "appgroup",
                actor: "appex",
                status: .fail,
                detail: "containerURL(forSecurityApplicationGroupIdentifier: \(config.appGroupID)) returned nil"
            )
            reply(SpikeJSON.encode(res))
            return
        }
        let write = AppGroupProbe.writeMarker(in: container, actor: "appex", nonce: nonce)
        let read = AppGroupProbe.readMarkers(in: container)
        let payload: [String: String] = [
            "writeStatus": write.status.rawValue,
            "writeDetail": write.detail,
            "excludedFromBackup": String(write.excludedFromBackup),
            "readStatus": read.status.rawValue,
            "markers": SpikeJSON.encode(read.markers, pretty: false),
            "containerPath": container.path,
        ]
        let overall: SpikeStatus = (write.status == .pass && read.status == .pass) ? .pass : .fail
        let res = SpikeProbeResult(
            probe: "appgroup",
            actor: "appex",
            status: overall,
            detail: overall == .pass ? "appex read/wrote App Group container" : write.detail,
            metadata: payload
        )
        reply(SpikeJSON.encode(res))
    }

    func probeKeychain(writeNonce: String?, reply: @escaping @Sendable (String) -> Void) {
        if let nonce = writeNonce, !nonce.isEmpty {
            let written = DataProtectionKeychainProbe.write(
                value: nonce,
                service: config.keychainService,
                account: config.keychainAccount,
                accessGroup: config.keychainAccessGroup,
                actor: "appex"
            )
            reply(SpikeJSON.encode(written))
        } else {
            let read = DataProtectionKeychainProbe.read(
                service: config.keychainService,
                account: config.keychainAccount,
                accessGroup: config.keychainAccessGroup,
                actor: "appex"
            )
            reply(SpikeJSON.encode(read))
        }
    }

    func probeLoopbackATS(ipv4URL: String, ipv6URL: String, reply: @escaping @Sendable (String) -> Void) {
        Task {
            var metadata: [String: String] = [:]
            var allPass = true

            if let v4 = URL(string: ipv4URL) {
                let r4 = await LoopbackATSProbe.probe(url: v4, family: .ipv4)
                metadata["ipv4Status"] = r4.status.rawValue
                metadata["ipv4Detail"] = r4.detail
                if r4.status != .pass { allPass = false }
            }
            if let v6 = URL(string: ipv6URL) {
                let r6 = await LoopbackATSProbe.probe(url: v6, family: .ipv6)
                metadata["ipv6Status"] = r6.status.rawValue
                metadata["ipv6Detail"] = r6.detail
                if r6.status != .pass { allPass = false }
            }
            let result = SpikeProbeResult(
                probe: "ats-loopback",
                actor: "appex",
                status: allPass ? .pass : .fail,
                detail: allPass ? "Sandboxed .appex reached IPv4 and IPv6 plaintext loopback under strict ATS" : "Loopback ATS failure in .appex",
                metadata: metadata
            )
            reply(SpikeJSON.encode(result))
        }
    }

    func probeWakeCompanionApp(mode: String, reply: @escaping @Sendable (String) -> Void) {
        let nonce = UUID().uuidString
        let wakeURL = URL(string: "\(config.urlScheme)://wake?nonce=\(nonce)&autoQuit=1")!

        if mode == "bundleURL" {
            let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: config.appBundleID)
            guard let appURL else {
                let res = SpikeProbeResult(
                    probe: "wake-companion-app",
                    actor: "appex",
                    status: .fail,
                    detail: "NSWorkspace.urlForApplication(withBundleIdentifier: \(config.appBundleID)) returned nil",
                    metadata: ["mode": mode, "nonce": nonce]
                )
                reply(SpikeJSON.encode(res))
                return
            }
            let openConfig = NSWorkspace.OpenConfiguration()
            openConfig.activates = false
            openConfig.addsToRecentItems = false
            openConfig.arguments = ["--wake-nonce", nonce, "--auto-quit"]
            NSWorkspace.shared.openApplication(at: appURL, configuration: openConfig) { runningApp, error in
                if let error {
                    let nsErr = error as NSError
                    let res = SpikeProbeResult(
                        probe: "wake-companion-app",
                        actor: "appex",
                        status: .fail,
                        detail: "NSWorkspace.openApplication failed: \(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)",
                        metadata: ["mode": mode, "nonce": nonce, "appURL": appURL.path]
                    )
                    reply(SpikeJSON.encode(res))
                } else {
                    let res = SpikeProbeResult(
                        probe: "wake-companion-app",
                        actor: "appex",
                        status: .pass,
                        detail: "NSWorkspace.openApplication launched companion .app from sandboxed .appex",
                        metadata: [
                            "mode": mode,
                            "nonce": nonce,
                            "appURL": appURL.path,
                            "launchedPID": String(runningApp?.processIdentifier ?? -1),
                        ]
                    )
                    reply(SpikeJSON.encode(res))
                }
            }
        } else {
            let openConfig = NSWorkspace.OpenConfiguration()
            openConfig.activates = false
            openConfig.addsToRecentItems = false
            NSWorkspace.shared.open(wakeURL, configuration: openConfig) { runningApp, error in
                if let error {
                    let nsErr = error as NSError
                    let res = SpikeProbeResult(
                        probe: "wake-companion-app",
                        actor: "appex",
                        status: .fail,
                        detail: "NSWorkspace.open(urlScheme) failed: \(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)",
                        metadata: ["mode": mode, "nonce": nonce, "wakeURL": wakeURL.absoluteString]
                    )
                    reply(SpikeJSON.encode(res))
                } else {
                    let res = SpikeProbeResult(
                        probe: "wake-companion-app",
                        actor: "appex",
                        status: .pass,
                        detail: "NSWorkspace.open(urlScheme) launched companion .app from sandboxed .appex",
                        metadata: [
                            "mode": mode,
                            "nonce": nonce,
                            "wakeURL": wakeURL.absoluteString,
                            "launchedPID": String(runningApp?.processIdentifier ?? -1),
                        ]
                    )
                    reply(SpikeJSON.encode(res))
                }
            }
        }
    }

    func probeSelfDisconnect(reason: String, reply: @escaping @Sendable (String) -> Void) {
        guard let manager = NSFileProviderManager(for: domain) else {
            let res = SpikeProbeResult(
                probe: "appex-self-disconnect",
                actor: "appex",
                status: .fail,
                detail: "NSFileProviderManager(for: domain) returned nil inside .appex"
            )
            reply(SpikeJSON.encode(res))
            return
        }
        manager.disconnect(reason: reason, options: [.temporary]) { error in
            if let error {
                let nsErr = error as NSError
                let res = SpikeProbeResult(
                    probe: "appex-self-disconnect",
                    actor: "appex",
                    status: .fail,
                    detail: "disconnect failed inside .appex: \(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)"
                )
                reply(SpikeJSON.encode(res))
            } else {
                // Immediately reconnect so subsequent probes in the same domain continue cleanly.
                manager.reconnect { reconnectError in
                    let reconnectNote = reconnectError.map { " (reconnect error: \($0.localizedDescription))" } ?? " (reconnected cleanly)"
                    let res = SpikeProbeResult(
                        probe: "appex-self-disconnect",
                        actor: "appex",
                        status: .pass,
                        detail: "NSFileProviderManager.disconnect succeeded from inside .appex\(reconnectNote)"
                    )
                    reply(SpikeJSON.encode(res))
                }
            }
        }
    }

    func probeSelfRemove(mode: String, reply: @escaping @Sendable (String) -> Void) {
        let removalMode: NSFileProviderManager.DomainRemovalMode =
            (mode == "preserveDirtyUserData") ? .preserveDirtyUserData : .removeAll
        NSFileProviderManager.remove(domain, mode: removalMode) { preservedURL, error in
            if let error {
                let nsErr = error as NSError
                let res = SpikeProbeResult(
                    probe: "appex-self-remove",
                    actor: "appex",
                    status: .fail,
                    detail: "NSFileProviderManager.remove failed inside .appex: \(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)",
                    metadata: ["mode": mode]
                )
                reply(SpikeJSON.encode(res))
            } else {
                let res = SpikeProbeResult(
                    probe: "appex-self-remove",
                    actor: "appex",
                    status: .pass,
                    detail: "NSFileProviderManager.remove(\(mode)) succeeded from inside .appex",
                    metadata: [
                        "mode": mode,
                        "preservedLocation": preservedURL?.path ?? "<nil>",
                    ]
                )
                reply(SpikeJSON.encode(res))
            }
        }
    }

    func fetchFallbackToken(reply: @escaping @Sendable (String) -> Void) {
        let kc = DataProtectionKeychainProbe.read(
            service: config.keychainService,
            account: config.keychainAccount,
            accessGroup: config.keychainAccessGroup,
            actor: "appex"
        )
        let ok = (kc.status == .pass && kc.value != nil)
        let res = SpikeProbeResult(
            probe: "xpc-fallback-token",
            actor: "appex",
            status: ok ? .pass : .fail,
            detail: ok
                ? "Restricted XPC supplied real Data Protection Keychain token from sandboxed .appex"
                : "Restricted XPC could not read Data Protection Keychain token: \(kc.detail)",
            metadata: [
                "token": kc.value ?? "",
                "osStatus": String(kc.classification.osStatus),
            ]
        )
        reply(SpikeJSON.encode(res))
    }

    func listRecordedEvents(reply: @escaping @Sendable (String) -> Void) {
        guard let container = containerURL else {
            reply("[]")
            return
        }
        let events = SpikeEventLog.readAll(in: container)
        reply(SpikeJSON.encode(events))
    }
}

// MARK: - Main NSFileProviderReplicatedExtension

@objc(SpikeFileProviderExtension)
public final class SpikeFileProviderExtension: NSObject, NSFileProviderReplicatedExtension, NSFileProviderCustomAction, NSFileProviderServicing, @unchecked Sendable {
    private let domain: NSFileProviderDomain
    private let config: SpikeConfig
    private let containerURL: URL?
    private let store: SpikeCatalogStore
    private let controlService: SpikeControlServiceSource

    public required init(domain: NSFileProviderDomain) {
        self.domain = domain
        self.config = SpikeConfig.fromEnvironment()
        self.containerURL = AppGroupProbe.resolveContainerURL(appGroupID: config.appGroupID)
        self.store = SpikeCatalogStore(containerURL: containerURL)
        self.controlService = SpikeControlServiceSource(domain: domain, config: config, containerURL: containerURL)
        super.init()
        recordEvent(category: "init", itemID: nil, detail: "Initialized extension for domain=\(domain.identifier.rawValue) supportsSyncingTrash=\(domain.supportsSyncingTrash)")
    }

    public func invalidate() {
        recordEvent(category: "invalidate", itemID: nil, detail: "Extension invalidated")
    }

    private func recordEvent(category: String, itemID: String?, detail: String) {
        guard let container = containerURL else { return }
        try? SpikeEventLog.append(
            in: container,
            event: SpikeEvent(actor: "appex", category: category, itemID: itemID, detail: detail)
        )
    }

    public func item(
        for identifier: NSFileProviderItemIdentifier,
        request: NSFileProviderRequest,
        completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void
    ) -> Progress {
        if let record = store.item(for: identifier.rawValue) {
            completionHandler(SpikeVirtualItem(record: record), nil)
        } else {
            completionHandler(nil, NSFileProviderError(.noSuchItem))
        }
        return Progress()
    }

    public func fetchContents(
        for itemIdentifier: NSFileProviderItemIdentifier,
        version requestedVersion: NSFileProviderItemVersion?,
        request: NSFileProviderRequest,
        completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void
    ) -> Progress {
        guard let record = store.item(for: itemIdentifier.rawValue) else {
            completionHandler(nil, nil, NSFileProviderError(.noSuchItem))
            return Progress()
        }
        do {
            let tempDir = try NSFileProviderManager(for: domain)?.temporaryDirectoryURL()
                ?? FileManager.default.temporaryDirectory
            let tempFile = tempDir.appendingPathComponent("fetch-\(UUID().uuidString)-\(record.filename)")
            try Data(record.content.utf8).write(to: tempFile, options: .atomic)
            recordEvent(category: "fetchContents", itemID: itemIdentifier.rawValue, detail: "Served \(record.content.utf8.count) bytes")
            completionHandler(tempFile, SpikeVirtualItem(record: record), nil)
        } catch {
            completionHandler(nil, nil, error)
        }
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
        // Deterministic hook to keep a file dirty/unsynced for preserveDirtyUserData testing!
        if itemTemplate.filename.hasPrefix("dirty-hold-") {
            recordEvent(category: "createItem-held-dirty", itemID: itemTemplate.itemIdentifier.rawValue, detail: "Held \(itemTemplate.filename) as unsynced dirty item (.serverUnreachable)")
            completionHandler(nil, [], false, NSFileProviderError(.serverUnreachable))
            return Progress()
        }

        let content: String
        if let url, let data = try? Data(contentsOf: url) {
            content = String(data: data, encoding: .utf8) ?? "<binary:\(data.count)>"
        } else {
            content = ""
        }
        let isDirectory = (itemTemplate.contentType == .folder)
        let newID = "item-\(UUID().uuidString.prefix(8))"
        let record = SpikeVirtualItemRecord(
            itemID: newID,
            parentID: itemTemplate.parentItemIdentifier.rawValue,
            filename: itemTemplate.filename,
            content: content,
            isDirectory: isDirectory,
            eagerKeepDownloaded: false,
            contentVersion: 1,
            metadataVersion: 1,
            modifiedAt: Date()
        )
        store.upsert(record)
        recordEvent(category: "createItem", itemID: newID, detail: "Created \(record.filename)")
        completionHandler(SpikeVirtualItem(record: record), [], false, nil)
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
        if item.parentItemIdentifier == .trashContainer {
            recordEvent(
                category: "reparentToTrash",
                itemID: item.itemIdentifier.rawValue,
                detail: "modifyItem reparented \(item.filename) to .trashContainer (unexpected when supportsSyncingTrash=false)"
            )
        }
        if item.filename.hasPrefix("dirty-hold-") {
            recordEvent(category: "modifyItem-held-dirty", itemID: item.itemIdentifier.rawValue, detail: "Held modification to \(item.filename) (.serverUnreachable)")
            completionHandler(nil, [], false, NSFileProviderError(.serverUnreachable))
            return Progress()
        }

        guard var record = store.item(for: item.itemIdentifier.rawValue) else {
            completionHandler(nil, [], false, NSFileProviderError(.noSuchItem))
            return Progress()
        }

        if changedFields.contains(.filename) {
            record.filename = item.filename
            record.metadataVersion += 1
        }
        if changedFields.contains(.parentItemIdentifier) {
            record.parentID = item.parentItemIdentifier.rawValue
            record.metadataVersion += 1
        }
        if changedFields.contains(.contents), let newContents, let data = try? Data(contentsOf: newContents) {
            record.content = String(data: data, encoding: .utf8) ?? "<binary:\(data.count)>"
            record.contentVersion += 1
        }
        record.modifiedAt = Date()
        store.upsert(record)
        recordEvent(category: "modifyItem", itemID: record.itemID, detail: "Modified \(record.filename) fields=\(changedFields.rawValue)")
        completionHandler(SpikeVirtualItem(record: record), [], false, nil)
        return Progress()
    }

    public func deleteItem(
        identifier: NSFileProviderItemIdentifier,
        baseVersion version: NSFileProviderItemVersion,
        options: NSFileProviderDeleteItemOptions = [],
        request: NSFileProviderRequest,
        completionHandler: @escaping (Error?) -> Void
    ) -> Progress {
        let name = store.item(for: identifier.rawValue)?.filename ?? "<unknown>"
        store.remove(itemID: identifier.rawValue)
        recordEvent(
            category: "deleteItem",
            itemID: identifier.rawValue,
            detail: "deleteItem invoked for \(name) (supportsSyncingTrash=\(domain.supportsSyncingTrash), options=\(options.rawValue))"
        )
        completionHandler(nil)
        return Progress()
    }

    public func enumerator(
        for containerItemIdentifier: NSFileProviderItemIdentifier,
        request: NSFileProviderRequest
    ) throws -> NSFileProviderEnumerator {
        SpikeEnumerator(containerIdentifier: containerItemIdentifier, store: store)
    }

    // MARK: - NSFileProviderServicing

    public func supportedServiceSources(
        for itemIdentifier: NSFileProviderItemIdentifier,
        completionHandler: @escaping ([NSFileProviderServiceSource]?, Error?) -> Void
    ) -> Progress {
        completionHandler([controlService], nil)
        return Progress()
    }

    // MARK: - NSFileProviderCustomAction

    public func performAction(
        identifier actionIdentifier: NSFileProviderExtensionActionIdentifier,
        onItemsWithIdentifiers itemIdentifiers: [NSFileProviderItemIdentifier],
        completionHandler: @escaping (Error?) -> Void
    ) -> Progress {
        let ids = itemIdentifiers.map(\.rawValue).joined(separator: ",")
        recordEvent(category: "performAction", itemID: ids, detail: "Action \(actionIdentifier.rawValue) triggered")
        let nonce = UUID().uuidString
        nonisolated(unsafe) let finish = completionHandler
        if let wakeURL = URL(string: "\(config.urlScheme)://copy-share-link?items=\(ids)&nonce=\(nonce)&autoQuit=1") {
            let openConfig = NSWorkspace.OpenConfiguration()
            openConfig.activates = false
            NSWorkspace.shared.open(wakeURL, configuration: openConfig) { [weak self] _, error in
                self?.recordEvent(
                    category: "performAction-wake",
                    itemID: ids,
                    detail: error.map { "Wake failed: \($0.localizedDescription)" } ?? "Wake succeeded (nonce=\(nonce))"
                )
                finish(error)
            }
        } else {
            finish(nil)
        }
        return Progress()
    }
}
