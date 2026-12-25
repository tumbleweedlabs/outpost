import {
  bindActiveUserCacheStore,
  clearActiveUserCacheStore,
  getActiveUserCacheStore,
} from './active-store';
import { createUserCacheStore } from './idb-store';
import type { UserCacheStore, UserCacheStoreOptions, WipeCacheOptions } from './types';

export { clearActiveUserCacheStore, getActiveUserCacheStore };

const storesByUser = new Map<string, UserCacheStore>();

export function getOrCreateUserCacheStore(
  userID: string,
  options?: Omit<UserCacheStoreOptions, 'userID'>,
): UserCacheStore {
  let store = storesByUser.get(userID);
  if (!store) {
    store = createUserCacheStore({ ...options, userID });
    storesByUser.set(userID, store);
  }
  return store;
}

export function setActiveUserCacheStore(
  userID: string,
  options?: Omit<UserCacheStoreOptions, 'userID'>,
): UserCacheStore {
  const store = getOrCreateUserCacheStore(userID, options);
  bindActiveUserCacheStore(store);
  return store;
}

export function evictUserCacheStore(userID: string): void {
  const store = storesByUser.get(userID);
  if (store) {
    store.close();
    storesByUser.delete(userID);
  }
  clearActiveUserCacheStore(userID);
}

export async function wipeUserCacheStore(
  userID: string,
  options?: WipeCacheOptions,
): Promise<number> {
  const store = storesByUser.get(userID) ?? createUserCacheStore({ userID });
  clearActiveUserCacheStore(userID);
  const generation = await store.wipe(options);
  if (options?.deleteDatabase || options?.terminal) {
    storesByUser.delete(userID);
  }
  return generation;
}

export function resetCacheRegistryForTesting(): void {
  for (const store of storesByUser.values()) {
    store.close();
  }
  storesByUser.clear();
  bindActiveUserCacheStore(null);
}
