import Darwin
import Foundation

public enum LoopbackFamily: String, Sendable, Codable {
    case ipv4
    case ipv6
}

public struct LoopbackATSResult: Sendable, Codable, Equatable {
    public let status: SpikeStatus
    public let family: LoopbackFamily
    public let url: String
    public let httpStatus: Int?
    public let errorDomain: String?
    public let errorCode: Int?
    public let detail: String
}

/// Ephemeral single-request loopback HTTP server using synchronous POSIX bind/listen
/// so the socket is immediately accepting connections with zero sleep/polling waits.
public final class EphemeralLoopbackHTTPServer: @unchecked Sendable {
    public let family: LoopbackFamily
    public let port: UInt16
    public let url: URL

    private let listenFD: Int32
    private let acceptQueue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.spike.loopback-http")
    private let stateLock = NSLock()
    private var closed = false

    public init(family: LoopbackFamily, responseBody: String = "outpost-ats-ok") throws {
        self.family = family
        let domain: Int32 = (family == .ipv4) ? AF_INET : AF_INET6
        let fd = Darwin.socket(domain, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }

        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        let bindResult: Int32
        if family == .ipv4 {
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = 0
            addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
            bindResult = withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        } else {
            var v6only: Int32 = 1
            setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &v6only, socklen_t(MemoryLayout<Int32>.size))
            var addr = sockaddr_in6()
            addr.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
            addr.sin6_family = sa_family_t(AF_INET6)
            addr.sin6_port = 0
            addr.sin6_addr = in6addr_loopback
            bindResult = withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in6>.size))
                }
            }
        }

        guard bindResult == 0 else {
            let err = errno
            Darwin.close(fd)
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(err))
        }

        guard Darwin.listen(fd, 8) == 0 else {
            let err = errno
            Darwin.close(fd)
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(err))
        }

        let assignedPort: UInt16
        if family == .ipv4 {
            var addr = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            guard withUnsafeMutablePointer(to: &addr, {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.getsockname(fd, $0, &len)
                }
            }) == 0 else {
                let err = errno
                Darwin.close(fd)
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(err))
            }
            assignedPort = UInt16(bigEndian: addr.sin_port)
        } else {
            var addr = sockaddr_in6()
            var len = socklen_t(MemoryLayout<sockaddr_in6>.size)
            guard withUnsafeMutablePointer(to: &addr, {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.getsockname(fd, $0, &len)
                }
            }) == 0 else {
                let err = errno
                Darwin.close(fd)
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(err))
            }
            assignedPort = UInt16(bigEndian: addr.sin6_port)
        }

        self.listenFD = fd
        self.port = assignedPort
        let host = (family == .ipv4) ? "127.0.0.1" : "[::1]"
        self.url = URL(string: "http://\(host):\(assignedPort)/ats-probe")!

        acceptQueue.async { [weak self] in
            self?.acceptLoop(responseBody: responseBody)
        }
    }

    private func acceptLoop(responseBody: String) {
        let bodyBytes = Array(responseBody.utf8)
        let response = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: \(bodyBytes.count)\r\nConnection: close\r\n\r\n\(responseBody)"
        let responseBytes = Array(response.utf8)

        while true {
            let clientFD = Darwin.accept(listenFD, nil, nil)
            if clientFD < 0 {
                break
            }
            var buffer = [UInt8](repeating: 0, count: 4096)
            _ = Darwin.read(clientFD, &buffer, buffer.count)
            _ = responseBytes.withUnsafeBytes { ptr in
                Darwin.write(clientFD, ptr.baseAddress, ptr.count)
            }
            Darwin.shutdown(clientFD, SHUT_RDWR)
            Darwin.close(clientFD)
        }
    }

    public func stop() {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !closed else { return }
        closed = true
        Darwin.shutdown(listenFD, SHUT_RDWR)
        Darwin.close(listenFD)
    }

    deinit {
        stop()
    }
}

public enum LoopbackATSProbe {
    public static func probe(family: LoopbackFamily) async -> LoopbackATSResult {
        let server: EphemeralLoopbackHTTPServer
        do {
            server = try EphemeralLoopbackHTTPServer(family: family)
        } catch {
            return LoopbackATSResult(
                status: .fail,
                family: family,
                url: "",
                httpStatus: nil,
                errorDomain: (error as NSError).domain,
                errorCode: (error as NSError).code,
                detail: "Failed to bind loopback server: \(error.localizedDescription)"
            )
        }
        defer { server.stop() }
        return await probe(url: server.url, family: family)
    }

    public static func probe(url: URL, family: LoopbackFamily) async -> LoopbackATSResult {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 10
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }

        do {
            let (data, response) = try await session.data(from: url)
            let statusCode = (response as? HTTPURLResponse)?.statusCode
            let body = String(data: data, encoding: .utf8) ?? ""
            let ok = (statusCode == 200 && body == "outpost-ats-ok")
            return LoopbackATSResult(
                status: ok ? .pass : .fail,
                family: family,
                url: url.absoluteString,
                httpStatus: statusCode,
                errorDomain: nil,
                errorCode: nil,
                detail: ok ? "Default ATS allowed plaintext loopback HTTP (\(body))" : "Unexpected status=\(String(describing: statusCode)) body=\(body)"
            )
        } catch {
            let nsErr = error as NSError
            return LoopbackATSResult(
                status: .fail,
                family: family,
                url: url.absoluteString,
                httpStatus: nil,
                errorDomain: nsErr.domain,
                errorCode: nsErr.code,
                detail: "URLSession failed: \(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)"
            )
        }
    }
}
