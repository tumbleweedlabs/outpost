import type { UserCacheStore } from './types';

let activeStore: UserCacheStore | null = null;

export function getActiveUserCacheStore(): UserCacheStore | null {
  return activeStore;
}

export function bindActiveUserCacheStore(store: UserCacheStore | null): void {
  activeStore = store;
}

export function clearActiveUserCacheStore(userID?: string): void {
  if (userID !== undefined && activeStore?.userID !== userID) return;
  activeStore = null;
}
