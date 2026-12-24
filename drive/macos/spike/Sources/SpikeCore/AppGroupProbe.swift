import Foundation

public struct AppGroupWriteResult: Sendable, Codable, Equatable {
    public let status: SpikeStatus
    public let actor: String
    public let nonce: String
    public let containerPath: String
    public let excludedFromBackup: Bool
    public let detail: String
}

public struct AppGroupReadResult: Sendable, Codable, Equatable {
    public let status: SpikeStatus
    public let containerPath: String
    public let markers: [String: String]
    public let detail: String
}

public enum AppGroupProbe {
    public static func resolveContainerURL(appGroupID: String) -> URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupID)
    }

    public static func markerDirectory(in containerURL: URL) -> URL {
        containerURL.appendingPathComponent("spike-markers", isDirectory: true)
    }

    public static func writeMarker(
        in containerURL: URL,
        actor: String,
        nonce: String
    ) -> AppGroupWriteResult {
        let dir = markerDirectory(in: containerURL)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            var mutableDir = dir
            var resourceValues = URLResourceValues()
            resourceValues.isExcludedFromBackup = true
            try mutableDir.setResourceValues(resourceValues)

            let checkValues = try dir.resourceValues(forKeys: [.isExcludedFromBackupKey])
            let excluded = checkValues.isExcludedFromBackup ?? false

            let fileURL = dir.appendingPathComponent("\(actor).txt", isDirectory: false)
            try Data(nonce.utf8).write(to: fileURL, options: .atomic)
            let readBack = try String(contentsOf: fileURL, encoding: .utf8)
            guard readBack == nonce else {
                return AppGroupWriteResult(
                    status: .fail,
                    actor: actor,
                    nonce: nonce,
                    containerPath: containerURL.path,
                    excludedFromBackup: excluded,
                    detail: "Read-back mismatch: expected \(nonce), got \(readBack)"
                )
            }
            return AppGroupWriteResult(
                status: .pass,
                actor: actor,
                nonce: nonce,
                containerPath: containerURL.path,
                excludedFromBackup: excluded,
                detail: "Atomic write and read-back succeeded at \(fileURL.path)"
            )
        } catch {
            return AppGroupWriteResult(
                status: .fail,
                actor: actor,
                nonce: nonce,
                containerPath: containerURL.path,
                excludedFromBackup: false,
                detail: "App Group write failed: \(error.localizedDescription) (\(error))"
            )
        }
    }

    public static func readMarkers(in containerURL: URL) -> AppGroupReadResult {
        let dir = markerDirectory(in: containerURL)
        do {
            guard FileManager.default.fileExists(atPath: dir.path) else {
                return AppGroupReadResult(
                    status: .pass,
                    containerPath: containerURL.path,
                    markers: [:],
                    detail: "Marker directory does not exist yet at \(dir.path)"
                )
            }
            let files = try FileManager.default.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: nil
            )
            var markers: [String: String] = [:]
            for file in files where file.pathExtension == "txt" {
                let actor = file.deletingPathExtension().lastPathComponent
                let value = try String(contentsOf: file, encoding: .utf8)
                markers[actor] = value
            }
            return AppGroupReadResult(
                status: .pass,
                containerPath: containerURL.path,
                markers: markers,
                detail: "Read \(markers.count) marker(s) from \(dir.path)"
            )
        } catch {
            return AppGroupReadResult(
                status: .fail,
                containerPath: containerURL.path,
                markers: [:],
                detail: "App Group read failed: \(error.localizedDescription) (\(error))"
            )
        }
    }
}
