import { describe, expect, it, vi } from 'vitest';
import {
  createUnloadGuardRegistry,
  type BeforeUnloadEventLike,
  type PageShowEventLike,
  type UnloadGuardTarget,
} from './unload-guard';

function createFakeWindow() {
  const beforeUnloadListeners = new Set<(event: BeforeUnloadEventLike) => void>();
  const pageShowListeners = new Set<(event: PageShowEventLike) => void>();
  let beforeUnloadAttachCount = 0;
  let beforeUnloadDetachCount = 0;

  const target: UnloadGuardTarget = {
    addEventListener(type: 'beforeunload' | 'pageshow', listener: unknown) {
      if (type === 'beforeunload') {
        beforeUnloadAttachCount++;
        beforeUnloadListeners.add(listener as (event: BeforeUnloadEventLike) => void);
      } else {
        pageShowListeners.add(listener as (event: PageShowEventLike) => void);
      }
    },
    removeEventListener(type: 'beforeunload' | 'pageshow', listener: unknown) {
      if (type === 'beforeunload') {
        beforeUnloadDetachCount++;
        beforeUnloadListeners.delete(listener as (event: BeforeUnloadEventLike) => void);
      } else {
        pageShowListeners.delete(listener as (event: PageShowEventLike) => void);
      }
    },
  };

  function dispatchBeforeUnload() {
    const preventDefault = vi.fn();
    const event: BeforeUnloadEventLike = { preventDefault, returnValue: undefined };
    for (const listener of [...beforeUnloadListeners]) {
      listener(event);
    }
    return { event, preventDefault };
  }

  function dispatchPageShow(persisted: boolean) {
    for (const listener of [...pageShowListeners]) {
      listener({ persisted });
    }
  }

  return {
    target,
    beforeUnloadListeners,
    pageShowListeners,
    get beforeUnloadAttachCount() {
      return beforeUnloadAttachCount;
    },
    get beforeUnloadDetachCount() {
      return beforeUnloadDetachCount;
    },
    dispatchBeforeUnload,
    dispatchPageShow,
  };
}

describe('UnloadGuardRegistry', () => {
  it('owns a single beforeunload listener across multiple blockers and detaches when empty', () => {
    const win = createFakeWindow();
    const registry = createUnloadGuardRegistry(win.target);

    expect(win.beforeUnloadListeners.size).toBe(0);

    const unregDrafts = registry.register(() => false);
    const unregUploads = registry.register(() => false);
    const unregNotes = registry.register(() => false);

    expect(win.beforeUnloadListeners.size).toBe(1);
    expect(win.beforeUnloadAttachCount).toBe(1);

    // Unregistering one blocker keeps the single listener attached.
    unregDrafts();
    // Unregistering twice is a safe no-op.
    unregDrafts();
    expect(win.beforeUnloadListeners.size).toBe(1);
    expect(win.beforeUnloadDetachCount).toBe(0);

    unregUploads();
    expect(win.beforeUnloadListeners.size).toBe(1);

    unregNotes();
    expect(win.beforeUnloadListeners.size).toBe(0);
    expect(win.beforeUnloadDetachCount).toBe(1);

    // Registering again reattaches cleanly.
    const unregAgain = registry.register(() => true);
    expect(win.beforeUnloadListeners.size).toBe(1);
    expect(win.beforeUnloadAttachCount).toBe(2);
    unregAgain();
    expect(win.beforeUnloadListeners.size).toBe(0);
  });

  it('blocks unload when any blocker (draft, Drive upload, or dirty Note) is active and evaluates predicates live', () => {
    const win = createFakeWindow();
    const registry = createUnloadGuardRegistry(win.target);

    let hasDraft = false;
    let hasUpload = false;
    let noteDirty = false;

    registry.register(() => hasDraft);
    registry.register(() => hasUpload);
    registry.register(() => noteDirty);

    let result = win.dispatchBeforeUnload();
    expect(result.preventDefault).not.toHaveBeenCalled();
    expect(result.event.returnValue).toBeUndefined();
    expect(registry.shouldBlock()).toBe(false);

    // Active Drive upload blocks unload.
    hasUpload = true;
    result = win.dispatchBeforeUnload();
    expect(result.preventDefault).toHaveBeenCalledTimes(1);
    expect(result.event.returnValue).toBe('');
    expect(registry.shouldBlock()).toBe(true);

    // Clearing upload unblocks; dirty Note blocks.
    hasUpload = false;
    noteDirty = true;
    result = win.dispatchBeforeUnload();
    expect(result.preventDefault).toHaveBeenCalledTimes(1);
    expect(result.event.returnValue).toBe('');

    // Clearing Note and setting Pillar draft blocks.
    noteDirty = false;
    hasDraft = true;
    result = win.dispatchBeforeUnload();
    expect(result.preventDefault).toHaveBeenCalledTimes(1);

    // Clearing all unblocks.
    hasDraft = false;
    result = win.dispatchBeforeUnload();
    expect(result.preventDefault).not.toHaveBeenCalled();
    expect(registry.shouldBlock()).toBe(false);

    registry.dispose();
  });

  it('honors OIDC logout suppression across drafts, Drive uploads, and dirty Notes', () => {
    const win = createFakeWindow();
    const registry = createUnloadGuardRegistry(win.target);

    registry.register(() => true); // Pillar draft
    registry.register(() => true); // Active Drive upload
    registry.register(() => true); // Dirty Note

    expect(registry.shouldBlock()).toBe(true);
    expect(registry.isSuppressed()).toBe(false);

    registry.setSuppressed(true);
    expect(registry.isSuppressed()).toBe(true);
    expect(registry.shouldBlock()).toBe(false);

    const suppressedResult = win.dispatchBeforeUnload();
    expect(suppressedResult.preventDefault).not.toHaveBeenCalled();
    expect(suppressedResult.event.returnValue).toBeUndefined();

    // Non-persisted pageshow keeps suppression intact.
    win.dispatchPageShow(false);
    expect(registry.isSuppressed()).toBe(true);

    // Restoring from bfcache clears suppression so the guard protects the restored page again.
    win.dispatchPageShow(true);
    expect(registry.isSuppressed()).toBe(false);
    expect(registry.shouldBlock()).toBe(true);

    const restoredResult = win.dispatchBeforeUnload();
    expect(restoredResult.preventDefault).toHaveBeenCalledTimes(1);
    expect(restoredResult.event.returnValue).toBe('');

    // Explicit unsuppress also re-enables blocking.
    registry.setSuppressed(true);
    registry.setSuppressed(false);
    expect(registry.shouldBlock()).toBe(true);

    registry.dispose();
    expect(win.beforeUnloadListeners.size).toBe(0);
    expect(win.pageShowListeners.size).toBe(0);
  });
});
