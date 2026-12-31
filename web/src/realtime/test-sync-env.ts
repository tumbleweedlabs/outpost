import type { EventSourceMessage } from 'eventsource-parser/stream';
import type { BroadcastChannelFactory, BroadcastChannelLike } from '../lib/broadcast-channel';
import type { EventStreamConnect, EventStreamConnection, EventStreamOpenInfo } from './events';
import type {
  LockLike,
  LockManagerLike,
  PageLifecycleDocumentTarget,
  PageLifecycleWindowTarget,
  PageTransitionEventLike,
} from './sync-leader';

export function createFakeLockManager() {
  interface QueuedRequest {
    name: string;
    mode: LockMode;
    signal?: AbortSignal;
    aborted: boolean;
    callback: (lock: LockLike | null) => Promise<unknown> | unknown;
    resolveOuter: (value: unknown) => void;
    rejectOuter: (reason?: unknown) => void;
    onAbort?: () => void;
  }

  const held = new Map<string, QueuedRequest>();
  const queues = new Map<string, QueuedRequest[]>();

  function pump(name: string) {
    if (held.has(name)) return;
    const queue = queues.get(name);
    if (!queue || queue.length === 0) return;
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (next.aborted) continue;
      if (next.onAbort && next.signal) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      held.set(name, next);
      Promise.resolve()
        .then(() => next.callback({ name, mode: next.mode }))
        .then(
          (val) => {
            if (held.get(name) === next) held.delete(name);
            next.resolveOuter(val);
            pump(name);
          },
          (err) => {
            if (held.get(name) === next) held.delete(name);
            next.rejectOuter(err);
            pump(name);
          },
        );
      return;
    }
  }

  const manager: LockManagerLike = {
    request<T = unknown>(
      name: string,
      options: LockOptions,
      callback: (lock: LockLike | null) => Promise<T> | T,
    ): Promise<T> {
      const mode = options.mode ?? 'exclusive';
      if (options.signal?.aborted) {
        return Promise.reject(new DOMException('The lock request was aborted.', 'AbortError'));
      }
      if (options.ifAvailable && held.has(name)) {
        return Promise.resolve(callback(null));
      }
      return new Promise<T>((resolveOuter, rejectOuter) => {
        const entry: QueuedRequest = {
          name,
          mode,
          signal: options.signal,
          aborted: false,
          callback,
          resolveOuter: resolveOuter as (v: unknown) => void,
          rejectOuter,
        };
        if (options.signal) {
          entry.onAbort = () => {
            entry.aborted = true;
            const q = queues.get(name);
            if (q) {
              const idx = q.indexOf(entry);
              if (idx >= 0) q.splice(idx, 1);
            }
            rejectOuter(new DOMException('The lock request was aborted.', 'AbortError'));
          };
          options.signal.addEventListener('abort', entry.onAbort, { once: true });
        }
        let q = queues.get(name);
        if (!q) {
          q = [];
          queues.set(name, q);
        }
        q.push(entry);
        pump(name);
      });
    },
  };

  return {
    manager,
    isHeld: (name: string) => held.has(name),
    queuedCount: (name: string) => (queues.get(name) ?? []).filter((e) => !e.aborted).length,
    totalHeldCount: () => held.size,
  };
}

export function createFakeBroadcastHub(options?: { readonly async?: boolean }) {
  interface ChannelEntry extends BroadcastChannelLike {
    readonly name: string;
    closed: boolean;
  }

  const channels = new Set<ChannelEntry>();
  const deliverAsync = options?.async ?? false;

  const createChannel: BroadcastChannelFactory = (name: string) => {
    const entry: ChannelEntry = {
      name,
      closed: false,
      onmessage: null,
      postMessage(message: unknown) {
        if (entry.closed) return;
        const cloned = structuredClone(message);
        const deliver = () => {
          for (const peer of [...channels]) {
            if (peer === entry || peer.closed || peer.name !== name) continue;
            peer.onmessage?.({ data: structuredClone(cloned) } as MessageEvent<unknown>);
          }
        };
        if (deliverAsync) queueMicrotask(deliver);
        else deliver();
      },
      close() {
        entry.closed = true;
        entry.onmessage = null;
        channels.delete(entry);
      },
    };
    channels.add(entry);
    return entry;
  };

  return {
    createChannel,
    openCount: (name?: string) =>
      [...channels].filter((c) => !c.closed && (name === undefined || c.name === name)).length,
  };
}

export function createFakeLifecycleTargets() {
  const windowListeners = new Map<string, Set<(ev: PageTransitionEventLike) => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const registeredWindowTypes: string[] = [];
  const registeredDocTypes: string[] = [];

  const windowTarget: PageLifecycleWindowTarget = {
    addEventListener(type, listener) {
      registeredWindowTypes.push(type);
      let set = windowListeners.get(type);
      if (!set) windowListeners.set(type, (set = new Set()));
      set.add(listener);
    },
    removeEventListener(type, listener) {
      windowListeners.get(type)?.delete(listener);
    },
  };

  const documentTarget: PageLifecycleDocumentTarget = {
    addEventListener(type, listener) {
      registeredDocTypes.push(type);
      let set = docListeners.get(type);
      if (!set) docListeners.set(type, (set = new Set()));
      set.add(listener);
    },
    removeEventListener(type, listener) {
      docListeners.get(type)?.delete(listener);
    },
  };

  return {
    windowTarget,
    documentTarget,
    registeredWindowTypes,
    registeredDocTypes,
    fireFreeze: () => {
      for (const fn of [...(docListeners.get('freeze') ?? [])]) fn();
    },
    fireResume: () => {
      for (const fn of [...(docListeners.get('resume') ?? [])]) fn();
    },
    firePageHide: (persisted = true) => {
      for (const fn of [...(windowListeners.get('pagehide') ?? [])]) fn({ persisted });
    },
    firePageShow: (persisted = true) => {
      for (const fn of [...(windowListeners.get('pageshow') ?? [])]) fn({ persisted });
    },
    activeListenerCount: () =>
      [...windowListeners.values()].reduce((s, set) => s + set.size, 0) +
      [...docListeners.values()].reduce((s, set) => s + set.size, 0),
  };
}

export interface FakeStreamHandle {
  connection: EventStreamConnection;
  open: (info?: EventStreamOpenInfo) => void;
  emit: (event: string, data?: unknown, id?: string) => void;
  close: () => void;
}

export function createFakeStreamTransport() {
  const handles: FakeStreamHandle[] = [];
  const connect: EventStreamConnect = (connection) =>
    new Promise<void>((resolve) => {
      const handle: FakeStreamHandle = {
        connection,
        open: (info) => (info !== undefined ? connection.onOpen(info) : connection.onOpen()),
        emit: (event, data = {}, id) => {
          const msg: EventSourceMessage = {
            event,
            data: typeof data === 'string' ? data : JSON.stringify(data),
            ...(id !== undefined ? { id } : {}),
          };
          connection.onEvent(msg);
        },
        close: () => resolve(),
      };
      connection.signal.addEventListener('abort', () => resolve(), { once: true });
      handles.push(handle);
    });
  return { connect, handles };
}
