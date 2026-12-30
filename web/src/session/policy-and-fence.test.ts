import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyAppearance,
  readAppliedAppearance,
  setAppearanceSyncEnabled,
} from '../appearance/use-appearance';
import {
  bindActiveUserCacheStore,
  clearBrowserCachePolicy,
  clearUserLocalStorage,
  closeExternalHandles,
  getActiveUserCacheStore,
  isSyncLeaderForUser,
  registerExternalHandleCloser,
  registerLocalStorageClearHook,
  registerMemoryDraftClearHook,
  registerSessionWipeTrigger,
  setBrowserCachePolicy,
  setSyncLeaderRole,
  triggerRegisteredSessionWipe,
} from '../cache/active-store';
import { createUserCacheStore } from '../cache/idb-store';
import { createFakeIndexedDB } from '../cache/test-idb';
import type { CapabilitiesData, PreferencesData } from '../cache/warmup-types';
import { browserEmojiStorage } from '../components/emoji/emoji-data';
import { readStoredSplitSize, writeStoredSplitSize } from '../components/ui/split-pane-math';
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
import { readRecentItems, recordRecentItem } from '../shell/recent-items';
import { readRecentSearches, recordRecentSearch } from '../shell/recent-searches';
import { loadListPrefs, saveListPrefs } from '../tasks/list-view';
import {
  readStoredWorkbenchPinned,
  readStoredWorkbenchPinnedOpen,
  readStoredWorkbenchWidth,
  writeStoredWorkbenchPinned,
  writeStoredWorkbenchPinnedOpen,
  writeStoredWorkbenchWidth,
} from '../workbench/workbench-store';
import { isPersistentBrowserStorageAllowed, resetForTesting, workspaceSessionHost } from './host';
import type { StorageParticipant } from './ports';
import {
  createFakeMultiHostEnv,
  createMemoryStorage,
  deferred,
  flushMicrotasks,
} from './test-helpers';

function makeCaps(browserCache?: boolean): CapabilitiesData {
  return {
    features: {
      mail: true,
      calendar: true,
      contacts: true,
      tasks: true,
      notes: true,
      drive: true,
      ...(browserCache !== undefined ? { browser_cache: browserCache } : {}),
    },
  } as unknown as CapabilitiesData;
}

function makePrefs(opts?: {
  readonly enabled?: boolean;
  readonly effective?: boolean;
}): PreferencesData {
  return {
    ...(opts?.enabled !== undefined ? { browser_cache_enabled: opts.enabled } : {}),
    ...(opts?.effective !== undefined ? { browser_cache_effective: opts.effective } : {}),
  } as PreferencesData;
}

function seedUserAndSharedKeys(
  storage: ReturnType<typeof createMemoryStorage>,
  userA: string,
  userB: string,
) {
  storage.setItem(`outpost.notes.last.${userA}`, '{"note":"a"}');
  storage.setItem(`outpost:workbench-width:${userA}`, '420');
  storage.setItem(`outpost:workbench-pinned:${userA}`, '1');
  storage.setItem(`outpost:workbench-pinned-open:${userA}`, '1');
  storage.setItem(`outpost.mail.viewsExpanded.${userA}`, 'false');
  storage.setItem(`outpost.recent.items.${userA}`, '[]');
  storage.setItem(`outpost.search.recent.${userA}`, '[]');
  storage.setItem(`outpost.drive-item-folder.compose.${userA}`, 'fld_1');
  storage.setItem(`outpost.drive-folder.attachments.${userA}`, 'fld_2');
  storage.setItem(`outpost.calendar.reminder-seen.${userA}`, '[]');
  storage.setItem(`outpost.tasks.reminder-seen.${userA}`, '[]');
  storage.setItem(`outpost.tasks.listPrefs:${userA}`, '{"groupBy":"due","sortBy":"due"}');
  storage.setItem('outpost.emoji.recents.v1', '["1F600"]');
  storage.setItem('outpost.emoji.skinTone.v1', 'default');
  storage.setItem('outpost.notes.split', '300');
  storage.setItem('outpost.mail.split.right_split', '400');
  storage.setItem('outpost.contacts.split', '280');
  storage.setItem('outpost.shell', '{"state":{"sidebarOpen":false}}');
  storage.setItem(`outpost.notes.last.${userB}`, '{"note":"b"}');
}

describe('Suite 1: Browser cache policy, Shared Device lockout, and live disable fence', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('audits all 13 localStorage callers and outpost-note-recovery with zero writes and zero indexedDB.open when disabled', async () => {
    const fakeStorage = createMemoryStorage();
    const idbOpenSpy = vi.fn();
    vi.stubGlobal('localStorage', fakeStorage);
    vi.stubGlobal('indexedDB', { open: idbOpenSpy });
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

    const userA = 'usr_audit_alice';
    resetForTesting();
    try {
      // Signed out defaults to true.
      expect(isPersistentBrowserStorageAllowed()).toBe(true);
      expect(isPersistentBrowserStorageAllowed(userA)).toBe(true);

      const session = workspaceSessionHost.openSession({
        userID: userA,
        isSharedDevice: true,
        transport: { queryClient: createFakeMultiHostEnv().createTab().queryClient },
      });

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

      // 6. Split pane, emoji, appearance, Android handoff
      writeStoredSplitSize('outpost.notes.split', 320);
      expect(readStoredSplitSize('outpost.notes.split')).toBeNull();
      expect(browserEmojiStorage()).toBeNull();
      applyAppearance({ theme: 'cobalt', mode: 'dark', surface: 'flat' });
      expect(readAppliedAppearance().theme).toBe('cobalt');
      setAppearanceSyncEnabled(false);
      dismissAndroidHandoff();
      expect(isAndroidHandoffDismissed()).toBe(false);

      // 7. outpost-note-recovery stays strictly in memory without ever opening IndexedDB.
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

      // Zero keys written to localStorage across all callers.
      expect(fakeStorage.length).toBe(0);

      // Disk-only disable clear preserves in-memory note draft while clearing recent mirrors.
      await session.clearDeviceCache({ disableCache: true, reason: 'shared_device' });
      expect((await readNoteDraft(access))?.content).toBe('Unsaved private draft');
      expect(readRecentItems(userA)).toEqual([]);
      expect(readRecentSearches(userA)).toEqual([]);

      // Manual clear / terminal wipe clears in-memory note drafts too.
      recordRecentItem(userA, { kind: 'note', id: 'n2', title: 'Private Note 2' });
      await session.clearDeviceCache({ disableCache: false });
      expect(await readNoteDraft(access)).toBeUndefined();
      expect(readRecentItems(userA)).toEqual([]);
      expect(readRecentSearches(userA)).toEqual([]);

      session.dispose();
      // Signed out returns to default true.
      expect(isPersistentBrowserStorageAllowed()).toBe(true);
    } finally {
      await clearNoteDrafts(userA).catch(() => {});
      closeNoteRecoveryHandles();
      resetForTesting();
    }
  });

  it('enforces per-User localStorage isolation and evaluates includeSharedKeys before policy teardown on sign-out', async () => {
    const userA = 'usr_alice';
    const userB = 'usr_bob';

    // Case 1: Personal sign-out with caching ALLOWED preserves shared keys and userB keys.
    {
      const env = createFakeMultiHostEnv();
      try {
        seedUserAndSharedKeys(env.storage, userA, userB);
        const tab = env.createTab();
        const memoryCalls: Array<{
          userID: string;
          includeSharedKeys: boolean;
          clearMemoryDrafts: boolean;
        }> = [];
        tab.host.registerStorageParticipant({
          clearMemory(uid, opts) {
            memoryCalls.push({ userID: uid, ...opts });
          },
        });
        const session = tab.openSession({ userID: userA });
        session.syncPolicy({
          isSharedDevice: false,
          capabilities: makeCaps(true),
          capsUpdatedAt: 100,
          preferences: makePrefs({ enabled: true, effective: true }),
          prefsUpdatedAt: 100,
        });
        expect(tab.host.isPersistentBrowserStorageAllowed(userA)).toBe(true);

        await session.terminate('sign_out');

        expect(env.storage.getItem(`outpost.notes.last.${userA}`)).toBeNull();
        expect(env.storage.getItem(`outpost:workbench-width:${userA}`)).toBeNull();
        expect(env.storage.getItem(`outpost.tasks.listPrefs:${userA}`)).toBeNull();
        expect(env.storage.getItem('outpost.emoji.recents.v1')).toBe('["1F600"]');
        expect(env.storage.getItem('outpost.notes.split')).toBe('300');
        expect(env.storage.getItem('outpost.mail.split.right_split')).toBe('400');
        expect(env.storage.getItem('outpost.shell')).toBe('{"state":{"sidebarOpen":false}}');
        expect(env.storage.getItem(`outpost.notes.last.${userB}`)).toBe('{"note":"b"}');
        expect(memoryCalls).toEqual([
          { userID: userA, includeSharedKeys: false, clearMemoryDrafts: true },
        ]);
      } finally {
        env.cleanup();
      }
    }

    // Case 2: Personal sign-out when caching is DISABLED (by User, Admin, or Shared Device)
    // clears shared keys too while leaving userB untouched.
    for (const mode of ['user_disabled', 'admin_disabled', 'shared_device'] as const) {
      const env = createFakeMultiHostEnv();
      try {
        seedUserAndSharedKeys(env.storage, userA, userB);
        const tab = env.createTab();
        const session = tab.openSession({
          userID: userA,
          isSharedDevice: mode === 'shared_device',
        });
        if (mode === 'admin_disabled') {
          session.syncPolicy({
            isSharedDevice: false,
            capabilities: makeCaps(false),
            capsUpdatedAt: 100,
            preferences: makePrefs({ enabled: true, effective: false }),
            prefsUpdatedAt: 100,
          });
        } else if (mode === 'user_disabled') {
          session.syncPolicy({
            isSharedDevice: false,
            capabilities: makeCaps(true),
            capsUpdatedAt: 100,
            preferences: makePrefs({ enabled: false, effective: false }),
            prefsUpdatedAt: 100,
          });
        }
        expect(tab.host.isPersistentBrowserStorageAllowed(userA)).toBe(false);

        // Re-seed shared keys to prove terminate() itself clears them based on pre-teardown policy.
        seedUserAndSharedKeys(env.storage, userA, userB);
        await session.terminate('sign_out');

        expect(env.storage.getItem(`outpost.notes.last.${userA}`)).toBeNull();
        expect(env.storage.getItem('outpost.emoji.recents.v1')).toBeNull();
        expect(env.storage.getItem('outpost.emoji.skinTone.v1')).toBeNull();
        expect(env.storage.getItem('outpost.notes.split')).toBeNull();
        expect(env.storage.getItem('outpost.mail.split.right_split')).toBeNull();
        expect(env.storage.getItem('outpost.contacts.split')).toBeNull();
        expect(env.storage.getItem('outpost.shell')).toBeNull();
        expect(env.storage.getItem(`outpost.notes.last.${userB}`)).toBe('{"note":"b"}');
      } finally {
        env.cleanup();
      }
    }
  });

  it('enforces synchronous Shared Device Session lockout with skipIfAbsent and creates zero IndexedDB databases', async () => {
    const env = createFakeMultiHostEnv();
    try {
      const openSpy = vi.spyOn(env.idb.factory, 'open');
      const tab = env.createTab();
      const persistentCalls: Array<{ userID: string; skipIfAbsent: boolean }> = [];
      tab.host.registerStorageParticipant({
        clearPersistent(uid, opts) {
          persistentCalls.push({ userID: uid, skipIfAbsent: opts.skipIfAbsent });
        },
      });

      const userID = 'usr_shared_clean';
      const session = tab.openSession({
        userID,
        initialActiveApp: 'mail',
        isSharedDevice: true,
      });

      // Synchronous render-time lockout BEFORE start() or syncPolicy().
      expect(session.isStorageAllowed()).toBe(false);
      expect(tab.host.isPersistentBrowserStorageAllowed(userID)).toBe(false);
      expect(tab.host.isPersistentBrowserStorageAllowed()).toBe(false);
      expect(session.getSnapshot().hydrationReady).toBe(true);
      expect(session.getSnapshot().storageAllowed).toBe(false);

      await flushMicrotasks();
      expect(persistentCalls).toEqual([{ userID, skipIfAbsent: true }]);
      expect(env.idb.listDatabases()).toEqual([]);
      expect(openSpy).not.toHaveBeenCalled();

      // Starting session and attempting to re-enable via policy or preference cannot lift lockout.
      session.start();
      await flushMicrotasks();
      session.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 200,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 200,
      });
      await session.setUserCachePreference(true);
      await flushMicrotasks();

      expect(session.isStorageAllowed()).toBe(false);
      expect(tab.host.isPersistentBrowserStorageAllowed(userID)).toBe(false);
      expect(env.idb.listDatabases()).toEqual([]);
      expect(openSpy).not.toHaveBeenCalled();

      // Even signing out on a clean Shared Device creates zero IndexedDB databases.
      await session.terminate('sign_out');
      expect(env.idb.listDatabases()).toEqual([]);
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      env.cleanup();
    }
  });

  it('honors pre-upgrade IndexedDB snapshot !== false guards when optional policy booleans are omitted', async () => {
    const env = createFakeMultiHostEnv();
    try {
      const tab = env.createTab();
      const userID = 'usr_pre_upgrade';
      const session = tab.openSession({ userID });
      session.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(undefined),
        capsUpdatedAt: 100,
        preferences: makePrefs({ enabled: undefined, effective: undefined }),
        prefsUpdatedAt: 100,
      });
      expect(session.isStorageAllowed()).toBe(true);
      expect(tab.host.isPersistentBrowserStorageAllowed(userID)).toBe(true);

      // Explicit false disables.
      session.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(false),
        capsUpdatedAt: 200,
        preferences: makePrefs({ enabled: undefined, effective: undefined }),
        prefsUpdatedAt: 100,
      });
      expect(session.isStorageAllowed()).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it('handles live SSE browser_cache.invalidated (admin_disabled) without signing out and fences until BOTH capsUpdatedAt and prefsUpdatedAt advance', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    try {
      const userID = 'usr_admin_fence';
      const tab = env.createTab();
      const onEndSession = vi.fn();
      const memoryEvents: Array<{ includeSharedKeys: boolean; clearMemoryDrafts: boolean }> = [];
      const persistentEvents: Array<{ skipIfAbsent: boolean }> = [];
      tab.host.registerStorageParticipant({
        clearMemory(_uid, opts) {
          memoryEvents.push(opts);
        },
        clearPersistent(_uid, opts) {
          persistentEvents.push(opts);
        },
      });

      const session = tab.openSession({
        userID,
        initialActiveApp: 'mail',
        onEndSession,
      });
      session.start();
      await flushMicrotasks();
      await vi.runOnlyPendingTimersAsync();
      tab.stream.handles[0]!.open({ latestSeq: 10n });
      await flushMicrotasks();

      session.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 100,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 100,
      });
      await flushMicrotasks();

      env.storage.setItem(`outpost.notes.last.${userID}`, '{"note":"n1"}');
      await session.cache.putRecords([
        {
          app: 'mail',
          entityType: 'thread',
          id: 't1',
          tier: 'core_metadata',
          data: { subject: 'Hello' },
        },
      ]);
      expect(await session.cache.listRecords('mail', 'thread')).toHaveLength(1);

      const invalidateSpy = vi.spyOn(tab.queryClient, 'invalidateQueries');

      // Admin disables browser caching live over SSE.
      tab.stream.handles[0]!.emit('browser_cache.invalidated', { reason: 'admin_disabled' });
      await flushMicrotasks();

      expect(session.isStorageAllowed()).toBe(false);
      expect(tab.host.isPersistentBrowserStorageAllowed(userID)).toBe(false);
      expect(onEndSession).not.toHaveBeenCalled();
      expect(env.storage.getItem(`outpost.notes.last.${userID}`)).toBeNull();
      // Live disable preserves in-memory note drafts (clearMemoryDrafts: false).
      expect(memoryEvents.every((ev) => ev.clearMemoryDrafts === false)).toBe(true);
      expect(persistentEvents).toContainEqual({ skipIfAbsent: true });
      expect(invalidateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ['capabilities', userID] }),
      );
      expect(env.idb.getRawStoreEntries(`outpost-cache-v1-${userID}`, 'records')?.size).toBe(0);

      // Stale query data (capsUpdatedAt=100, prefsUpdatedAt=100) stays fenced.
      session.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 100,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 100,
      });
      expect(session.isStorageAllowed()).toBe(false);

      // Advancing ONLY prefsUpdatedAt keeps admin_disabled fenced.
      session.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 100,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 200,
      });
      expect(session.isStorageAllowed()).toBe(false);

      // Advancing ONLY capsUpdatedAt keeps admin_disabled fenced.
      session.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 200,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 100,
      });
      expect(session.isStorageAllowed()).toBe(false);

      // User preference toggle cannot bypass an admin_disabled fence.
      await session.setUserCachePreference(true);
      expect(session.isStorageAllowed()).toBe(false);

      // Advancing BOTH capsUpdatedAt AND prefsUpdatedAt un-fences, flushes queries, and restarts warm-up.
      const warmupBefore = tab.runtime.warmupStartCount;
      const flushBefore = tab.runtime.flushQueryCacheCalls;
      session.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 250,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 250,
      });
      await flushMicrotasks();
      await vi.runOnlyPendingTimersAsync();

      expect(session.isStorageAllowed()).toBe(true);
      expect(tab.runtime.flushQueryCacheCalls).toBeGreaterThan(flushBefore);
      expect(tab.runtime.warmupStartCount).toBeGreaterThan(warmupBefore);
    } finally {
      env.cleanup();
    }
  });

  it('treats cacheDisabledWipe with reason === undefined (e.g. bfcache persisted generation) conservatively as admin_disabled', async () => {
    const env = createFakeMultiHostEnv();
    try {
      const userID = 'usr_bfcache_reason_undefined';
      const tabA = env.createTab();
      const tabB = env.createTab();

      const sessionA = tabA.openSession({ userID, initialActiveApp: 'mail' });
      const sessionB = tabB.openSession({ userID, initialActiveApp: 'mail' });
      sessionA.start();
      sessionB.start();
      await flushMicrotasks();
      tabA.stream.handles[0]!.open({ latestSeq: 5n });
      await flushMicrotasks();

      sessionA.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 100,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 100,
      });
      await flushMicrotasks();

      // Open store on tabA so preSuspend snapshot is captured, then freeze tabA.
      await sessionA.cache.putRecords([
        {
          app: 'mail',
          entityType: 'thread',
          id: 't1',
          tier: 'core_metadata',
          data: { subject: 'Before freeze' },
        },
      ]);
      tabA.platform.firePageHide(true);
      await flushMicrotasks();

      // Tab B runs a cache-disabled wipe while Tab A is frozen (Tab A misses BroadcastChannel).
      await sessionB.clearDeviceCache({ disableCache: true, reason: 'user_disabled' });
      await flushMicrotasks();

      // Tab A resumes from bfcache -> reads persisted cacheDisabledGeneration (reason === undefined).
      tabA.platform.firePageShow(true);
      await flushMicrotasks(16);

      expect(sessionA.isStorageAllowed()).toBe(false);

      // Advancing ONLY prefsUpdatedAt is NOT enough (conservative admin_disabled fence!).
      sessionA.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 100,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 200,
      });
      expect(sessionA.isStorageAllowed()).toBe(false);

      // Advancing BOTH capsUpdatedAt AND prefsUpdatedAt un-fences Tab A.
      sessionA.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 200,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 200,
      });
      await flushMicrotasks();
      expect(sessionA.isStorageAllowed()).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it('supports two-host follower-initiated OFF -> ON toggle: awaits local wipe and un-fences both tabs without capsUpdatedAt advancing', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    try {
      const userID = 'usr_two_host_toggle';
      const tabLeader = env.createTab();
      const tabFollower = env.createTab();

      const leaderMemoryEvents: Array<{ clearMemoryDrafts: boolean }> = [];
      const followerMemoryEvents: Array<{ clearMemoryDrafts: boolean }> = [];
      tabLeader.host.registerStorageParticipant({
        clearMemory(_uid, opts) {
          leaderMemoryEvents.push({ clearMemoryDrafts: opts.clearMemoryDrafts });
        },
      });
      tabFollower.host.registerStorageParticipant({
        clearMemory(_uid, opts) {
          followerMemoryEvents.push({ clearMemoryDrafts: opts.clearMemoryDrafts });
        },
      });

      const sessionLeader = tabLeader.openSession({ userID, initialActiveApp: 'mail' });
      const sessionFollower = tabFollower.openSession({ userID, initialActiveApp: 'mail' });
      sessionLeader.start();
      await flushMicrotasks();
      sessionFollower.start();
      await flushMicrotasks();
      await vi.runOnlyPendingTimersAsync();

      tabLeader.stream.handles[0]!.open({ latestSeq: 20n });
      await flushMicrotasks();

      expect(sessionLeader.isLeader()).toBe(true);
      expect(sessionFollower.isLeader()).toBe(false);

      const initialPolicy = {
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 100,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 100,
      };
      sessionLeader.syncPolicy(initialPolicy);
      sessionFollower.syncPolicy(initialPolicy);
      await flushMicrotasks();

      // Seed cached record and in-memory query on leader.
      await sessionLeader.cache.putRecords([
        {
          app: 'mail',
          entityType: 'thread',
          id: 't1',
          tier: 'core_metadata',
          data: { subject: 'Cached' },
        },
      ]);
      tabLeader.queryClient.setQueryData(['mail', userID, 'folders'], [{ id: 'inbox' }]);
      expect(env.idb.getRawStoreEntries(`outpost-cache-v1-${userID}`, 'records')?.size).toBe(1);

      // Pause IDB writes to prove follower-initiated setUserCachePreference(false)
      // wipes locally AND awaits completion before resolving.
      const wipeGate = deferred<void>();
      env.idb.writeGate = wipeGate.promise;
      let offResolved = false;
      const offPromise = sessionFollower.setUserCachePreference(false).then(() => {
        offResolved = true;
      });
      await flushMicrotasks();

      expect(sessionFollower.isStorageAllowed()).toBe(false);
      expect(offResolved).toBe(false);

      // Release wipe gate -> follower wipe finishes & broadcasts cache.disabled_wipe(reason: 'user_disabled').
      env.idb.writeGate = null;
      wipeGate.resolve();
      await offPromise;
      await flushMicrotasks();

      expect(offResolved).toBe(true);
      expect(env.idb.getRawStoreEntries(`outpost-cache-v1-${userID}`, 'records')?.size).toBe(0);
      expect(sessionLeader.isStorageAllowed()).toBe(false);
      expect(sessionFollower.isStorageAllowed()).toBe(false);
      // In-memory note drafts preserved on both tabs during OFF toggle.
      expect(followerMemoryEvents.every((e) => e.clearMemoryDrafts === false)).toBe(true);
      expect(leaderMemoryEvents.every((e) => e.clearMemoryDrafts === false)).toBe(true);

      // Stale prefsUpdatedAt=100 keeps sibling leader fenced.
      sessionLeader.syncPolicy(initialPolicy);
      expect(sessionLeader.isStorageAllowed()).toBe(false);

      // User toggles back ON on follower (capabilities did NOT refetch: capsUpdatedAt stays 100!).
      // Also fire a concurrent syncPolicy with updated prefs while setUserCachePreference(true)
      // is in flight (mirroring Settings savePreferences updating the query) to ensure the
      // follow-up syncPolicy does not cancel the in-flight flush or warm-up restart.
      const leaderWarmupBefore = tabLeader.runtime.warmupStartCount;
      const leaderFlushBefore = tabLeader.runtime.flushQueryCacheCalls;
      const followerWarmupBefore = tabFollower.runtime.warmupStartCount;
      const followerFlushBefore = tabFollower.runtime.flushQueryCacheCalls;

      const reenableP = sessionFollower.setUserCachePreference(true);
      sessionFollower.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 100,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 200,
      });
      await reenableP;
      await flushMicrotasks();
      await vi.runOnlyPendingTimersAsync();

      expect(sessionFollower.isStorageAllowed()).toBe(true);
      expect(tabFollower.runtime.flushQueryCacheCalls).toBeGreaterThan(followerFlushBefore);
      expect(tabFollower.runtime.warmupStartCount).toBeGreaterThan(followerWarmupBefore);

      // Sibling leader receives refreshed preferences (prefsUpdatedAt=200) while capsUpdatedAt stays 100!
      sessionLeader.syncPolicy({
        isSharedDevice: false,
        capabilities: makeCaps(true),
        capsUpdatedAt: 100,
        preferences: makePrefs({ enabled: true, effective: true }),
        prefsUpdatedAt: 200,
      });
      await flushMicrotasks();
      await vi.runOnlyPendingTimersAsync();

      expect(sessionLeader.isStorageAllowed()).toBe(true);
      expect(tabLeader.runtime.flushQueryCacheCalls).toBeGreaterThan(leaderFlushBefore);
      expect(tabLeader.runtime.warmupStartCount).toBeGreaterThan(leaderWarmupBefore);
      // Flushed in-memory query snapshot is persisted into IDB by leader.
      expect(
        env.idb.getRawStoreEntries(`outpost-cache-v1-${userID}`, 'snapshots')?.size,
      ).toBeGreaterThan(0);
    } finally {
      env.cleanup();
    }
  });

  it('manual Clear browser cache on this device wipes IDB, disk + memory drafts, and shared keys without disabling caching or signing out', async () => {
    const env = createFakeMultiHostEnv();
    try {
      const userID = 'usr_manual_clear';
      const tabA = env.createTab();
      const tabB = env.createTab();
      const onEndA = vi.fn();
      const onEndB = vi.fn();
      const memA: Array<{ includeSharedKeys: boolean; clearMemoryDrafts: boolean }> = [];
      const memB: Array<{ includeSharedKeys: boolean; clearMemoryDrafts: boolean }> = [];
      const persA: Array<{ skipIfAbsent: boolean }> = [];

      tabA.host.registerStorageParticipant({
        clearMemory(_uid, opts) {
          memA.push(opts);
        },
        clearPersistent(_uid, opts) {
          persA.push(opts);
        },
      });
      tabB.host.registerStorageParticipant({
        clearMemory(_uid, opts) {
          memB.push(opts);
        },
      });

      const sessionA = tabA.openSession({ userID, onEndSession: onEndA });
      const sessionB = tabB.openSession({ userID, onEndSession: onEndB });
      sessionA.start();
      sessionB.start();
      await flushMicrotasks();
      tabA.stream.handles[0]!.open({ latestSeq: 1n });
      await flushMicrotasks();

      await sessionA.cache.putRecords([
        {
          app: 'contacts',
          entityType: 'contact',
          id: 'c1',
          tier: 'core_metadata',
          data: { name: 'Grace' },
        },
      ]);
      env.storage.setItem(`outpost.notes.last.${userID}`, '{"note":"1"}');
      env.storage.setItem('outpost.shell', '{"sidebarOpen":true}');

      await sessionA.clearDeviceCache({ disableCache: false });
      await flushMicrotasks();

      expect(env.idb.getRawStoreEntries(`outpost-cache-v1-${userID}`, 'records')?.size).toBe(0);
      expect(env.storage.getItem(`outpost.notes.last.${userID}`)).toBeNull();
      expect(env.storage.getItem('outpost.shell')).toBeNull();
      expect(memA).toContainEqual({ includeSharedKeys: true, clearMemoryDrafts: true });
      expect(memB).toContainEqual({ includeSharedKeys: true, clearMemoryDrafts: true });
      expect(persA).toContainEqual({ skipIfAbsent: true });
      expect(sessionA.isStorageAllowed()).toBe(true);
      expect(sessionB.isStorageAllowed()).toBe(true);
      expect(onEndA).not.toHaveBeenCalled();
      expect(onEndB).not.toHaveBeenCalled();
    } finally {
      env.cleanup();
    }
  });

  it('bridges active-store.ts cross-side registration and clearing with workspaceSessionHost', async () => {
    const fakeStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', fakeStorage);
    resetForTesting();

    const userID = 'usr_bridge_test';
    const hostParticipantCalls: Array<{
      hook: string;
      userID?: string;
      includeSharedKeys?: boolean;
      clearMemoryDrafts?: boolean;
    }> = [];
    const legacyLocalClearCalls: string[] = [];
    const legacyMemoryDraftCalls: string[] = [];
    let legacyCloserCalls = 0;

    const participant: StorageParticipant = {
      clearMemory(uid, opts) {
        hostParticipantCalls.push({
          hook: 'clearMemory',
          userID: uid,
          includeSharedKeys: opts.includeSharedKeys,
          clearMemoryDrafts: opts.clearMemoryDrafts,
        });
      },
      closeHandles() {
        hostParticipantCalls.push({ hook: 'closeHandles' });
      },
    };

    const unsubParticipant = workspaceSessionHost.registerStorageParticipant(participant);
    const unsubLegacyLocal = registerLocalStorageClearHook((uid) =>
      legacyLocalClearCalls.push(uid),
    );
    const unsubLegacyDraft = registerMemoryDraftClearHook((uid) =>
      legacyMemoryDraftCalls.push(uid),
    );
    const unsubLegacyCloser = registerExternalHandleCloser(() => {
      legacyCloserCalls += 1;
    });

    try {
      // 1. Legacy clearUserLocalStorage invokes host StorageParticipant with exact flags.
      fakeStorage.setItem(`outpost.notes.last.${userID}`, '1');
      fakeStorage.setItem('outpost.shell', '1');
      clearUserLocalStorage(userID, { includeSharedKeys: false, clearMemoryDrafts: false });

      expect(fakeStorage.getItem(`outpost.notes.last.${userID}`)).toBeNull();
      expect(fakeStorage.getItem('outpost.shell')).toBe('1');
      expect(hostParticipantCalls).toEqual([
        {
          hook: 'clearMemory',
          userID,
          includeSharedKeys: false,
          clearMemoryDrafts: false,
        },
      ]);
      expect(legacyLocalClearCalls).toEqual([userID]);
      expect(legacyMemoryDraftCalls).toEqual([]);

      // 2. Legacy clearUserLocalStorage with clearMemoryDrafts: true & includeSharedKeys: true.
      clearUserLocalStorage(userID, { includeSharedKeys: true, clearMemoryDrafts: true });
      expect(fakeStorage.getItem('outpost.shell')).toBeNull();
      expect(hostParticipantCalls[1]).toEqual({
        hook: 'clearMemory',
        userID,
        includeSharedKeys: true,
        clearMemoryDrafts: true,
      });
      expect(legacyMemoryDraftCalls).toEqual([userID]);

      // 3. Legacy closeExternalHandles invokes host StorageParticipant.closeHandles.
      closeExternalHandles();
      expect(hostParticipantCalls[2]).toEqual({ hook: 'closeHandles' });
      expect(legacyCloserCalls).toBe(1);

      // 4. Policy, store, role, and wipe trigger state share one live backing store.
      setBrowserCachePolicy(userID, false);
      expect(workspaceSessionHost.isPersistentBrowserStorageAllowed(userID)).toBe(false);
      clearBrowserCachePolicy(userID);
      expect(workspaceSessionHost.isPersistentBrowserStorageAllowed(userID)).toBe(true);

      const store = createUserCacheStore({
        userID,
        indexedDB: createFakeIndexedDB().factory,
      });
      bindActiveUserCacheStore(store);
      expect(getActiveUserCacheStore()).toBe(store);
      setSyncLeaderRole(userID, 'follower');
      expect(isSyncLeaderForUser(userID)).toBe(false);
      setSyncLeaderRole(userID, 'leader');
      expect(isSyncLeaderForUser(userID)).toBe(true);

      const wipeSpy = vi.fn(async () => {});
      const unsubTrigger = registerSessionWipeTrigger(userID, wipeSpy);
      expect(await workspaceSessionHost.terminateUser(userID, 'sign_out')).toBe(true);
      expect(wipeSpy).toHaveBeenCalledWith('sign_out');
      unsubTrigger();
      expect(await triggerRegisteredSessionWipe(userID, 'sign_out')).toBe(false);

      // 5. Session terminate on workspaceSessionHost invokes legacy hooks registered via active-store.ts.
      legacyLocalClearCalls.length = 0;
      legacyMemoryDraftCalls.length = 0;
      legacyCloserCalls = 0;
      const session = workspaceSessionHost.openSession({
        userID,
        transport: { queryClient: createFakeMultiHostEnv().createTab().queryClient },
      });
      await session.terminate('sign_out', { timeoutMs: 0 });
      expect(legacyLocalClearCalls).toEqual([userID]);
      expect(legacyMemoryDraftCalls).toEqual([userID]);
      expect(legacyCloserCalls).toBe(1);
      store.close();
    } finally {
      unsubParticipant();
      unsubLegacyLocal();
      unsubLegacyDraft();
      unsubLegacyCloser();
      resetForTesting();
    }
  });

  it('guards in-flight warmup cancellation, post-dispose disable wipes, and admin-to-user fence timestamp advancement', async () => {
    vi.useFakeTimers();

    // 1. Toggling OFF -> ON while loadWarmup() is still pending cancels the first load so only one scheduler runs.
    {
      const env = createFakeMultiHostEnv();
      try {
        const firstLoad = deferred<{
          createWarmupScheduler: (typeof import('../cache/warmup'))['createWarmupScheduler'];
        }>();
        const secondLoad = deferred<{
          createWarmupScheduler: (typeof import('../cache/warmup'))['createWarmupScheduler'];
        }>();
        let loadIndex = 0;
        let activeSchedulers = 0;
        let startedSchedulers = 0;
        const makeFakeScheduler = () => ({
          start() {
            startedSchedulers += 1;
            activeSchedulers += 1;
          },
          stop() {
            activeSchedulers -= 1;
          },
          notifyNavigation() {},
          enqueue() {},
          getStats() {
            return {
              running: true,
              activeApp: 'mail' as const,
              pendingCount: 0,
              inFlightTasks: 0,
              inFlightRequests: 0,
              completedCount: 0,
              skippedBodyCount: 0,
            };
          },
          whenIdle: async () => {},
        });

        const tab = env.createTab({
          loadWarmup: () => {
            loadIndex += 1;
            return loadIndex === 1 ? firstLoad.promise : secondLoad.promise;
          },
        });
        const session = tab.openSession({ userID: 'usr_warmup_race', initialActiveApp: 'mail' });
        session.start();
        await flushMicrotasks();
        await vi.runOnlyPendingTimersAsync();
        expect(loadIndex).toBe(1);

        // Toggle OFF then ON while first loadWarmup is still pending.
        await session.setUserCachePreference(false);
        await session.setUserCachePreference(true);
        await flushMicrotasks();
        await vi.runOnlyPendingTimersAsync();
        expect(loadIndex).toBe(2);

        // Resolve both loads: only the second scheduler may start!
        firstLoad.resolve({ createWarmupScheduler: makeFakeScheduler as never });
        secondLoad.resolve({ createWarmupScheduler: makeFakeScheduler as never });
        await flushMicrotasks();

        expect(startedSchedulers).toBe(1);
        expect(activeSchedulers).toBe(1);

        session.dispose();
        expect(activeSchedulers).toBe(0);
      } finally {
        env.cleanup();
      }
    }

    // 2. A disable wipe settling after dispose() must not re-lock signed-out storage policy.
    {
      const env = createFakeMultiHostEnv();
      try {
        const runtimeGate = deferred<Awaited<ReturnType<typeof tab.runtime.port.loadRuntime>>>();
        const tab = env.createTab({
          loadRuntime: () => runtimeGate.promise,
        });
        const session = tab.openSession({ userID: 'usr_dispose_wipe' });
        const wipeP = session.clearDeviceCache({ disableCache: true, reason: 'user_disabled' });
        session.dispose();
        expect(tab.host.isPersistentBrowserStorageAllowed()).toBe(true);

        runtimeGate.resolve(tab.runtime.module);
        await wipeP;
        expect(tab.host.isPersistentBrowserStorageAllowed()).toBe(true);
        expect(tab.host.isPersistentBrowserStorageAllowed('usr_dispose_wipe')).toBe(true);
      } finally {
        env.cleanup();
      }
    }

    // 3. Keeping a stronger admin_disabled fence still advances prefsUpdatedAt on a subsequent user disable.
    {
      const env = createFakeMultiHostEnv();
      try {
        const userID = 'usr_admin_then_user_fence';
        const tab = env.createTab();
        const session = tab.openSession({ userID, initialActiveApp: 'mail' });
        session.start();
        await flushMicrotasks();
        tab.stream.handles[0]!.open({ latestSeq: 1n });
        await flushMicrotasks();

        session.syncPolicy({
          isSharedDevice: false,
          capabilities: makeCaps(true),
          capsUpdatedAt: 100,
          preferences: makePrefs({ enabled: true, effective: true }),
          prefsUpdatedAt: 100,
        });
        await flushMicrotasks();

        // Admin disables at caps=100, prefs=100.
        tab.stream.handles[0]!.emit('browser_cache.invalidated', { reason: 'admin_disabled' });
        await flushMicrotasks();

        // Preferences advance to 150 (still fenced by admin_disabled since caps=100).
        session.syncPolicy({
          isSharedDevice: false,
          capabilities: makeCaps(true),
          capsUpdatedAt: 100,
          preferences: makePrefs({ enabled: true, effective: true }),
          prefsUpdatedAt: 150,
        });
        expect(session.isStorageAllowed()).toBe(false);

        // User also turns caching off at prefs=150 -> fence keeps admin_disabled AND advances prefs watermark to 150.
        await session.setUserCachePreference(false);

        // Capabilities refresh to 200 while prefs are still at 150 -> must stay fenced!
        session.syncPolicy({
          isSharedDevice: false,
          capabilities: makeCaps(true),
          capsUpdatedAt: 200,
          preferences: makePrefs({ enabled: true, effective: true }),
          prefsUpdatedAt: 150,
        });
        expect(session.isStorageAllowed()).toBe(false);

        // Once prefs advance past 150 (to 200) with caps=200 -> un-fences cleanly.
        session.syncPolicy({
          isSharedDevice: false,
          capabilities: makeCaps(true),
          capsUpdatedAt: 200,
          preferences: makePrefs({ enabled: true, effective: true }),
          prefsUpdatedAt: 200,
        });
        await flushMicrotasks();
        expect(session.isStorageAllowed()).toBe(true);
      } finally {
        env.cleanup();
      }
    }
  });
});
