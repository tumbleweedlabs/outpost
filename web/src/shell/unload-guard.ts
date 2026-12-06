/*
 * Shell-owned browser `beforeunload` guard registry.
 *
 * Owns the sole `window` `beforeunload` listener for the Workspace so every
 * Pillar blocker (unsaved drafts, active Drive uploads, dirty/pending Notes)
 * goes through one registry and honors OIDC logout suppression consistently.
 */
import { useEffect, useRef } from 'react';

export interface BeforeUnloadEventLike {
  preventDefault(): void;
  returnValue: unknown;
}

export interface PageShowEventLike {
  persisted: boolean;
}

export interface UnloadGuardTarget {
  addEventListener(type: 'beforeunload', listener: (event: BeforeUnloadEventLike) => void): void;
  addEventListener(type: 'pageshow', listener: (event: PageShowEventLike) => void): void;
  removeEventListener(type: 'beforeunload', listener: (event: BeforeUnloadEventLike) => void): void;
  removeEventListener(type: 'pageshow', listener: (event: PageShowEventLike) => void): void;
}

export type UnloadBlocker = () => boolean;

export interface UnloadGuardRegistry {
  /** Registers a blocker predicate; returns an idempotent unregister callback. */
  register: (shouldBlock: UnloadBlocker) => () => void;
  /** Suppresses or re-enables all browser unload prompts (e.g. during OIDC logout navigation). */
  setSuppressed: (suppressed: boolean) => void;
  /** Whether unload prompts are currently suppressed. */
  isSuppressed: () => boolean;
  /** Whether any registered blocker would currently block unload (false while suppressed). */
  shouldBlock: () => boolean;
  /** Removes the window listeners and clears all registered blockers. */
  dispose: () => void;
}

export function createUnloadGuardRegistry(
  target: UnloadGuardTarget | undefined = typeof window !== 'undefined' ? window : undefined,
): UnloadGuardRegistry {
  const blockers = new Set<UnloadBlocker>();
  let suppressed = false;
  let attached = false;

  const shouldBlock = (): boolean => {
    if (suppressed) return false;
    for (const blocker of blockers) {
      if (blocker()) return true;
    }
    return false;
  };

  const onBeforeUnload = (event: BeforeUnloadEventLike) => {
    if (!shouldBlock()) return;
    event.preventDefault();
    event.returnValue = '';
  };

  const onPageShow = (event: PageShowEventLike) => {
    if (event.persisted) {
      suppressed = false;
    }
  };

  const attach = () => {
    if (attached || !target) return;
    target.addEventListener('beforeunload', onBeforeUnload);
    target.addEventListener('pageshow', onPageShow);
    attached = true;
  };

  const detach = () => {
    if (!attached || !target) return;
    target.removeEventListener('beforeunload', onBeforeUnload);
    target.removeEventListener('pageshow', onPageShow);
    attached = false;
  };

  return {
    register(blocker) {
      blockers.add(blocker);
      if (blockers.size === 1) attach();
      return () => {
        if (!blockers.delete(blocker)) return;
        if (blockers.size === 0) detach();
      };
    },
    setSuppressed(next) {
      suppressed = next;
    },
    isSuppressed() {
      return suppressed;
    },
    shouldBlock,
    dispose() {
      blockers.clear();
      suppressed = false;
      detach();
    },
  };
}

export const unloadGuardRegistry = createUnloadGuardRegistry();

export function registerUnloadBlocker(shouldBlock: UnloadBlocker): () => void {
  return unloadGuardRegistry.register(shouldBlock);
}

export function setUnloadGuardSuppressed(suppressed: boolean): void {
  unloadGuardRegistry.setSuppressed(suppressed);
}

export function isUnloadGuardSuppressed(): boolean {
  return unloadGuardRegistry.isSuppressed();
}

/**
 * Registers a live browser unload blocker predicate with the Shell registry
 * while the calling component is mounted.
 */
export function useUnloadBlocker(shouldBlock: UnloadBlocker): void {
  const latest = useRef(shouldBlock);
  latest.current = shouldBlock;
  useEffect(() => registerUnloadBlocker(() => latest.current()), []);
}
