import { browserPlatformAdapter } from '../session/browser-platform-adapter';
import {
  AUTH_BROADCAST_CHANNEL,
  getWorkspaceSessionHostBridge,
  isPersistentBrowserStorageAllowed,
  isUserIdentifyingStorageKey,
  syncBroadcastChannelName,
  syncLeaderLockName,
  workspaceSessionHost,
  type ClearUserLocalStorageOptions,
} from '../session/host';
import type { UserCacheStore } from './types';
import type { TerminalWipeReason } from './terminal-wipe';

export {
  createBroadcastChannel,
  defaultCreateBroadcastChannel,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
} from '../lib/broadcast-channel';
export {
  AUTH_BROADCAST_CHANNEL,
  isPersistentBrowserStorageAllowed,
  isUserIdentifyingStorageKey,
  syncBroadcastChannelName,
  syncLeaderLockName,
  type ClearUserLocalStorageOptions,
};
export {
  isQueryPersistenceSuppressed,
  withoutQueryPersistence,
} from '../session/query-persistence-suppression';

const bridge = getWorkspaceSessionHostBridge(workspaceSessionHost);

export function createTabID(): string {
  return browserPlatformAdapter.randomUUID();
}

export function getLocalTabID(): string {
  return workspaceSessionHost.getTabID();
}

export function setLocalTabID(next: string): void {
  if (next) workspaceSessionHost.rotateTabID(next);
}

export function observeServerDateHeader(rawDate: string | null | undefined, nowMs?: number): void {
  workspaceSessionHost.observeServerDate(rawDate, nowMs);
}

export function getServerClockOffsetMs(): number {
  return workspaceSessionHost.getServerClockOffsetMs();
}

export function setBrowserCachePolicy(userID: string, allowed: boolean): void {
  bridge.setBrowserCachePolicy(userID, allowed);
}

export function clearBrowserCachePolicy(userID?: string): void {
  bridge.clearBrowserCachePolicy(userID);
}

export function registerLocalStorageClearHook(hook: (userID: string) => void): () => void {
  return workspaceSessionHost.registerStorageParticipant({
    clearMemory(userID) {
      hook(userID);
    },
  });
}

export function registerMemoryDraftClearHook(hook: (userID: string) => void): () => void {
  return workspaceSessionHost.registerStorageParticipant({
    clearMemory(userID, options) {
      if (options.clearMemoryDrafts) hook(userID);
    },
  });
}

/** Removes user-identifying `localStorage` keys for `userID` and notifies in-memory mirrors. */
export function clearUserLocalStorage(
  userID: string,
  options?: ClearUserLocalStorageOptions,
): void {
  bridge.clearUserLocalStorage(userID, options);
}

export function observePreOpenApiSeq(userID: string, seq: bigint): void {
  bridge.observePreOpenApiSeq(userID, seq);
}

export function consumePreOpenApiSeq(userID: string): bigint | undefined {
  return bridge.consumePreOpenApiSeq(userID);
}

export function registerExternalHandleCloser(closer: () => void): () => void {
  return workspaceSessionHost.registerStorageParticipant({
    closeHandles: closer,
  });
}

export function closeExternalHandles(): void {
  bridge.closeExternalHandles();
}

export function getActiveUserCacheStore(): UserCacheStore | null {
  return bridge.getActiveStore();
}

export function bindActiveUserCacheStore(store: UserCacheStore | null): void {
  bridge.bindActiveStore(store);
}

export function clearActiveUserCacheStore(userID?: string): void {
  bridge.clearActiveStore(userID);
}

export function subscribeActiveUserCacheStore(
  listener: (store: UserCacheStore | null) => void,
): () => void {
  return bridge.subscribeActiveStore(listener);
}

export function setSyncLeaderRole(
  userID: string,
  role: 'leader' | 'follower' | 'suspended' | null,
): void {
  bridge.setSyncLeaderRole(userID, role);
}

/**
 * Returns true when this tab is the active sync leader for `userID`, or when
 * no multi-tab sync coordinator is registered for `userID` (e.g. standalone unit tests).
 */
export function isSyncLeaderForUser(userID: string): boolean {
  return bridge.isSyncLeaderForUser(userID);
}

export function registerSessionWipeTrigger(
  userID: string,
  trigger: (reason: string) => Promise<void>,
): () => void {
  return bridge.registerSessionWipeTrigger(userID, trigger);
}

export async function triggerRegisteredSessionWipe(
  userID: string,
  reason: string,
): Promise<boolean> {
  return workspaceSessionHost.terminateUser(userID, reason as TerminalWipeReason);
}
