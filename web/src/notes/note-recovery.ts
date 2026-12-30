import { newIdempotencyKey } from '../api/idempotency';
import { NOTE_RECOVERY_DB_NAME } from '../cache/types';
import { isPersistentBrowserStorageAllowed, workspaceSessionHost } from '../session/host';
import type { createNoteRequest, NoteDocument } from './api';

export type RecoveryAction = 'copy' | 'recreate';
export type RecoveryAttempt = {
  action: RecoveryAction;
  params: Omit<NonNullable<Parameters<typeof createNoteRequest>[0]>, 'content'>;
};

export type NoteDraft = {
  base: NoteDocument;
  content: string;
  conflicted: boolean;
  attempt?: RecoveryAttempt;
  attemptedSave?: string;
};

type StoredDraft = NoteDraft & { expiresAt: number };
type DraftAccess = {
  key: string[];
  userID: string;
  generation: number;
  itemID?: string;
  inMemory?: boolean;
};

const memoryDrafts = new Map<string, StoredDraft>();
const memoryGenerationByUser = new Map<string, number>();

function memoryDraftKey(userID: string, itemID: string): string {
  return `${userID}\0${itemID}`;
}

function clearMemoryDraftsForUser(userID: string): void {
  memoryGenerationByUser.set(userID, (memoryGenerationByUser.get(userID) ?? 0) + 1);
  const prefix = `${userID}\0`;
  for (const key of [...memoryDrafts.keys()]) {
    if (key.startsWith(prefix)) memoryDrafts.delete(key);
  }
}

const lifetime = 24 * 60 * 60 * 1000;
const storeName = 'drafts';
const sessionKey = 'outpost:note-draft-tab';
let database: Promise<IDBDatabase> | undefined;
let openDatabaseRef: IDBDatabase | null = null;
let tabID: Promise<string> | undefined;
let releaseTabLock: (() => void) | null = null;
let tabBroadcastChannel: BroadcastChannel | null = null;
let handleEpoch = 0;

function claimLock(id: string, epoch: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    void navigator.locks
      .request(sessionKey + ':' + id, { ifAvailable: true }, (lock) => {
        if (!lock || epoch !== handleEpoch) {
          resolve(false);
          return;
        }
        resolve(true);
        return new Promise<void>((release) => {
          if (epoch !== handleEpoch) {
            release();
            return;
          }
          releaseTabLock = release;
        });
      })
      .catch(reject);
  });
}

async function claimWithBroadcast(id: string, epoch: number) {
  const channel = new BroadcastChannel(sessionKey);
  if (epoch !== handleEpoch) {
    try {
      channel.close();
    } catch {
      /* ignore */
    }
    return id;
  }
  tabBroadcastChannel = channel;
  const token = newIdempotencyKey();
  let claimed = false;
  let occupied = false;
  channel.onmessage = ({ data }) => {
    if (data?.id !== id) return;
    if (
      data.type === 'claim' &&
      (claimed || (typeof data.token === 'string' && token < data.token))
    ) {
      channel.postMessage({ id, type: 'occupied', token: data.token });
    }
    if (data.type === 'occupied' && data.token === token) occupied = true;
  };
  channel.postMessage({ id, type: 'claim', token });
  await new Promise<void>((resolve) => setTimeout(resolve, 80));
  if (epoch !== handleEpoch) {
    try {
      channel.close();
    } catch {
      /* ignore */
    }
    return id;
  }
  if (occupied) id = newIdempotencyKey();
  claimed = true;
  return id;
}

async function claimTab() {
  const epoch = handleEpoch;
  // Opening or duplicating a tab can clone sessionStorage. Reserve the ID
  // before reading any draft, and mint a different ID for the second editor.
  let id = sessionStorage.getItem(sessionKey) ?? newIdempotencyKey();
  if (navigator.locks) {
    if (!(await claimLock(id, epoch))) {
      if (epoch !== handleEpoch) return id;
      id = newIdempotencyKey();
      await claimLock(id, epoch);
    }
  } else {
    // Web Locks require a secure context. Plain HTTP self-hosts still coordinate
    // active tabs on the same origin without copying any draft bytes.
    id = await claimWithBroadcast(id, epoch);
  }
  if (epoch === handleEpoch) {
    sessionStorage.setItem(sessionKey, id);
  }
  return id;
}

function ensureTabClaimed(): Promise<string> {
  tabID ??= claimTab().catch((error: unknown) => {
    tabID = undefined;
    throw error;
  });
  return tabID;
}

function openDrafts() {
  const epoch = handleEpoch;
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(NOTE_RECOVERY_DB_NAME, 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      request.result.createObjectStore(storeName).createIndex('expiresAt', 'expiresAt');
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Browser draft storage is blocked.'));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked || epoch !== handleEpoch) {
        db.close();
        if (epoch !== handleEpoch) reject(new Error('Draft storage suspended.'));
        return;
      }
      openDatabaseRef = db;
      db.onversionchange = () => {
        if (openDatabaseRef === db) openDatabaseRef = null;
        db.close();
        database = undefined;
      };
      const store = db.transaction(storeName, 'readwrite').objectStore(storeName);
      const expired = store.index('expiresAt').openCursor(IDBKeyRange.upperBound(Date.now()));
      expired.onsuccess = () => {
        const cursor = expired.result;
        if (!cursor) return;
        cursor.delete();
        cursor.continue();
      };
      resolve(db);
    };
  }).catch((error: unknown) => {
    if (epoch === handleEpoch) database = undefined;
    throw error;
  });
  return database;
}

function generationKey(userID: string) {
  return ['logout', userID];
}

export async function noteDraftAccess(userID: string, itemID: string): Promise<DraftAccess> {
  if (!isPersistentBrowserStorageAllowed(userID)) {
    return {
      key: ['draft', userID, 'memory', itemID],
      userID,
      itemID,
      generation: memoryGenerationByUser.get(userID) ?? 0,
      inMemory: true,
    };
  }
  const [tab, db] = await Promise.all([ensureTabClaimed(), openDrafts()]);
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).get(generationKey(userID));
    request.onsuccess = () => {
      resolve({
        key: ['draft', userID, tab, itemID],
        userID,
        itemID,
        generation: request.result ?? 0,
      });
    };
    request.onerror = () => reject(request.error);
  });
}

export async function readNoteDraft(access: DraftAccess): Promise<NoteDraft | undefined> {
  if (access.inMemory || !isPersistentBrowserStorageAllowed(access.userID)) {
    const itemID = access.itemID ?? access.key[3] ?? '';
    const draft = memoryDrafts.get(memoryDraftKey(access.userID, itemID));
    return draft && draft.expiresAt > Date.now() ? draft : undefined;
  }
  const db = await openDrafts();
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).get(access.key);
    request.onsuccess = () => {
      const draft = request.result as StoredDraft | undefined;
      resolve(draft && draft.expiresAt > Date.now() ? draft : undefined);
    };
    request.onerror = () => reject(request.error);
  });
}

export async function writeNoteDraft(access: DraftAccess, draft?: NoteDraft) {
  if (access.inMemory || !isPersistentBrowserStorageAllowed(access.userID)) {
    const itemID = access.itemID ?? access.key[3] ?? '';
    const memKey = memoryDraftKey(access.userID, itemID);
    if (draft) {
      memoryDrafts.set(memKey, { ...draft, expiresAt: Date.now() + lifetime });
    } else {
      memoryDrafts.delete(memKey);
    }
    return;
  }
  // Re-claim the tab lock lazily if it was released during `freeze` / `pagehide`
  // so a duplicated tab can never overwrite this editor's draft key.
  const [tab, db] = await Promise.all([ensureTabClaimed(), openDrafts()]);
  if (access.key[2] !== tab) {
    access.key[2] = tab;
  }
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    const request = store.get(generationKey(access.userID));
    request.onsuccess = () => {
      if ((request.result ?? 0) !== access.generation) {
        transaction.abort();
        return;
      }
      if (draft) {
        store.put({ ...draft, expiresAt: Date.now() + lifetime } satisfies StoredDraft, access.key);
      } else {
        store.delete(access.key);
      }
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

async function clearPersistentNoteDrafts(
  userID: string,
  options: { readonly skipIfAbsent?: boolean } = {},
): Promise<void> {
  if (typeof indexedDB === 'undefined' || !indexedDB || typeof IDBKeyRange === 'undefined') {
    return;
  }
  const skipIfAbsent = Boolean(options.skipIfAbsent);
  if (skipIfAbsent && !openDatabaseRef && !database && typeof indexedDB.databases === 'function') {
    try {
      const dbs = await indexedDB.databases();
      if (!dbs.some((entry) => entry.name === NOTE_RECOVERY_DB_NAME)) return;
    } catch {
      // Fall through when enumeration fails so existing drafts are still cleared.
    }
  }
  // Open a dedicated short-lived connection independent of `openDrafts()` and
  // `handleEpoch` so concurrent `closeNoteRecoveryHandles()` (for example,
  // hung-chunk fallback or post-timeout sign-out cleanup) cannot abort an
  // in-flight wipe before drafts are deleted and the logout generation bumps.
  return new Promise<void>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(NOTE_RECOVERY_DB_NAME, 1);
    } catch (error) {
      reject(error);
      return;
    }
    let skippedAbsent = false;
    const closeQuietly = (db: IDBDatabase | null | undefined) => {
      if (!db) return;
      try {
        db.close();
      } catch {
        /* ignore */
      }
    };
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (skipIfAbsent && (event.oldVersion === 0 || !db.objectStoreNames.contains(storeName))) {
        skippedAbsent = true;
        try {
          request.transaction?.abort();
        } catch {
          /* ignore */
        }
        return;
      }
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName).createIndex('expiresAt', 'expiresAt');
      }
    };
    request.onerror = () => {
      if (skippedAbsent) {
        resolve();
        return;
      }
      reject(request.error);
    };
    request.onblocked = () => {
      reject(new Error('Browser draft storage is blocked.'));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (skippedAbsent || !db.objectStoreNames.contains(storeName)) {
        closeQuietly(db);
        resolve();
        return;
      }
      try {
        const transaction = db.transaction(storeName, 'readwrite');
        const store = transaction.objectStore(storeName);
        // Invalidate open editors in other tabs in the same transaction that
        // removes the drafts. An old session cannot write them back afterwards.
        const getReq = store.get(generationKey(userID));
        getReq.onsuccess = () => store.put((getReq.result ?? 0) + 1, generationKey(userID));
        store.delete(IDBKeyRange.bound(['draft', userID], ['draft', userID, []]));
        transaction.oncomplete = () => {
          closeQuietly(db);
          resolve();
        };
        transaction.onabort = () => {
          closeQuietly(db);
          reject(transaction.error);
        };
        transaction.onerror = () => {
          closeQuietly(db);
          reject(transaction.error);
        };
      } catch (error) {
        closeQuietly(db);
        reject(error);
      }
    };
  });
}

export async function clearNoteDrafts(userID: string) {
  clearMemoryDraftsForUser(userID);
  await clearPersistentNoteDrafts(userID, { skipIfAbsent: false });
}

/**
 * Releases any open `outpost-note-recovery` IndexedDB connection, tab Web Lock,
 * and fallback BroadcastChannel on `freeze` / `pagehide` so the document remains
 * bfcache-eligible. Subsequent draft reads/writes re-acquire them lazily.
 */
export function closeNoteRecoveryHandles(): void {
  handleEpoch += 1;
  if (openDatabaseRef) {
    try {
      openDatabaseRef.close();
    } catch {
      /* ignore */
    }
    openDatabaseRef = null;
  }
  const pendingDb = database;
  database = undefined;
  if (pendingDb) {
    void pendingDb
      .then((db) => {
        try {
          db.close();
        } catch {
          /* ignore */
        }
      })
      .catch(() => {});
  }
  if (releaseTabLock) {
    const release = releaseTabLock;
    releaseTabLock = null;
    release();
  }
  tabID = undefined;
  if (tabBroadcastChannel) {
    try {
      tabBroadcastChannel.close();
    } catch {
      /* ignore */
    }
    tabBroadcastChannel = null;
  }
}

workspaceSessionHost.registerStorageParticipant({
  closeHandles: closeNoteRecoveryHandles,
  clearMemory(userID, options) {
    if (options.clearMemoryDrafts) {
      clearMemoryDraftsForUser(userID);
    }
  },
  clearPersistent(userID, options) {
    return clearPersistentNoteDrafts(userID, options);
  },
});

const retiredPositionsKey = (userID: string) => `outpost.notes.positions.${userID}`;

/**
 * Removes any legacy `outpost.notes.positions.<userID>` entry left in
 * `localStorage` by older builds. App switches preserve exact cursor,
 * selection, undo history, and scroll position in memory via React `<Activity>`,
 * while every fresh Note or Scratchpad open starts cleanly at the top.
 */
export function retireLegacyEditorPositions(userID: string): void {
  if (!userID) return;
  try {
    localStorage.removeItem(retiredPositionsKey(userID));
  } catch {
    // Storage can be blocked; ignore silently.
  }
}
