import Foundation

@objc public protocol SpikeControlXPCProtocol {
    func ping(reply: @escaping @Sendable (String) -> Void)
    func probeAppGroup(nonce: String, reply: @escaping @Sendable (String) -> Void)
    func probeKeychain(writeNonce: String?, reply: @escaping @Sendable (String) -> Void)
    func probeLoopbackATS(ipv4URL: String, ipv6URL: String, reply: @escaping @Sendable (String) -> Void)
    func probeWakeCompanionApp(mode: String, reply: @escaping @Sendable (String) -> Void)
    func probeSelfDisconnect(reason: String, reply: @escaping @Sendable (String) -> Void)
    func probeSelfRemove(mode: String, reply: @escaping @Sendable (String) -> Void)
    func fetchFallbackToken(reply: @escaping @Sendable (String) -> Void)
    func listRecordedEvents(reply: @escaping @Sendable (String) -> Void)
}
