import Darwin
import Foundation

public enum SpikeStatus: String, Sendable, Codable, Equatable {
    case pass
    case fail
    case blocked
    case skipped
}

public struct SpikeProbeResult: Sendable, Codable, Equatable {
    public let probe: String
    public let actor: String
    public let status: SpikeStatus
    public let detail: String
    public let metadata: [String: String]

    public init(
        probe: String,
        actor: String,
        status: SpikeStatus,
        detail: String,
        metadata: [String: String] = [:]
    ) {
        self.probe = probe
        self.actor = actor
        self.status = status
        self.detail = detail
        self.metadata = metadata
    }
}

public struct SpikeEvent: Sendable, Codable, Equatable {
    public let timestamp: String
    public let actor: String
    public let category: String
    public let itemID: String?
    public let detail: String

    public init(
        timestamp: String = ISO8601DateFormatter().string(from: Date()),
        actor: String,
        category: String,
        itemID: String? = nil,
        detail: String
    ) {
        self.timestamp = timestamp
        self.actor = actor
        self.category = category
        self.itemID = itemID
        self.detail = detail
    }
}

/// Persists each spike event as an atomic individual JSON file under
/// `<container>/spike-state/events/`. Writing a new file per event guarantees
/// that macOS `DispatchSource.makeFileSystemObjectSource` directory watchers
/// fire immediately (unlike appending to an existing file) and prevents
/// concurrent multi-process append races.
public enum SpikeEventLog {
    public static func eventsDirectoryURL(in containerURL: URL) -> URL {
        containerURL
            .appendingPathComponent("spike-state", isDirectory: true)
            .appendingPathComponent("events", isDirectory: true)
    }

    public static func append(in containerURL: URL, event: SpikeEvent) throws {
        let dirURL = eventsDirectoryURL(in: containerURL)
        try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(event)

        let nanos = UInt64(Date().timeIntervalSince1970 * 1_000_000_000)
        let filename = String(format: "%020llu-%@.json", nanos, UUID().uuidString)
        let fileURL = dirURL.appendingPathComponent(filename, isDirectory: false)
        try data.write(to: fileURL, options: .atomic)
    }

    public static func readAll(in containerURL: URL) -> [SpikeEvent] {
        let dirURL = eventsDirectoryURL(in: containerURL)
        guard let files = try? FileManager.default.contentsOfDirectory(
            at: dirURL,
            includingPropertiesForKeys: nil
        ) else {
            return []
        }
        let decoder = JSONDecoder()
        return files
            .filter { $0.pathExtension == "json" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
            .compactMap { url in
                guard let data = try? Data(contentsOf: url) else { return nil }
                return try? decoder.decode(SpikeEvent.self, from: data)
            }
    }

    public static func read(in containerURL: URL, category: String) -> [SpikeEvent] {
        readAll(in: containerURL).filter { $0.category == category }
    }

    public static func clear(in containerURL: URL) throws {
        let dirURL = eventsDirectoryURL(in: containerURL)
        if FileManager.default.fileExists(atPath: dirURL.path) {
            try FileManager.default.removeItem(at: dirURL)
        }
        try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)
    }

    /// Event-driven watcher using a kernel vnode `DispatchSource` on the events
    /// directory (zero `sleep` / polling). Returns immediately when a matching
    /// event file is already present or as soon as a new event file is atomically
    /// placed into the directory.
    public static func waitForCategory(
        in containerURL: URL,
        category: String,
        timeoutSeconds: Double
    ) -> SpikeEvent? {
        let dirURL = eventsDirectoryURL(in: containerURL)
        try? FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)

        func latestMatch() -> SpikeEvent? {
            read(in: containerURL, category: category).last
        }

        if let existing = latestMatch() {
            return existing
        }

        let fd = open(dirURL.path, O_EVTONLY)
        guard fd >= 0 else { return nil }

        let semaphore = DispatchSemaphore(value: 0)
        let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.spike.event-watch")
        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .rename, .extend, .attrib, .link],
            queue: queue
        )

        final class State: @unchecked Sendable {
            let lock = NSLock()
            var match: SpikeEvent?
            var done = false
        }
        let state = State()

        func check() {
            guard let found = latestMatch() else { return }
            state.lock.lock()
            let shouldSignal = !state.done
            state.done = true
            state.match = found
            state.lock.unlock()
            if shouldSignal {
                source.cancel()
                semaphore.signal()
            }
        }

        source.setEventHandler { check() }
        source.setCancelHandler { close(fd) }
        source.resume()

        // Re-check after arming watcher to eliminate any race.
        check()

        _ = semaphore.wait(timeout: .now() + timeoutSeconds)
        state.lock.lock()
        let alreadyDone = state.done
        state.done = true
        let found = state.match
        state.lock.unlock()
        if !alreadyDone {
            source.cancel()
        }
        return found ?? latestMatch()
    }
}

public enum SpikeJSON {
    public static func encode<T: Encodable>(_ value: T, pretty: Bool = true) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = pretty ? [.prettyPrinted, .sortedKeys] : [.sortedKeys]
        guard let data = try? encoder.encode(value),
              let string = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return string
    }
}
