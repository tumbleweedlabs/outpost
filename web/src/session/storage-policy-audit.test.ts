import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyAppearance,
  readAppliedAppearance,
  setAppearanceSyncEnabled,
} from '../appearance/use-appearance';
import {
  readSeenReminders as readCalendarSeenReminders,
  writeSeenReminders as writeCalendarSeenReminders,
} from '../calendar/reminder-toasts';
import { browserEmojiStorage } from '../components/emoji/emoji-data';
import { readStoredSplitSize, writeStoredSplitSize } from '../components/ui/split-pane-math';
import {
  readLastFolder as readDriveFolderPickerLastFolder,
  storeLastFolder as storeDriveFolderPickerLastFolder,
} from '../drive/folder-picker';
import {
  readLastFolder as readDriveItemPickerLastFolder,
  storeLastFolder as storeDriveItemPickerLastFolder,
} from '../drive/item-picker';
import { dismissAndroidHandoff, isAndroidHandoffDismissed } from '../lib/mobile-app';
import { readMailViewsExpanded, writeMailViewsExpanded } from '../mail/views-nav';
import {
  clearNoteDrafts,
  closeNoteRecoveryHandles,
  noteDraftAccess,
  readNoteDraft,
  writeNoteDraft,
} from '../notes/note-recovery';
import { readLastNote, rememberLastNote } from '../notes/resume';
import { readWebcalHandlerStored, writeWebcalHandlerStored } from '../settings/calendar';
import { readMailtoHandlerStored, writeMailtoHandlerStored } from '../settings/mail';
import { readRecentItems, recordRecentItem } from '../shell/recent-items';
import { readRecentSearches, recordRecentSearch } from '../shell/recent-searches';
import { useShellState } from '../shell/state';
import { loadListPrefs, saveListPrefs } from '../tasks/list-view';
import {
  readSeenReminders as readTaskSeenReminders,
  writeSeenReminders as writeTaskSeenReminders,
} from '../tasks/reminder-toasts';
import {
  readStoredWorkbenchPinned,
  readStoredWorkbenchPinnedOpen,
  readStoredWorkbenchWidth,
  writeStoredWorkbenchPinned,
  writeStoredWorkbenchPinnedOpen,
  writeStoredWorkbenchWidth,
} from '../workbench/workbench-store';
import { isPersistentBrowserStorageAllowed, workspaceSessionHost } from './host';
import { createMemoryStorage } from './test-helpers';

describe('Storage policy audit (zero localStorage writes and zero indexedDB.open across all callers when disabled)', () => {
  const userA = 'usr_audit_alice';
  let fakeStorage: ReturnType<typeof createMemoryStorage>;
  let setItemSpy: ReturnType<typeof vi.spyOn>;
  let idbOpenSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    workspaceSessionHost.resetForTesting();
    fakeStorage = createMemoryStorage();
    setItemSpy = vi.spyOn(fakeStorage, 'setItem');
    idbOpenSpy = vi.fn();
    vi.stubGlobal('localStorage', fakeStorage);
    vi.stubGlobal('indexedDB', { open: idbOpenSpy, databases: async () => [] });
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
  });

  afterEach(async () => {
    await clearNoteDrafts(userA).catch(() => {});
    closeNoteRecoveryHandles();
    workspaceSessionHost.resetForTesting();
    fakeStorage.clear();
    useShellState.setState({ sidebarOpen: true });
    vi.unstubAllGlobals();
  });

  it('writes zero bytes across all audited localStorage callers and calls indexedDB.open zero times when browser caching is disabled', async () => {
    // Signed out defaults to true.
    expect(isPersistentBrowserStorageAllowed()).toBe(true);
    expect(isPersistentBrowserStorageAllowed(userA)).toBe(true);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const session = workspaceSessionHost.openSession({
      userID: userA,
      isSharedDevice: true,
      transport: { queryClient, createWarmupTasks: () => [] },
    });

    try {
      expect(isPersistentBrowserStorageAllowed(userA)).toBe(false);
      expect(isPersistentBrowserStorageAllowed()).toBe(false);

      // 1. Notes resume (`notes/resume.ts`)
      rememberLastNote(userA, { note: 'note_1', in: 'folder_1' });
      expect(readLastNote(userA)).toBeUndefined();

      // 2. Workbench store (`workbench/workbench-store.ts`)
      writeStoredWorkbenchPinned(userA, true);
      writeStoredWorkbenchPinnedOpen(userA, true);
      writeStoredWorkbenchWidth(userA, 420);
      expect(readStoredWorkbenchPinned(userA)).toBe(false);
      expect(readStoredWorkbenchPinnedOpen(userA)).toBe(false);
      expect(readStoredWorkbenchWidth(userA)).toBe(360);

      // 3. Mail views nav (`mail/views-nav.tsx`)
      writeMailViewsExpanded(userA, false);
      expect(readMailViewsExpanded(userA)).toBe(true);

      // 4. Recent items (`shell/recent-items.ts` — in-memory only, zero localStorage)
      recordRecentItem(userA, { kind: 'note', id: 'n1', title: 'Private Note' });
      expect(readRecentItems(userA)).toHaveLength(1);

      // 5. Recent searches (`shell/recent-searches.ts` — in-memory only, zero localStorage)
      recordRecentSearch(userA, 'secret query', 'notes');
      expect(readRecentSearches(userA)).toHaveLength(1);

      // 6. Tasks listPrefs (`tasks/list-view.tsx`)
      saveListPrefs(userA, { groupBy: 'priority', sortBy: 'due' });
      expect(loadListPrefs(userA)).toEqual({ groupBy: 'column', sortBy: 'manual' });

      // 7. Split pane (`components/ui/split-pane-math.ts`)
      writeStoredSplitSize('outpost.notes.split', 320);
      expect(readStoredSplitSize('outpost.notes.split')).toBeNull();

      // 8. Emoji recents/skin-tone (`components/emoji/emoji-data.ts`)
      expect(browserEmojiStorage()).toBeNull();

      // 9. Appearance (`appearance/use-appearance.ts`)
      applyAppearance({ theme: 'cobalt', mode: 'dark', surface: 'flat' });
      expect(readAppliedAppearance().theme).toBe('cobalt');
      setAppearanceSyncEnabled(false);

      // 10. Android handoff banner (`lib/mobile-app.ts`)
      dismissAndroidHandoff();
      expect(isAndroidHandoffDismissed()).toBe(false);

      // 11. Shell persisted layout state (`shell/state.ts` -> `outpost.shell`)
      useShellState.getState().setSidebarOpen(false);
      expect(useShellState.getState().sidebarOpen).toBe(false);

      // 12. Calendar reminder toasts (`calendar/reminder-toasts.tsx`)
      writeCalendarSeenReminders(
        `outpost.calendar.reminder-seen.${userA}`,
        new Map([['evt_1', 1_700_000_000_000]]),
        userA,
      );
      expect(readCalendarSeenReminders(`outpost.calendar.reminder-seen.${userA}`, userA).size).toBe(
        0,
      );

      // 13. Task reminder toasts (`tasks/reminder-toasts.tsx`)
      writeTaskSeenReminders(
        `outpost.tasks.reminder-seen.${userA}`,
        new Map([['tsk_1', 1_700_000_000_000]]),
        userA,
      );
      expect(readTaskSeenReminders(`outpost.tasks.reminder-seen.${userA}`, userA).size).toBe(0);

      // 14. Drive folder picker (`drive/folder-picker.tsx`)
      storeDriveFolderPickerLastFolder('attachments', userA, 'fld_1');
      expect(readDriveFolderPickerLastFolder('attachments', userA)).toBeUndefined();

      // 15. Drive item picker (`drive/item-picker.tsx`)
      storeDriveItemPickerLastFolder('compose', userA, 'fld_2');
      expect(readDriveItemPickerLastFolder('compose', userA)).toBeUndefined();

      // 16. Settings mailto protocol handler (`settings/mail.tsx`)
      writeMailtoHandlerStored(true);
      expect(readMailtoHandlerStored()).toBe(false);

      // 17. Settings webcal protocol handler (`settings/calendar.tsx`)
      writeWebcalHandlerStored(true);
      expect(readWebcalHandlerStored()).toBe(false);

      // 18. `outpost-note-recovery` stays strictly in memory with zero `indexedDB.open` calls.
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

      // Zero bytes written to localStorage across all 17 localStorage callers.
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(fakeStorage.length).toBe(0);

      // Disk-only disable clear preserves in-memory note draft while clearing recent mirrors,
      // and never opens an absent IndexedDB database.
      await session.clearDeviceCache({ disableCache: true, reason: 'shared_device' });
      expect((await readNoteDraft(access))?.content).toBe('Unsaved private draft');
      expect(readRecentItems(userA)).toEqual([]);
      expect(readRecentSearches(userA)).toEqual([]);
      expect(idbOpenSpy).not.toHaveBeenCalled();

      // Manual clear wipes in-memory note drafts and recent mirrors too,
      // without creating an IndexedDB database on a clean Shared Device.
      recordRecentItem(userA, { kind: 'note', id: 'n2', title: 'Private Note 2' });
      await session.clearDeviceCache({ disableCache: false });
      expect(await readNoteDraft(access)).toBeUndefined();
      expect(readRecentItems(userA)).toEqual([]);
      expect(readRecentSearches(userA)).toEqual([]);
      expect(idbOpenSpy).not.toHaveBeenCalled();

      // Terminal sign-out wipe on a clean Shared Device also clears in-memory note drafts
      // and recent mirrors without ever calling indexedDB.open or localStorage.setItem.
      const access2 = await noteDraftAccess(userA, 'note_secret_2');
      await writeNoteDraft(access2, {
        base: {
          id: 'note_secret_2',
          name: 'Secret2.md',
          content: '',
          etag: '"e2"',
          in_note_folder: true,
        } as never,
        content: 'Unsaved draft before logout',
        conflicted: false,
      });
      recordRecentSearch(userA, 'another secret', 'mail');
      await session.terminate('sign_out');
      expect(await readNoteDraft(access2)).toBeUndefined();
      expect(readRecentSearches(userA)).toEqual([]);
      expect(idbOpenSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(fakeStorage.length).toBe(0);
    } finally {
      session.dispose();
      queryClient.clear();
    }

    // Signed out returns to default true.
    expect(isPersistentBrowserStorageAllowed()).toBe(true);
  });

  it('ignores pre-seeded localStorage entries on reads across all guarded readers when browser caching is disabled', () => {
    fakeStorage.setItem(`outpost.calendar.reminder-seen.${userA}`, '[["evt_1",1700000000000]]');
    fakeStorage.setItem(`outpost.tasks.reminder-seen.${userA}`, '[["tsk_1",1700000000000]]');
    fakeStorage.setItem(`outpost.drive-folder.attachments.${userA}`, 'fld_pre');
    fakeStorage.setItem(`outpost.drive-item-folder.compose.${userA}`, 'fld_item_pre');
    fakeStorage.setItem('outpost.mail.mailtoHandler', 'requested');
    fakeStorage.setItem('outpost.calendar.webcalHandler', 'requested');
    fakeStorage.setItem(`outpost.notes.last.${userA}`, '{"note":"n_pre"}');
    fakeStorage.setItem(`outpost.mail.viewsExpanded.${userA}`, 'false');
    fakeStorage.setItem(`outpost.tasks.listPrefs:${userA}`, '{"groupBy":"due","sortBy":"due"}');
    fakeStorage.setItem('outpost.notes.split', '320');

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const session = workspaceSessionHost.openSession({
      userID: userA,
      isSharedDevice: true,
      transport: { queryClient, createWarmupTasks: () => [] },
    });

    try {
      expect(readCalendarSeenReminders(`outpost.calendar.reminder-seen.${userA}`, userA).size).toBe(
        0,
      );
      expect(readTaskSeenReminders(`outpost.tasks.reminder-seen.${userA}`, userA).size).toBe(0);
      expect(readDriveFolderPickerLastFolder('attachments', userA)).toBeUndefined();
      expect(readDriveItemPickerLastFolder('compose', userA)).toBeUndefined();
      expect(readMailtoHandlerStored()).toBe(false);
      expect(readWebcalHandlerStored()).toBe(false);
      expect(readLastNote(userA)).toBeUndefined();
      expect(readMailViewsExpanded(userA)).toBe(true);
      expect(loadListPrefs(userA)).toEqual({ groupBy: 'column', sortBy: 'manual' });
      expect(readStoredSplitSize('outpost.notes.split')).toBeNull();
    } finally {
      session.dispose();
      queryClient.clear();
    }
  });

  it('also blocks writes across zero-arg and user-scoped callers when disabled via user preference', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const session = workspaceSessionHost.openSession({
      userID: userA,
      isSharedDevice: false,
      transport: { queryClient, createWarmupTasks: () => [] },
    });

    try {
      await session.setUserCachePreference(false);
      // Clear counts from the one-time disable wipe itself; subsequent caller activity must write 0 bytes and open 0 DBs.
      idbOpenSpy.mockClear();
      setItemSpy.mockClear();
      expect(isPersistentBrowserStorageAllowed(userA)).toBe(false);
      expect(isPersistentBrowserStorageAllowed()).toBe(false);

      rememberLastNote(userA, { note: 'note_pref_off', in: 'folder_1' });
      writeStoredSplitSize('outpost.notes.split', 340);
      useShellState.getState().setSidebarOpen(false);
      writeCalendarSeenReminders(
        `outpost.calendar.reminder-seen.${userA}`,
        new Map([['evt_off', 1_700_000_000_000]]),
        userA,
      );
      writeTaskSeenReminders(
        `outpost.tasks.reminder-seen.${userA}`,
        new Map([['tsk_off', 1_700_000_000_000]]),
        userA,
      );
      storeDriveFolderPickerLastFolder('attachments', userA, 'fld_off');
      storeDriveItemPickerLastFolder('compose', userA, 'fld_off');
      writeMailtoHandlerStored(true);
      writeWebcalHandlerStored(true);

      const access = await noteDraftAccess(userA, 'note_pref_off');
      await writeNoteDraft(access, {
        base: {
          id: 'note_pref_off',
          name: 'Off.md',
          content: '',
          etag: '"e1"',
          in_note_folder: true,
        } as never,
        content: 'RAM draft while user caching off',
        conflicted: false,
      });

      expect((await readNoteDraft(access))?.content).toBe('RAM draft while user caching off');
      expect(idbOpenSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(fakeStorage.length).toBe(0);
    } finally {
      session.dispose();
      queryClient.clear();
    }
  });
});
