import { newIdempotencyKey } from '../api/idempotency';
import { registerExternalHandleCloser } from '../cache/active-store';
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
type DraftAccess = { key: string[]; userID: string; generation: number };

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
    void navigator.locks.request(sessionKey + ':' + id, { ifAvailable: true }, (lock) => {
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
    }).catch(reject);
  });
}

async function claimWithBroadcast(id: string, epoch: number) {
  const channel = new BroadcastChannel(sessionKey);
  if (epoch !== handleEpoch) {
    try { channel.close(); } catch { /* ignore */ }
    return id;
  }
  tabBroadcastChannel = channel;
  const token = newIdempotencyKey();
  let claimed = false;
  let occupied = false;
  channel.onmessage = ({ data }) => {
    if (data?.id !== id) return;
    if (data.type === 'claim' && (claimed || (typeof data.token === 'string' && token < data.token))) {
      channel.postMessage({ id, type: 'occupied', token: data.token });
    }
    if (data.type === 'occupied' && data.token === token) occupied = true;
  };
  channel.postMessage({ id, type: 'claim', token });
  await new Promise<void>((resolve) => setTimeout(resolve, 80));
  if (epoch !== handleEpoch) {
    try { channel.close(); } catch { /* ignore */ }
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
    if (!await claimLock(id, epoch)) {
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
    const request = indexedDB.open('outpost-note-recovery', 1);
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
  const [tab, db] = await Promise.all([ensureTabClaimed(), openDrafts()]);
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).get(generationKey(userID));
    request.onsuccess = () => {
      resolve({ key: ['draft', userID, tab, itemID], userID, generation: request.result ?? 0 });
    };
    request.onerror = () => reject(request.error);
  });
}

export async function readNoteDraft({ key }: DraftAccess): Promise<NoteDraft | undefined> {
  const db = await openDrafts();
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).get(key);
    request.onsuccess = () => {
      const draft = request.result as StoredDraft | undefined;
      resolve(draft && draft.expiresAt > Date.now() ? draft : undefined);
    };
    request.onerror = () => reject(request.error);
  });
}

export async function writeNoteDraft(access: DraftAccess, draft?: NoteDraft) {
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

export async function clearNoteDrafts(userID: string) {
  if (typeof indexedDB === 'undefined' || !indexedDB) return;
  const db = await openDrafts();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    // Invalidate open editors in other tabs in the same transaction that
    // removes the drafts. An old session cannot write them back afterwards.
    const request = store.get(generationKey(userID));
    request.onsuccess = () => store.put((request.result ?? 0) + 1, generationKey(userID));
    store.delete(IDBKeyRange.bound(['draft', userID], ['draft', userID, []]));
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

/**
 * Releases any open `outpost-note-recovery` IndexedDB connection, tab Web Lock,
 * and fallback BroadcastChannel on `freeze` / `pagehide` so the document remains
 * bfcache-eligible. Subsequent draft reads/writes re-acquire them lazily.
 */
export function closeNoteRecoveryHandles(): void {
  handleEpoch += 1;
  if (openDatabaseRef) {
    try { openDatabaseRef.close(); } catch { /* ignore */ }
    openDatabaseRef = null;
  }
  const pendingDb = database;
  database = undefined;
  if (pendingDb) {
    void pendingDb.then((db) => {
      try { db.close(); } catch { /* ignore */ }
    }).catch(() => {});
  }
  if (releaseTabLock) {
    const release = releaseTabLock;
    releaseTabLock = null;
    release();
  }
  tabID = undefined;
  if (tabBroadcastChannel) {
    try { tabBroadcastChannel.close(); } catch { /* ignore */ }
    tabBroadcastChannel = null;
  }
}

registerExternalHandleCloser(closeNoteRecoveryHandles);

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
