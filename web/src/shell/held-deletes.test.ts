import { describe, expect, it, vi } from 'vitest';
import type { ToastOptions } from '../components/ui/toast';
import {
  createHeldDeleteCoordinator,
  type HeldDeleteToastHost,
  type HeldDeleteWindowTarget,
} from './held-deletes';

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness() {
  let nextID = 0;
  const openToasts = new Map<string, ToastOptions>();
  const closedIDs: string[] = [];

  const toasts: HeldDeleteToastHost = {
    show(options) {
      const id = options.id ?? `toast-${++nextID}`;
      openToasts.set(id, options);
      return id;
    },
    close(id) {
      closedIDs.push(id);
      const toast = openToasts.get(id);
      if (!toast) return;
      openToasts.delete(id);
      toast.onClose?.({ acted: false });
    },
  };

  const pageHideListeners = new Set<() => void>();
  const pageShowListeners = new Set<(event: { persisted: boolean }) => void>();

  const target: HeldDeleteWindowTarget = {
    addEventListener(type: 'pagehide' | 'pageshow', listener: unknown) {
      if (type === 'pagehide') pageHideListeners.add(listener as () => void);
      else pageShowListeners.add(listener as (event: { persisted: boolean }) => void);
    },
    removeEventListener(type: 'pagehide' | 'pageshow', listener: unknown) {
      if (type === 'pagehide') pageHideListeners.delete(listener as () => void);
      else pageShowListeners.delete(listener as (event: { persisted: boolean }) => void);
    },
  };

  const coordinator = createHeldDeleteCoordinator({ toasts, target });

  function clickUndo(id: string) {
    const toast = openToasts.get(id);
    if (!toast) throw new Error(`Toast ${id} is not open`);
    // Mirrors ToastHost in components/ui/toast.tsx: closes toast with acted=true and runs action.
    openToasts.delete(id);
    toast.action?.run();
    toast.onClose?.({ acted: true });
  }

  function expireToast(id: string) {
    const toast = openToasts.get(id);
    if (!toast) throw new Error(`Toast ${id} is not open`);
    openToasts.delete(id);
    toast.onClose?.({ acted: false });
  }

  function firePageHide() {
    for (const listener of [...pageHideListeners]) listener();
  }

  function firePageShow(persisted: boolean) {
    for (const listener of [...pageShowListeners]) listener({ persisted });
  }

  return {
    coordinator,
    openToasts,
    closedIDs,
    pageHideListeners,
    pageShowListeners,
    clickUndo,
    expireToast,
    firePageHide,
    firePageShow,
  };
}

describe('HeldDeleteCoordinator', () => {
  it('undoes a held delete without sending commit or commitSync', async () => {
    const h = createHarness();
    const commit = vi.fn(async () => undefined);
    const commitSync = vi.fn();
    const onUndo = vi.fn();
    const onCommitted = vi.fn();
    const onError = vi.fn();

    const toastID = h.coordinator.hold({
      message: 'Deleted Ada Lovelace',
      commit,
      commitSync,
      onUndo,
      onCommitted,
      onError,
    });

    expect(h.openToasts.has(toastID)).toBe(true);
    h.clickUndo(toastID);

    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    expect(commitSync).not.toHaveBeenCalled();
    expect(onCommitted).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // Subsequent sign-out flush or pagehide must not send an undone delete.
    await h.coordinator.flush();
    h.firePageHide();
    expect(commit).not.toHaveBeenCalled();
    expect(commitSync).not.toHaveBeenCalled();

    h.coordinator.dispose();
  });

  it('commits asynchronously when toast closes without Undo and routes errors to onError', async () => {
    const h = createHarness();
    const commitOk = vi.fn(async () => undefined);
    const onCommittedOk = vi.fn();
    const onErrorOk = vi.fn();

    const okID = h.coordinator.hold({
      message: 'Event deleted',
      commit: commitOk,
      commitSync: vi.fn(),
      onCommitted: onCommittedOk,
      onError: onErrorOk,
    });

    h.expireToast(okID);
    await h.coordinator.flush();
    expect(commitOk).toHaveBeenCalledTimes(1);
    expect(onCommittedOk).toHaveBeenCalledTimes(1);
    expect(onErrorOk).not.toHaveBeenCalled();

    const boom = new Error('network down');
    const commitFail = vi.fn(async () => {
      throw boom;
    });
    const onCommittedFail = vi.fn();
    const onErrorFail = vi.fn();

    const failID = h.coordinator.hold({
      message: 'Deleted Grace Hopper',
      commit: commitFail,
      commitSync: vi.fn(),
      onCommitted: onCommittedFail,
      onError: onErrorFail,
    });

    h.expireToast(failID);
    await h.coordinator.flush();
    expect(commitFail).toHaveBeenCalledTimes(1);
    expect(onCommittedFail).not.toHaveBeenCalled();
    expect(onErrorFail).toHaveBeenCalledWith(boom);

    h.coordinator.dispose();
  });

  it('flush() on sign-out commits both Calendar and Contacts held deletes, awaits in-flight commits without blocking on UI reloads, closes toasts, and never double-sends', async () => {
    const h = createHarness();
    const order: string[] = [];
    const contactDeferred = createDeferred();
    const calendarDeferred = createDeferred();
    const inFlightDeferred = createDeferred();
    const neverResolvingReload = createDeferred();

    const contactCommit = vi.fn(() => contactDeferred.promise);
    const contactCommitted = vi.fn(() => neverResolvingReload.promise);
    const contactFlushed = vi.fn(() => {
      order.push('contact:flushed');
    });
    const calendarCommit = vi.fn(() => calendarDeferred.promise);
    const calendarCommitted = vi.fn(() => neverResolvingReload.promise);
    const calendarFlushed = vi.fn(() => {
      order.push('calendar:flushed');
    });
    const inFlightCommit = vi.fn(() => inFlightDeferred.promise);
    const inFlightCommitted = vi.fn(() => {
      order.push('inflight:committed');
      return neverResolvingReload.promise;
    });

    const inFlightToast = h.coordinator.hold({
      message: 'Already closing',
      commit: inFlightCommit,
      commitSync: vi.fn(),
      onCommitted: inFlightCommitted,
    });
    const contactToast = h.coordinator.hold({
      id: 'contact-delete-1',
      message: 'Deleted Ada Lovelace',
      commit: contactCommit,
      commitSync: vi.fn(),
      onCommitted: contactCommitted,
      onFlushed: contactFlushed,
    });
    const calendarToast = h.coordinator.hold({
      message: 'Event deleted',
      commit: calendarCommit,
      commitSync: vi.fn(),
      onCommitted: calendarCommitted,
      onFlushed: calendarFlushed,
    });

    // Toast 1 expires first so its commit is already in-flight when sign-out happens.
    h.expireToast(inFlightToast);
    expect(inFlightCommit).toHaveBeenCalledTimes(1);

    let flushResolved = false;
    const flushPromise = h.coordinator.flush().then(() => {
      flushResolved = true;
    });

    // Both remaining toasts closed and commits started synchronously; pagehide must not re-send.
    expect(h.openToasts.has(contactToast)).toBe(false);
    expect(h.openToasts.has(calendarToast)).toBe(false);
    expect(h.closedIDs).toContain(contactToast);
    expect(h.closedIDs).toContain(calendarToast);
    expect(contactCommit).toHaveBeenCalledTimes(1);
    expect(calendarCommit).toHaveBeenCalledTimes(1);

    h.firePageHide();
    expect(flushResolved).toBe(false);

    // Resolve all three commits; flush() resolves without waiting on slow UI reloads.
    inFlightDeferred.resolve();
    contactDeferred.resolve();
    await Promise.resolve();
    expect(flushResolved).toBe(false);

    calendarDeferred.resolve();
    await flushPromise;
    expect(flushResolved).toBe(true);
    expect(contactCommitted).not.toHaveBeenCalled();
    expect(calendarCommitted).not.toHaveBeenCalled();
    expect(order).toEqual(['inflight:committed', 'contact:flushed', 'calendar:flushed']);
    expect(contactCommit).toHaveBeenCalledTimes(1);
    expect(calendarCommit).toHaveBeenCalledTimes(1);
    expect(inFlightCommit).toHaveBeenCalledTimes(1);

    h.coordinator.dispose();
  });

  it('flush() resolves cleanly even when one held delete rejects', async () => {
    const h = createHarness();
    const onError = vi.fn();
    const onFlushed = vi.fn();

    h.coordinator.hold({
      message: 'Failing delete',
      commit: async () => {
        throw new Error('412 conflict');
      },
      commitSync: vi.fn(),
      onError,
    });
    h.coordinator.hold({
      message: 'Succeeding delete',
      commit: async () => undefined,
      commitSync: vi.fn(),
      onFlushed,
    });

    await expect(h.coordinator.flush()).resolves.toBeUndefined();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onFlushed).toHaveBeenCalledTimes(1);

    h.coordinator.dispose();
  });

  it('flushSync() on pagehide dispatches keepalive once with WeakSet bfcache dedupe and pageshow toast cleanup', async () => {
    const h = createHarness();
    const commitA = vi.fn(async () => undefined);
    const commitSyncA = vi.fn();
    const onUndoA = vi.fn();
    const onCommittedA = vi.fn();

    const commitB = vi.fn(async () => undefined);
    const commitSyncB = vi.fn(() => {
      throw new Error('quota exceeded');
    });
    const commitSyncC = vi.fn();
    const onCommittedC = vi.fn();

    const toastA = h.coordinator.hold({
      message: 'Deleted Ada Lovelace',
      commit: commitA,
      commitSync: commitSyncA,
      onUndo: onUndoA,
      onCommitted: onCommittedA,
    });
    const toastB = h.coordinator.hold({
      message: 'Throwing keepalive',
      commit: commitB,
      commitSync: commitSyncB,
    });
    const toastC = h.coordinator.hold({
      message: 'Event deleted',
      commit: vi.fn(async () => undefined),
      commitSync: commitSyncC,
      onCommitted: onCommittedC,
    });

    // First pagehide flushes every held delete synchronously, isolating commitSyncB's throw.
    h.firePageHide();
    expect(commitSyncA).toHaveBeenCalledTimes(1);
    expect(commitSyncB).toHaveBeenCalledTimes(1);
    expect(commitSyncC).toHaveBeenCalledTimes(1);
    expect(commitA).not.toHaveBeenCalled();

    // A second pagehide or explicit flushSync never double-sends (WeakSet dedupe).
    h.firePageHide();
    h.coordinator.flushSync();
    expect(commitSyncA).toHaveBeenCalledTimes(1);
    expect(commitSyncB).toHaveBeenCalledTimes(1);
    expect(commitSyncC).toHaveBeenCalledTimes(1);

    // Non-persisted pageshow does not close toasts.
    h.firePageShow(false);
    expect(h.openToasts.has(toastA)).toBe(true);
    expect(h.openToasts.has(toastB)).toBe(true);
    expect(h.openToasts.has(toastC)).toBe(true);

    // Persisted pageshow (bfcache restore) closes all stale Undo toasts and runs onCommitted without re-sending.
    h.firePageShow(true);
    await h.coordinator.flush();
    expect(h.openToasts.size).toBe(0);
    expect(commitA).not.toHaveBeenCalled();
    expect(onUndoA).not.toHaveBeenCalled();
    expect(onCommittedA).toHaveBeenCalledTimes(1);
    expect(onCommittedC).toHaveBeenCalledTimes(1);

    h.coordinator.dispose();
    expect(h.pageHideListeners.size).toBe(0);
    expect(h.pageShowListeners.size).toBe(0);
  });

  it('blocks late Undo click on an entry already sent via pagehide and settles instead', async () => {
    const h = createHarness();
    const commit = vi.fn(async () => undefined);
    const commitSync = vi.fn();
    const onUndo = vi.fn();
    const onCommitted = vi.fn();

    const toastID = h.coordinator.hold({
      message: 'Deleted Ada Lovelace',
      commit,
      commitSync,
      onUndo,
      onCommitted,
    });

    h.firePageHide();
    expect(commitSync).toHaveBeenCalledTimes(1);

    // User somehow clicks Undo before pageshow closes the toast.
    h.clickUndo(toastID);
    await Promise.resolve();

    expect(onUndo).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(onCommitted).toHaveBeenCalledTimes(1);

    h.coordinator.dispose();
  });

  it('routes a rejected keepalive commitSync promise to onError on bfcache pageshow restore', async () => {
    const h = createHarness();
    const keepaliveError = new Error('412 precondition failed');
    const keepaliveDeferred = createDeferred();
    const onCommitted = vi.fn();
    const onError = vi.fn();

    const toastID = h.coordinator.hold({
      message: 'Deleted Ada Lovelace',
      commit: vi.fn(async () => undefined),
      commitSync: () => keepaliveDeferred.promise,
      onCommitted,
      onError,
    });

    h.firePageHide();
    keepaliveDeferred.reject(keepaliveError);
    await Promise.resolve();

    // Returning from bfcache closes the stale toast and invokes onError so the Contact is restored.
    h.firePageShow(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(h.openToasts.has(toastID)).toBe(false);
    expect(onCommitted).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(keepaliveError);

    h.coordinator.dispose();
  });
});
