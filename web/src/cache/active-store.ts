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

const LOCAL_TAB_ID = createTabID();

export function getLocalTabID(): string {
  return LOCAL_TAB_ID;
}

let activeStore: UserCacheStore | null = null;
const suppressedDepth = new WeakMap<QueryClient, number>();
const storeListeners = new Set<(store: UserCacheStore | null) => void>();
const syncRoleByUser = new Map<string, 'leader' | 'follower' | 'suspended'>();
const sessionWipeTriggers = new Map<string, (reason: string) => Promise<void>>();
const externalHandleClosers = new Set<() => void>();
const preOpenMinSeqByUser = new Map<string, bigint>();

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
  return () => { externalHandleClosers.delete(closer); };
}

export function closeExternalHandles(): void {
  for (const close of [...externalHandleClosers]) {
    try { close(); } catch { /* ignore */ }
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
  return () => { storeListeners.delete(listener); };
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
