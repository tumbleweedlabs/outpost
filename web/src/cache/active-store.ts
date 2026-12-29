import type { QueryClient } from '@tanstack/react-query';
import type { UserCacheStore } from './types';

export const AUTH_BROADCAST_CHANNEL = 'outpost:auth';
export const syncBroadcastChannelName = (userID: string) => `outpost:sync:${userID}`;
export const syncLeaderLockName = (userID: string) => `outpost:sync-leader:${userID}`;

export interface BroadcastChannelLike {
  readonly name?: string;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

export type BroadcastChannelFactory = (name: string) => BroadcastChannelLike | null;

export function defaultCreateBroadcastChannel(name: string): BroadcastChannelLike | null {
  try {
    return typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(name) : null;
  } catch {
    return null;
  }
}

export function createTabID(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback below.
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

let localTabID = createTabID();

export function getLocalTabID(): string {
  return localTabID;
}

export function setLocalTabID(next: string): void {
  if (next) localTabID = next;
}

let serverClockOffsetMs = 0;

export function observeServerDateHeader(
  rawDate: string | null | undefined,
  nowMs = Date.now(),
): void {
  if (!rawDate) return;
  const parsed = Date.parse(rawDate);
  if (Number.isFinite(parsed)) {
    serverClockOffsetMs = parsed - nowMs;
  }
}

export function getServerClockOffsetMs(): number {
  return serverClockOffsetMs;
}

let activeStore: UserCacheStore | null = null;
const suppressedDepth = new WeakMap<QueryClient, number>();
const storeListeners = new Set<(store: UserCacheStore | null) => void>();
const syncRoleByUser = new Map<string, 'leader' | 'follower' | 'suspended'>();
const sessionWipeTriggers = new Map<string, (reason: string) => Promise<void>>();
const externalHandleClosers = new Set<() => void>();
const preOpenMinSeqByUser = new Map<string, bigint>();
const browserCacheAllowedByUser = new Map<string, boolean>();
let activeCachePolicyUserID: string | null = null;
const localStorageClearHooks = new Set<(userID: string) => void>();
const memoryDraftClearHooks = new Set<(userID: string) => void>();

export function setBrowserCachePolicy(userID: string, allowed: boolean): void {
  activeCachePolicyUserID = userID;
  browserCacheAllowedByUser.set(userID, allowed);
}

export function clearBrowserCachePolicy(userID?: string): void {
  if (userID === undefined) {
    browserCacheAllowedByUser.clear();
    activeCachePolicyUserID = null;
  } else {
    browserCacheAllowedByUser.delete(userID);
    if (activeCachePolicyUserID === userID) activeCachePolicyUserID = null;
  }
}

/**
 * Reports whether persistent browser storage (IndexedDB, on-disk note recovery
 * drafts, and localStorage hints) is allowed for `userID` (or the active User
 * when omitted). Returns false whenever disabled by Admin, User preference, or
 * an active Shared Device Session.
 */
export function isPersistentBrowserStorageAllowed(userID?: string): boolean {
  if (userID !== undefined && userID !== '') {
    const explicit = browserCacheAllowedByUser.get(userID);
    if (explicit !== undefined) return explicit;
    if (activeStore?.userID === userID && activeStore.isDisabled()) return false;
    return true;
  }
  if (activeCachePolicyUserID !== null) {
    const explicit = browserCacheAllowedByUser.get(activeCachePolicyUserID);
    if (explicit !== undefined) return explicit;
  }
  if (activeStore?.isDisabled()) return false;
  return true;
}

export function registerLocalStorageClearHook(hook: (userID: string) => void): () => void {
  localStorageClearHooks.add(hook);
  return () => {
    localStorageClearHooks.delete(hook);
  };
}

export function registerMemoryDraftClearHook(hook: (userID: string) => void): () => void {
  memoryDraftClearHooks.add(hook);
  return () => {
    memoryDraftClearHooks.delete(hook);
  };
}

const SHARED_KEYS = new Set([
  'outpost.emoji.recents.v1',
  'outpost.emoji.skinTone.v1',
  'outpost.notes.split',
  'outpost.contacts.split',
  'outpost.shell',
]);

export function isUserIdentifyingStorageKey(
  key: string,
  userID: string,
  includeSharedKeys = true,
): boolean {
  if (
    Boolean(userID) &&
    (key.endsWith(`.${userID}`) || key.endsWith(`:${userID}`)) &&
    (key.startsWith('outpost.') || key.startsWith('outpost:'))
  ) {
    return true;
  }
  if (!includeSharedKeys) return false;
  return SHARED_KEYS.has(key) || key.startsWith('outpost.mail.split.');
}

export interface ClearUserLocalStorageOptions {
  /** Also remove shared browser-wide layout/emoji keys (default true). Set false on personal-device sign-out. */
  readonly includeSharedKeys?: boolean;
  /** Also clear in-memory note recovery drafts (default false; true on sign-out and manual cache clear). */
  readonly clearMemoryDrafts?: boolean;
}

/** Removes user-identifying `localStorage` keys for `userID` and notifies in-memory mirrors. */
export function clearUserLocalStorage(
  userID: string,
  options?: ClearUserLocalStorageOptions,
): void {
  const includeSharedKeys = options?.includeSharedKeys ?? true;
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const k = localStorage.key(i);
        if (k !== null && isUserIdentifyingStorageKey(k, userID, includeSharedKeys))
          localStorage.removeItem(k);
      }
    }
  } catch {
    /* ignore */
  }
  for (const hook of [...localStorageClearHooks]) {
    if (localStorageClearHooks.has(hook)) {
      try {
        hook(userID);
      } catch {
        /* ignore */
      }
    }
  }
  if (options?.clearMemoryDrafts) {
    for (const hook of [...memoryDraftClearHooks]) {
      if (memoryDraftClearHooks.has(hook)) {
        try {
          hook(userID);
        } catch {
          /* ignore */
        }
      }
    }
  }
}

export function observePreOpenApiSeq(userID: string, seq: bigint): void {
  const prev = preOpenMinSeqByUser.get(userID);
  if (prev === undefined || seq < prev) preOpenMinSeqByUser.set(userID, seq);
}

export function consumePreOpenApiSeq(userID: string): bigint | undefined {
  const seq = preOpenMinSeqByUser.get(userID);
  preOpenMinSeqByUser.delete(userID);
  return seq;
}

export function registerExternalHandleCloser(closer: () => void): () => void {
  externalHandleClosers.add(closer);
  return () => {
    externalHandleClosers.delete(closer);
  };
}

export function closeExternalHandles(): void {
  for (const close of [...externalHandleClosers]) {
    try {
      close();
    } catch {
      /* ignore */
    }
  }
}

export function getActiveUserCacheStore(): UserCacheStore | null {
  return activeStore;
}

export function bindActiveUserCacheStore(store: UserCacheStore | null): void {
  if (activeStore === store) return;
  activeStore = store;
  for (const listener of [...storeListeners]) {
    if (storeListeners.has(listener)) listener(store);
  }
}

export function clearActiveUserCacheStore(userID?: string): void {
  if (userID !== undefined && activeStore?.userID !== userID) return;
  bindActiveUserCacheStore(null);
}

export function subscribeActiveUserCacheStore(
  listener: (store: UserCacheStore | null) => void,
): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export function setSyncLeaderRole(
  userID: string,
  role: 'leader' | 'follower' | 'suspended' | null,
): void {
  if (role === null) syncRoleByUser.delete(userID);
  else syncRoleByUser.set(userID, role);
}

/**
 * Returns true when this tab is the active sync leader for `userID`, or when
 * no multi-tab sync coordinator is registered for `userID` (e.g. standalone unit tests).
 */
export function isSyncLeaderForUser(userID: string): boolean {
  const role = syncRoleByUser.get(userID);
  return role === undefined || role === 'leader';
}

export function registerSessionWipeTrigger(
  userID: string,
  trigger: (reason: string) => Promise<void>,
): () => void {
  sessionWipeTriggers.set(userID, trigger);
  return () => {
    if (sessionWipeTriggers.get(userID) === trigger) {
      sessionWipeTriggers.delete(userID);
    }
  };
}

export async function triggerRegisteredSessionWipe(
  userID: string,
  reason: string,
): Promise<boolean> {
  const trigger = sessionWipeTriggers.get(userID);
  if (!trigger) return false;
  await trigger(reason);
  return true;
}

export function isQueryPersistenceSuppressed(queryClient: QueryClient): boolean {
  return (suppressedDepth.get(queryClient) ?? 0) > 0;
}

export function withoutQueryPersistence<T>(queryClient: QueryClient, fn: () => T): T {
  const prev = suppressedDepth.get(queryClient) ?? 0;
  suppressedDepth.set(queryClient, prev + 1);
  try {
    return fn();
  } finally {
    if (prev === 0) suppressedDepth.delete(queryClient);
    else suppressedDepth.set(queryClient, prev);
  }
}
