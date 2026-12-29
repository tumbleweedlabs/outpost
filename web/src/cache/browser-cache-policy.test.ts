import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyAppearance,
  readAppliedAppearance,
  setAppearanceSyncEnabled,
} from '../appearance/use-appearance';
import { browserEmojiStorage } from '../components/emoji/emoji-data';
import { readStoredSplitSize, writeStoredSplitSize } from '../components/ui/split-pane-math';
import { dismissAndroidHandoff, isAndroidHandoffDismissed } from '../lib/mobile-app';
import { readMailViewsExpanded, writeMailViewsExpanded } from '../mail/views-nav';
import {
  clearNoteDrafts,
  noteDraftAccess,
  readNoteDraft,
  writeNoteDraft,
} from '../notes/note-recovery';
import { readLastNote, rememberLastNote } from '../notes/resume';
import { createWorkspaceEventDispatcher } from '../realtime/dispatcher';
import type { EventStreamConnection } from '../realtime/events';
import { clearRecentItems, readRecentItems, recordRecentItem } from '../shell/recent-items';
import {
  clearRecentSearches,
  readRecentSearches,
  recordRecentSearch,
} from '../shell/recent-searches';
import { loadListPrefs, saveListPrefs } from '../tasks/list-view';
import {
  readStoredWorkbenchPinned,
  readStoredWorkbenchPinnedOpen,
  readStoredWorkbenchWidth,
  writeStoredWorkbenchPinned,
  writeStoredWorkbenchPinnedOpen,
  writeStoredWorkbenchWidth,
} from '../workbench/workbench-store';
import {
  clearBrowserCachePolicy,
  clearUserLocalStorage,
  isPersistentBrowserStorageAllowed,
  setBrowserCachePolicy,
} from './active-store';
import { createUserCacheStore } from './idb-store';
import { createFakeIndexedDB } from './test-idb';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
    removeItem(k: string) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };
}

describe('Browser cache policy, localStorage audit, and SSE browser_cache.invalidated', () => {
  let fakeStorage: Storage;
  const userA = 'usr_alice';
  const userB = 'usr_bob';

  beforeEach(() => {
    fakeStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', fakeStorage);
    vi.stubGlobal('window', {
      localStorage: fakeStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      matchMedia: () => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });
    clearBrowserCachePolicy();
  });

  afterEach(() => {
    clearBrowserCachePolicy();
    vi.unstubAllGlobals();
  });

  it('skips ALL audited localStorage writes and outpost-note-recovery disk opens when caching is disabled', async () => {
    const idbOpenSpy = vi.fn();
    vi.stubGlobal('indexedDB', { open: idbOpenSpy });

    setBrowserCachePolicy(userA, false);
    expect(isPersistentBrowserStorageAllowed(userA)).toBe(false);
    expect(isPersistentBrowserStorageAllowed()).toBe(false);

    // 1. Notes resume
    rememberLastNote(userA, { note: 'note_1', in: 'folder_1' });
    expect(readLastNote(userA)).toBeUndefined();

    // 2. Workbench store
    writeStoredWorkbenchPinned(userA, true);
    writeStoredWorkbenchPinnedOpen(userA, true);
    writeStoredWorkbenchWidth(userA, 420);
    expect(readStoredWorkbenchPinned(userA)).toBe(false);
    expect(readStoredWorkbenchPinnedOpen(userA)).toBe(false);
    expect(readStoredWorkbenchWidth(userA)).toBe(360);

    // 3. Mail views nav
    writeMailViewsExpanded(userA, false);
    expect(readMailViewsExpanded(userA)).toBe(true);

    // 4. Recent items & recent searches (in-memory only, zero localStorage)
    recordRecentItem(userA, { kind: 'note', id: 'n1', title: 'Private Note' });
    recordRecentSearch(userA, 'secret query', 'notes');
    expect(readRecentItems(userA)).toHaveLength(1);
    expect(readRecentSearches(userA)).toHaveLength(1);

    // 5. Tasks listPrefs
    saveListPrefs(userA, { groupBy: 'priority', sortBy: 'due' });
    expect(loadListPrefs(userA)).toEqual({ groupBy: 'column', sortBy: 'manual' });

    // 6. Split pane & emoji & appearance & mobile handoff
    writeStoredSplitSize('outpost.notes.split', 320);
    expect(readStoredSplitSize('outpost.notes.split')).toBeNull();
    expect(browserEmojiStorage()).toBeNull();
    applyAppearance({ theme: 'cobalt', mode: 'dark', surface: 'flat' });
    expect(readAppliedAppearance().theme).toBe('cobalt');
    setAppearanceSyncEnabled(false);
    dismissAndroidHandoff();
    expect(isAndroidHandoffDismissed()).toBe(false);

    // 7. outpost-note-recovery stays strictly in memory without ever opening IndexedDB!
    const access = await noteDraftAccess(userA, 'note_secret');
    await writeNoteDraft(access, {
      base: {
        id: 'note_secret',
        name: 'Secret.md',
        content: '',
        etag: '"e1"',
        in_note_folder: true,
      } as never,
      content: 'Unsaved private draft',
      conflicted: false,
    });
    expect((await readNoteDraft(access))?.content).toBe('Unsaved private draft');
    expect(idbOpenSpy).not.toHaveBeenCalled();

    // Zero keys written to localStorage across all callers!
    expect(fakeStorage.length).toBe(0);

    // Disk-only cache-disabled clear preserves in-memory note drafts (survives SSE reconnects).
    clearUserLocalStorage(userA, { includeSharedKeys: true, clearMemoryDrafts: false });
    expect((await readNoteDraft(access))?.content).toBe('Unsaved private draft');

    // Terminal/manual clear wipes in-memory note drafts too.
    clearUserLocalStorage(userA, { includeSharedKeys: true, clearMemoryDrafts: true });
    expect(await readNoteDraft(access)).toBeUndefined();
    expect(readRecentItems(userA)).toEqual([]);
    expect(readRecentSearches(userA)).toEqual([]);
  });

  it('wipes all user-identifying localStorage keys for the target user while leaving other users untouched', () => {
    fakeStorage.setItem(`outpost.notes.last.${userA}`, '{"note":"a"}');
    fakeStorage.setItem(`outpost:workbench-width:${userA}`, '420');
    fakeStorage.setItem(`outpost:workbench-pinned:${userA}`, '1');
    fakeStorage.setItem(`outpost:workbench-pinned-open:${userA}`, '1');
    fakeStorage.setItem(`outpost.mail.viewsExpanded.${userA}`, 'false');
    fakeStorage.setItem(`outpost.recent.items.${userA}`, '[]');
    fakeStorage.setItem(`outpost.search.recent.${userA}`, '[]');
    fakeStorage.setItem(`outpost.drive-item-folder.compose.${userA}`, 'fld_1');
    fakeStorage.setItem(`outpost.drive-folder.attachments.${userA}`, 'fld_2');
    fakeStorage.setItem(`outpost.calendar.reminder-seen.${userA}`, '[]');
    fakeStorage.setItem(`outpost.tasks.reminder-seen.${userA}`, '[]');
    fakeStorage.setItem(`outpost.tasks.listPrefs:${userA}`, '{"groupBy":"due","sortBy":"due"}');
    fakeStorage.setItem('outpost.emoji.recents.v1', '["1F600"]');
    fakeStorage.setItem('outpost.emoji.skinTone.v1', 'default');
    fakeStorage.setItem('outpost.notes.split', '300');
    fakeStorage.setItem('outpost.mail.split.right_split', '400');
    fakeStorage.setItem('outpost.contacts.split', '280');
    fakeStorage.setItem('outpost.shell', '{"state":{"sidebarOpen":false}}');
    // Another user's key must stay intact.
    fakeStorage.setItem(`outpost.notes.last.${userB}`, '{"note":"b"}');

    clearUserLocalStorage(userA);
    clearRecentItems(userA);
    clearRecentSearches(userA);

    expect(fakeStorage.getItem(`outpost.notes.last.${userA}`)).toBeNull();
    expect(fakeStorage.getItem(`outpost:workbench-width:${userA}`)).toBeNull();
    expect(fakeStorage.getItem(`outpost.mail.viewsExpanded.${userA}`)).toBeNull();
    expect(fakeStorage.getItem(`outpost.drive-item-folder.compose.${userA}`)).toBeNull();
    expect(fakeStorage.getItem(`outpost.drive-folder.attachments.${userA}`)).toBeNull();
    expect(fakeStorage.getItem(`outpost.calendar.reminder-seen.${userA}`)).toBeNull();
    expect(fakeStorage.getItem(`outpost.tasks.reminder-seen.${userA}`)).toBeNull();
    expect(fakeStorage.getItem(`outpost.tasks.listPrefs:${userA}`)).toBeNull();
    expect(fakeStorage.getItem('outpost.emoji.recents.v1')).toBeNull();
    expect(fakeStorage.getItem('outpost.notes.split')).toBeNull();
    expect(fakeStorage.getItem('outpost.mail.split.right_split')).toBeNull();
    expect(fakeStorage.getItem(`outpost.notes.last.${userB}`)).toBe('{"note":"b"}');

    // Personal-device sign-out (includeSharedKeys: false) preserves shared layout keys for other users.
    fakeStorage.setItem(`outpost.notes.last.${userA}`, '{"note":"a2"}');
    fakeStorage.setItem('outpost.shell', '{"state":{"sidebarOpen":false}}');
    fakeStorage.setItem('outpost.notes.split', '300');
    clearUserLocalStorage(userA, { includeSharedKeys: false, clearMemoryDrafts: true });
    expect(fakeStorage.getItem(`outpost.notes.last.${userA}`)).toBeNull();
    expect(fakeStorage.getItem('outpost.shell')).toBe('{"state":{"sidebarOpen":false}}');
    expect(fakeStorage.getItem('outpost.notes.split')).toBe('300');
  });

  it('handles SSE browser_cache.invalidated live without signing out', async () => {
    const idb = createFakeIndexedDB();
    const store = createUserCacheStore({ userID: userA, indexedDB: idb.factory });
    await store.open();
    setBrowserCachePolicy(userA, true);
    fakeStorage.setItem(`outpost.notes.last.${userA}`, '{"note":"n1"}');

    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const onSessionEnded = vi.fn();
    const onCacheDisabledWipe = vi.fn();

    let streamConn: EventStreamConnection | null = null;
    const dispatcher = createWorkspaceEventDispatcher({
      userID: userA,
      queryClient,
      locks: null,
      createBroadcastChannel: () => null,
      windowTarget: null,
      documentTarget: null,
      getCacheStore: () => store,
      onSessionEnded,
      onCacheDisabledWipe,
      connect: (conn) =>
        new Promise<void>((resolve) => {
          streamConn = conn;
          conn.onOpen({ latestSeq: 10n });
          conn.signal.addEventListener('abort', () => resolve(), { once: true });
        }),
    });

    dispatcher.start();
    await Promise.resolve();
    expect(streamConn).not.toBeNull();

    streamConn!.onEvent({
      event: 'browser_cache.invalidated',
      data: JSON.stringify({ reason: 'admin_disabled' }),
      id: undefined,
    });

    expect(isPersistentBrowserStorageAllowed(userA)).toBe(false);
    expect(store.isDisabled()).toBe(true);
    expect(fakeStorage.getItem(`outpost.notes.last.${userA}`)).toBeNull();
    expect(onCacheDisabledWipe).toHaveBeenCalledWith(expect.any(Number), true);
    expect(onSessionEnded).not.toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['capabilities', userA] }),
    );

    dispatcher.stop();
    await clearNoteDrafts(userA).catch(() => {});
  });
});
