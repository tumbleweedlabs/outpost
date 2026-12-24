import Foundation
import Network
import OutpostAuthStoreCore

public enum DriveNetworkReachability: String, Codable, Equatable, Sendable {
  case unknown
  case satisfied
  case unsatisfied
}

/// Injectable seam over Apple's `NWPathMonitor` so connectivity recovery tests drive
/// deterministic offline -> online transitions with zero real network delays.
public protocol NetworkPathMonitoring: Sendable {
  var currentReachability: DriveNetworkReachability { get }
  func start(onUpdate: @escaping @Sendable (DriveNetworkReachability) -> Void)
  func stop()
}

/// Production `NWPathMonitor` adapter running on a dedicated serial dispatch queue.
public final class SystemNetworkPathMonitor: NetworkPathMonitoring, @unchecked Sendable {
  private let lock = NSLock()
  private let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.nwpath-monitor")
  private var monitor: NWPathMonitor?
  private var reachability: DriveNetworkReachability = .unknown

  public init() {}

  deinit {
    stop()
  }

  public var currentReachability: DriveNetworkReachability {
    lock.withLock { reachability }
  }

  public func start(onUpdate: @escaping @Sendable (DriveNetworkReachability) -> Void) {
    let newMonitor = NWPathMonitor()
    newMonitor.pathUpdateHandler = { [weak self] path in
      let next: DriveNetworkReachability = (path.status == .satisfied) ? .satisfied : .unsatisfied
      self?.lock.withLock {
        self?.reachability = next
      }
      onUpdate(next)
    }

    let previous = lock.withLock { () -> NWPathMonitor? in
      let old = monitor
      monitor = newMonitor
      return old
    }
    previous?.cancel()
    newMonitor.start(queue: queue)
  }

  public func stop() {
    let existing = lock.withLock { () -> NWPathMonitor? in
      let old = monitor
      monitor = nil
      return old
    }
    existing?.cancel()
  }

  /// One-shot synchronous `NWPathMonitor` reachability probe usable by short-lived CLI
  /// commands (`outpost-drive status`) when the companion menu-bar app is closed.
  public static func probeCurrentReachability(timeoutSeconds: TimeInterval = 0.5) -> DriveNetworkReachability {
    let monitor = NWPathMonitor()
    let probeQueue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.nwpath-probe")
    let semaphore = DispatchSemaphore(value: 0)
    final class Box: @unchecked Sendable {
      let lock = NSLock()
      var result: DriveNetworkReachability = .unknown
      var finished = false
    }
    let box = Box()

    monitor.pathUpdateHandler = { path in
      let next: DriveNetworkReachability = (path.status == .satisfied) ? .satisfied : .unsatisfied
      let shouldSignal = box.lock.withLock { () -> Bool in
        guard !box.finished else { return false }
        box.finished = true
        box.result = next
        return true
      }
      if shouldSignal {
        monitor.cancel()
        semaphore.signal()
      }
    }
    monitor.start(queue: probeQueue)
    _ = semaphore.wait(timeout: .now() + max(0.05, timeoutSeconds))
    monitor.cancel()
    return box.lock.withLock { box.result }
  }
}

/// Coordinates `NWPathMonitor` reachability transitions with File Provider recovery
/// (`signalErrorResolved(.serverUnreachable)` + `.workingSet` refresh) and live SSE
/// immediate reconnect wake-ups, processing rapid network transitions strictly in order.
public final class DriveConnectivityCoordinator: @unchecked Sendable {
  public let monitor: NetworkPathMonitoring
  public let authStore: OutpostAuthStoreCore
  public let controlStateStore: ControlStateStore
  public let domainController: DriveDomainLifecycleController
  private let onConnectivityRestored: (@Sendable () async -> Void)?
  private let onReachabilityChanged: (@Sendable (DriveNetworkReachability) async -> Void)?

  private let lock = NSLock()
  private var lastObserved: DriveNetworkReachability = .unknown
  private var isRunning = false
  private var transitionContinuation: AsyncStream<(DriveNetworkReachability, DriveNetworkReachability)>.Continuation?
  private var consumerTask: Task<Void, Never>?

  public init(
    monitor: NetworkPathMonitoring = SystemNetworkPathMonitor(),
    authStore: OutpostAuthStoreCore,
    controlStateStore: ControlStateStore,
    domainController: DriveDomainLifecycleController,
    onConnectivityRestored: (@Sendable () async -> Void)? = nil,
    onReachabilityChanged: (@Sendable (DriveNetworkReachability) async -> Void)? = nil
  ) {
    self.monitor = monitor
    self.authStore = authStore
    self.controlStateStore = controlStateStore
    self.domainController = domainController
    self.onConnectivityRestored = onConnectivityRestored
    self.onReachabilityChanged = onReachabilityChanged
  }

  public var reachability: DriveNetworkReachability {
    lock.withLock { lastObserved }
  }

  public func start() {
    let started: Bool = lock.withLock {
      guard !isRunning else { return false }
      isRunning = true
      return true
    }
    guard started else { return }

    let stream = AsyncStream<(DriveNetworkReachability, DriveNetworkReachability)> { continuation in
      self.lock.withLock {
        self.transitionContinuation = continuation
      }
    }

    let task = Task { [weak self] in
      for await (previous, next) in stream {
        guard let self, !Task.isCancelled else { break }
        await self.handleTransition(from: previous, to: next)
      }
    }
    lock.withLock {
      consumerTask = task
    }

    monitor.start { [weak self] next in
      guard let self else { return }
      let (previous, continuation, running) = self.lock.withLock {
        () -> (
          DriveNetworkReachability,
          AsyncStream<(DriveNetworkReachability, DriveNetworkReachability)>.Continuation?,
          Bool
        ) in
        let prev = self.lastObserved
        self.lastObserved = next
        return (prev, self.transitionContinuation, self.isRunning)
      }
      guard running else { return }
      continuation?.yield((previous, next))
    }
  }

  public func stop() {
    let (cont, task) = lock.withLock {
      () -> (
        AsyncStream<(DriveNetworkReachability, DriveNetworkReachability)>.Continuation?,
        Task<Void, Never>?
      ) in
      isRunning = false
      let c = transitionContinuation
      let t = consumerTask
      transitionContinuation = nil
      consumerTask = nil
      return (c, t)
    }
    cont?.finish()
    task?.cancel()
    monitor.stop()
  }

  /// Directly handles a reachability transition (exposed for deterministic testing).
  public func handleTransition(from previous: DriveNetworkReachability, to next: DriveNetworkReachability) async {
    await onReachabilityChanged?(next)

    guard previous == .unsatisfied && next == .satisfied else {
      return
    }
    guard !controlStateStore.isLocked() else {
      return
    }
    guard case .ok = authStore.readCredentials() else {
      return
    }

    // Wake SSE reconnect even while paused so revocation protection stays active.
    await onConnectivityRestored?()

    // Only signal File Provider sync recovery when sync is not paused.
    guard !controlStateStore.isPaused() else {
      return
    }
    try? await domainController.signalServerReachableAndRefreshWorkingSet()
  }
}
