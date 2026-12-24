import Darwin
import Foundation

public struct FileInspectionSnapshot: Sendable, Codable, Equatable {
    public let path: String
    public let logicalSize: Int64
    public let allocatedBytes: Int64
    public let flagsRaw: UInt32
    public let isDataless: Bool
    public let isCompressed: Bool
    public let extendedAttributes: [String: String]
}

public enum ExtendedAttributeProbe {
    // SF_DATALESS is 0x40000000 on Darwin (sys/stat.h)
    private static let darwinDatalessFlag: UInt32 = 0x40000000

    public static func inspect(url: URL) throws -> FileInspectionSnapshot {
        var st = stat()
        guard lstat(url.path, &st) == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }

        let flags = st.st_flags
        let isDataless = (flags & darwinDatalessFlag) != 0
        let isCompressed = (flags & UInt32(UF_COMPRESSED)) != 0
        let allocatedBytes = Int64(st.st_blocks) * 512

        let attrs = readExtendedAttributes(path: url.path)
        return FileInspectionSnapshot(
            path: url.path,
            logicalSize: st.st_size,
            allocatedBytes: allocatedBytes,
            flagsRaw: flags,
            isDataless: isDataless,
            isCompressed: isCompressed,
            extendedAttributes: attrs
        )
    }

    private static func readExtendedAttributes(path: String) -> [String: String] {
        let listLength = listxattr(path, nil, 0, XATTR_NOFOLLOW)
        guard listLength > 0 else { return [:] }

        var nameBuffer = [CChar](repeating: 0, count: listLength)
        let readLength = listxattr(path, &nameBuffer, listLength, XATTR_NOFOLLOW)
        guard readLength > 0 else { return [:] }

        var names: [String] = []
        var offset = 0
        while offset < readLength {
            let start = offset
            while offset < readLength && nameBuffer[offset] != 0 {
                offset += 1
            }
            if offset > start {
                let slice = nameBuffer[start..<offset].map { UInt8(bitPattern: $0) }
                if let name = String(bytes: slice, encoding: .utf8) {
                    names.append(name)
                }
            }
            offset += 1
        }

        var result: [String: String] = [:]
        for name in names {
            let valLen = getxattr(path, name, nil, 0, 0, XATTR_NOFOLLOW)
            if valLen <= 0 {
                result[name] = ""
                continue
            }
            var valBuf = [UInt8](repeating: 0, count: valLen)
            let actual = getxattr(path, name, &valBuf, valLen, 0, XATTR_NOFOLLOW)
            guard actual >= 0 else { continue }
            let data = Data(valBuf.prefix(actual))
            if let text = String(data: data, encoding: .utf8),
               text.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0.isPunctuation || $0.isSymbol || $0 == " ") }) {
                result[name] = text
            } else {
                result[name] = "base64:\(data.base64EncodedString())"
            }
        }
        return result
    }
}
