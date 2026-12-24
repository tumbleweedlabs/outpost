import { newIdempotencyKey } from '../api/idempotency';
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
let tabID: Promise<string> | undefined;

function claimLock(id: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    void navigator.locks.request(sessionKey + ':' + id, { ifAvailable: true }, (lock) => {
      resolve(Boolean(lock));
      // The browser releases the lock when the document is destroyed.
      if (lock) return new Promise<void>(() => {});
    }).catch(reject);
  });
}

async function claimWithBroadcast(id: string) {
  const channel = new BroadcastChannel(sessionKey);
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
  if (occupied) id = newIdempotencyKey();
  claimed = true;
  return id;
}

async function claimTab() {
  // Opening or duplicating a tab can clone sessionStorage. Reserve the ID
  // before reading any draft, and mint a different ID for the second editor.
  let id = sessionStorage.getItem(sessionKey) ?? newIdempotencyKey();
  if (navigator.locks) {
    if (!await claimLock(id)) {
      id = newIdempotencyKey();
      await claimLock(id);
    }
  } else {
    // Web Locks require a secure context. Plain HTTP self-hosts still coordinate
    // active tabs on the same origin without copying any draft bytes.
    id = await claimWithBroadcast(id);
  }
  sessionStorage.setItem(sessionKey, id);
  return id;
}

function openDrafts() {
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
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => {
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
    database = undefined;
    throw error;
  });
  return database;
}

function generationKey(userID: string) {
  return ['logout', userID];
}

export async function noteDraftAccess(userID: string, itemID: string): Promise<DraftAccess> {
  tabID ??= claimTab().catch((error: unknown) => {
    tabID = undefined;
    throw error;
  });
  const [tab, db] = await Promise.all([tabID, openDrafts()]);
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
  const db = await openDrafts();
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
