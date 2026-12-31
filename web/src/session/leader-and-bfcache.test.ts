import { hashKey } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordQuerySeqValue } from '../api/query-seq';
import { createUserCacheStore } from '../cache/idb-store';
import { FakeIDBKeyRange } from '../cache/test-idb';
import type { UserCacheStore } from '../cache/types';
import { mailFoldersKey, type MailFolder } from '../mail/api';
import {
  clearNoteDrafts,
  closeNoteRecoveryHandles,
  noteDraftAccess,
  readNoteDraft,
  writeNoteDraft,
  type NoteDraft,
} from '../notes/note-recovery';
import { createWorkspaceEventDispatcher } from '../realtime/dispatcher';
import { createFakeBroadcastHub, createFakeLockManager } from '../realtime/test-sync-env';
import {
  createWorkspaceSessionHost,
  getWorkspaceSessionHostBridge,
  syncBroadcastChannelName,
  syncLeaderLockName,
} from './host';
import type { CacheRevision, SyncRole } from './ports';
import { createSessionRuntimeModule } from './runtime';
import {
  createFakeMultiHostEnv,
  createMemoryStorage,
  deferred,
  flushMicrotasks,
} from './test-helpers';

const MiB = 1024 * 1024;

describe('Suite 3: Multi-tab leader election, late-opening stores, session.cache facade, and bfcache safety', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('elects one leader per User via Web Locks + BroadcastChannel, blocks follower IDB writes, guards stale follower patches, and fails over on stop()', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const userID = 'usr_multi_tab';

    const tabA = env.createTab();
    const tabB = env.createTab();

    const initialFolders: MailFolder[] = [
      {
        id: 'inbox',
        account_id: 'acc_1',
        imap_name: 'INBOX',
        display_name: 'Inbox',
        delimiter: '/',
        selectable: true,
        detected_role: 'inbox',
        unread_count: 1,
        total_count: 5,
      } as MailFolder,
    ];
    tabA.queryClient.setQueryData(mailFoldersKey(userID), initialFolders);
    tabB.queryClient.setQueryData(mailFoldersKey(userID), initialFolders);

    const sessionA = tabA.openSession({ userID, initialActiveApp: 'mail' });
    const sessionB = tabB.openSession({ userID, initialActiveApp: 'mail' });

    sessionA.start();
    await flushMicrotasks(40);

    expect(sessionA.isLeader()).toBe(true);
    expect(sessionA.getRole()).toBe('leader');
    expect(env.locks.isHeld(syncLeaderLockName(userID))).toBe(true);
    expect(tabA.stream.handles).toHaveLength(1);
    tabA.stream.handles[0]!.open({ latestSeq: 50n });
    await flushMicrotasks(10);
    expect(sessionA.getConnectionStatus()).toBe('connected');

    // Second tab joins -> stays follower, opens 0 SSE, learns 'connected'.
    sessionB.start();
    await flushMicrotasks(40);
    expect(sessionB.isLeader()).toBe(false);
    expect(sessionB.getRole()).toBe('follower');
    expect(tabB.stream.handles).toHaveLength(0);
    expect(sessionB.getConnectionStatus()).toBe('connected');
    expect(env.locks.queuedCount(syncLeaderLockName(userID))).toBe(1);
    expect(env.hub.openCount(syncBroadcastChannelName(userID))).toBe(2);

    const storeA = getWorkspaceSessionHostBridge(tabA.host).getActiveStore()!;
    const storeB = getWorkspaceSessionHostBridge(tabB.host).getActiveStore()!;
    await storeA.flush();
    await storeB.flush();

    // Leader receives SSE mail.counts_updated -> both QueryClients update, ONLY leader writes IDB!
    const putsBeforeSSE = env.idb.putCount;
    tabA.stream.handles[0]!.emit(
      'mail.counts_updated',
      { folders: [{ folder_id: 'inbox', unread_count: 9, total_count: 12 }] },
      '51',
    );
    await storeA.flush();
    await storeB.flush();

    expect(
      tabA.queryClient.getQueryData<MailFolder[]>(mailFoldersKey(userID))?.[0]?.unread_count,
    ).toBe(9);
    expect(
      tabB.queryClient.getQueryData<MailFolder[]>(mailFoldersKey(userID))?.[0]?.unread_count,
    ).toBe(9);
    expect(env.idb.putCount - putsBeforeSSE).toBe(2); // Leader only (1 snapshot + 1 lru row).

    // Async refetch of a genuinely persistable key completing on follower writes 0 IDB puts!
    const followerPersistableKey = ['tasks', userID, 'columns'] as const;
    const putsBeforeFollowerFetch = env.idb.putCount;
    tabB.queryClient.setQueryData(followerPersistableKey, [{ id: 'col_from_follower' }]);
    await storeB.flush();
    expect(env.idb.putCount).toBe(putsBeforeFollowerFetch);
    expect(await storeB.getSnapshot(hashKey(followerPersistableKey))).toBeUndefined();

    // Control: the exact same persistable key shape written on the LEADER DOES persist to IDB!
    tabA.queryClient.setQueryData(followerPersistableKey, [{ id: 'col_from_leader' }]);
    await storeA.flush();
    expect((await storeA.getSnapshot(hashKey(followerPersistableKey)))?.data).toEqual([
      { id: 'col_from_leader' },
    ]);

    // Leader writes a surgical snapshot & broadcasts cache.patched via sync channel -> follower bypasses stale RAM & patches qcB without writing IDB!
    const tasksKey = ['tasks', userID, 'board'] as const;
    const tasksHash = hashKey(tasksKey);
    await storeA.putSnapshot({
      queryHash: tasksHash,
      queryKey: tasksKey,
      app: 'tasks',
      tier: 'core_metadata',
      data: { columns: [{ id: 'todo', count: 1 }] },
      dataUpdatedAt: 90_000,
      seq: 51n,
    });
    // Prime follower RAM mirror with older value.
    expect((await storeB.getSnapshot(tasksHash))?.data).toEqual({
      columns: [{ id: 'todo', count: 1 }],
    });

    await storeA.putSnapshot({
      queryHash: tasksHash,
      queryKey: tasksKey,
      app: 'tasks',
      tier: 'core_metadata',
      data: { columns: [{ id: 'todo', count: 3 }] },
      dataUpdatedAt: 99_000,
      seq: 52n,
    });
    const putsAfterLeaderSnap = env.idb.putCount;

    const leaderPatchCh = env.hub.createChannel(syncBroadcastChannelName(userID))!;
    cleanups.push(() => leaderPatchCh.close());
    leaderPatchCh.postMessage({
      type: 'cache.patched',
      tabID: tabA.host.getTabID(),
      patch: {
        app: 'tasks',
        queryHashes: [tasksHash],
        syncSeq: '52',
        kind: 'delta',
      },
    });
    await flushMicrotasks(30);
    await storeB.flush();

    expect(tabB.queryClient.getQueryData(tasksKey)).toEqual({
      columns: [{ id: 'todo', count: 3 }],
    });
    expect(env.idb.putCount).toBe(putsAfterLeaderSnap);

    // Stale follower patch (older seq / older dataUpdatedAt) must NOT overwrite fresher local/optimistic data!
    tabB.queryClient.setQueryData(
      tasksKey,
      { columns: [{ id: 'todo', count: 99 }] },
      { updatedAt: 120_000 },
    );
    recordQuerySeqValue(tabB.queryClient, tasksKey, 60n);
    leaderPatchCh.postMessage({
      type: 'cache.patched',
      tabID: tabA.host.getTabID(),
      patch: {
        app: 'tasks',
        queryHashes: [tasksHash],
        syncSeq: '52',
        kind: 'delta',
      },
    });
    await flushMicrotasks(30);
    expect(tabB.queryClient.getQueryData(tasksKey)).toEqual({
      columns: [{ id: 'todo', count: 99 }],
    });

    // Stopping leader transitions to 'suspended', notifies subscribers, and fails over lock to Tab B!
    const rolesAfterStop: SyncRole[] = [];
    const unsubA = sessionA.subscribe(() => rolesAfterStop.push(sessionA.getRole()));
    cleanups.push(unsubA);

    sessionA.stop();
    await flushMicrotasks(30);
    expect(sessionA.isLeader()).toBe(false);
    expect(sessionA.getRole()).toBe('suspended');
    expect(rolesAfterStop).toContain('suspended');
    expect(sessionB.isLeader()).toBe(true);
    expect(tabB.stream.handles).toHaveLength(1);
  });

  it('handles both late-opening store cases: SSE connecting before store opens runs postponed catch-up once, and late store unconditionally attaches terminal-wipe detection', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    // Case 1a: SSE opens while IDB open is still blocked on openGate -> postponed catch-up runs once when IDB opens.
    const userA = 'usr_late_open_gate';
    const seedStore = createUserCacheStore({
      userID: userA,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await seedStore.setSyncSeq(40n);
    await seedStore.flush();
    seedStore.close();

    const openGate = deferred<void>();
    env.idb.openGate = openGate.promise;

    const fetchSyncChanges = vi.fn(async ({ since }: { since: bigint }) => ({
      items: [
        {
          seq: 45n,
          pillar: 'notes',
          resource_type: 'note',
          resource_id: 'n1',
          op: 'upsert' as const,
        },
      ],
      latestSeq: 50n,
      hasMore: false,
      since,
    }));

    const tabA = env.createTab();
    const sessionA = tabA.openSession({
      userID: userA,
      initialActiveApp: 'mail',
      transport: { fetchSyncChanges },
    });
    sessionA.start();
    await flushMicrotasks(30);

    // Stage 2a SSE connects BEFORE IDB finishes opening!
    expect(tabA.stream.handles).toHaveLength(1);
    tabA.stream.handles[0]!.open({ latestSeq: 50n });
    await flushMicrotasks(20);
    expect(fetchSyncChanges).toHaveBeenCalledTimes(0);

    // Release IDB open -> postponed initial catch-up runs ONCE with since=40n!
    env.idb.openGate = null;
    openGate.resolve();
    await flushMicrotasks(60);

    expect(fetchSyncChanges).toHaveBeenCalledTimes(1);
    expect(fetchSyncChanges).toHaveBeenCalledWith(expect.objectContaining({ since: 40n }));
    const activeStoreA = getWorkspaceSessionHostBridge(tabA.host).getActiveStore()!;
    expect(await activeStoreA.getSyncSeq()).toBe(50n);

    // Case 1b + Case 2: Store is null when SSE connects (bound later via subscribeCacheStore) ->
    // postponed catch-up runs ONCE AND terminal-wipe detection attaches unconditionally to the late store!
    const userB = 'usr_late_bind_store';
    const seedB = createUserCacheStore({
      userID: userB,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await seedB.setSyncSeq(55n);
    await seedB.flush();
    seedB.close();

    let boundStore: UserCacheStore | null = null;
    const storeListeners = new Set<(s: UserCacheStore | null) => void>();
    const bindLateStore = (next: UserCacheStore | null) => {
      boundStore = next;
      for (const fn of [...storeListeners]) fn(next);
    };

    const fetchSyncChangesB = vi.fn(async () => ({
      items: [],
      latestSeq: 60n,
      hasMore: false,
    }));
    const onSessionEndedB = vi.fn();
    const roleEventsB: Array<SyncRole | null> = [];
    const tabB = env.createTab({ hub: createFakeBroadcastHub() });
    const dispB = createWorkspaceEventDispatcher({
      userID: userB,
      getTabID: () => tabB.host.getTabID(),
      queryClient: tabB.queryClient,
      connect: tabB.stream.connect,
      fetchSyncChanges: fetchSyncChangesB,
      locks: env.locks.manager,
      createBroadcastChannel: tabB.platform.port.createBroadcastChannel,
      windowTarget: null,
      documentTarget: null,
      getCacheStore: () => boundStore,
      subscribeCacheStore: (listener) => {
        storeListeners.add(listener);
        return () => storeListeners.delete(listener);
      },
      onRoleChange: (r) => roleEventsB.push(r),
      onSessionEnded: onSessionEndedB,
    });
    cleanups.push(() => dispB.stop());

    dispB.start();
    await flushMicrotasks(20);
    expect(roleEventsB).toContain('leader');
    tabB.stream.handles[0]!.open({ latestSeq: 60n });
    await flushMicrotasks(20);
    expect(fetchSyncChangesB).toHaveBeenCalledTimes(0);

    // Late store opens and binds AFTER SSE already opened!
    const lateStore = createUserCacheStore({
      userID: userB,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    cleanups.push(() => lateStore.close());
    await lateStore.open();
    bindLateStore(lateStore);
    await flushMicrotasks(40);

    // Postponed initial catch-up ran ONCE!
    expect(fetchSyncChangesB).toHaveBeenCalledTimes(1);
    expect(fetchSyncChangesB).toHaveBeenCalledWith(expect.objectContaining({ since: 55n }));

    // Re-notifying with the same store does NOT re-run catch-up a second time.
    bindLateStore(lateStore);
    await flushMicrotasks(20);
    expect(fetchSyncChangesB).toHaveBeenCalledTimes(1);

    // Sibling tab performs a terminal wipe on shared IndexedDB (without BroadcastChannel delivery to dispB).
    const siblingStore = createUserCacheStore({
      userID: userB,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await siblingStore.wipe({ terminal: true });
    siblingStore.close();

    // Next read on lateStore detects terminal_wipe_generation > baseline -> unconditionally terminates dispB!
    await lateStore.readAppHydrationBundle('mail');
    await flushMicrotasks(20);
    expect(onSessionEndedB).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'sibling_wipe', fromSiblingTab: true }),
    );

    // Case 2b: Late-opening store attached via host.subscribeCacheStore on a real WorkspaceSession
    // unconditionally receives terminal-wipe detection!
    const userSessionLate = 'usr_session_late_wipe';
    const tabSessionLate = env.createTab({ hub: createFakeBroadcastHub() });
    const onEndSessionLate = vi.fn();
    const sessionLate = tabSessionLate.openSession({
      userID: userSessionLate,
      initialActiveApp: 'mail',
      onEndSession: onEndSessionLate,
    });
    sessionLate.start();
    await flushMicrotasks(40);
    tabSessionLate.stream.handles[0]!.open({ latestSeq: 1n });
    await flushMicrotasks(10);

    // Bind a replacement store after dispatcher started -> exercises host.ts's subscribeCacheStore wiring!
    const replacementStore = createUserCacheStore({
      userID: userSessionLate,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    cleanups.push(() => replacementStore.close());
    await replacementStore.open();
    getWorkspaceSessionHostBridge(tabSessionLate.host).bindActiveStore(replacementStore);
    await flushMicrotasks(10);

    const siblingSessionStore = createUserCacheStore({
      userID: userSessionLate,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await siblingSessionStore.wipe({ terminal: true });
    siblingSessionStore.close();

    await replacementStore.readAppHydrationBundle('mail');
    await flushMicrotasks(30);
    expect(onEndSessionLate).toHaveBeenCalledTimes(1);
    expect(sessionLate.getConnectionStatus()).toBe('closed');
  });

  it('enforces session.cache leader-only putRecords/deleteRecords, all-non-disabled-tab evictSnapshot/evictSnapshots, and getRevision()/listRecords()/listSnapshots() memoization', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const userID = 'usr_cache_facade';

    const tabLeader = env.createTab();
    const tabFollower = env.createTab();
    const leader = tabLeader.openSession({ userID, initialActiveApp: 'mail' });
    const follower = tabFollower.openSession({ userID, initialActiveApp: 'mail' });

    leader.start();
    await flushMicrotasks(40);
    tabLeader.stream.handles[0]!.open({ latestSeq: 10n });
    follower.start();
    await flushMicrotasks(40);

    expect(leader.isLeader()).toBe(true);
    expect(follower.isLeader()).toBe(false);

    // 1. putRecords is leader-only: follower call is a no-op; leader call persists.
    await follower.cache.putRecords([
      {
        app: 'calendar',
        entityType: 'event',
        id: 'evt_follower_ignored',
        tier: 'core_metadata',
        data: { title: 'Should not write' },
      },
    ]);
    expect(await leader.cache.listRecords('calendar', 'event')).toEqual([]);

    await leader.cache.putRecords([
      {
        app: 'calendar',
        entityType: 'event',
        id: 'evt_1',
        tier: 'core_metadata',
        data: { title: 'Standup' },
      },
      {
        app: 'tasks',
        entityType: 'task',
        id: 'tsk_1',
        tier: 'core_metadata',
        data: { title: 'Ship 1672' },
      },
    ]);
    expect(await leader.cache.listRecords('calendar', 'event')).toHaveLength(1);
    expect(await follower.cache.listRecords('tasks', 'task')).toHaveLength(1);

    // 2. deleteRecords is leader-only: follower call is a no-op; leader call deletes.
    await follower.cache.deleteRecords([{ app: 'tasks', entityType: 'task', id: 'tsk_1' }]);
    expect(await leader.cache.listRecords('tasks', 'task')).toHaveLength(1);

    await leader.cache.deleteRecords([{ app: 'tasks', entityType: 'task', id: 'tsk_1' }]);
    expect(await leader.cache.listRecords('tasks', 'task')).toEqual([]);

    // 3. evictSnapshot and evictSnapshots work on ALL non-disabled tabs (including followers!).
    const leaderStore = getWorkspaceSessionHostBridge(tabLeader.host).getActiveStore()!;
    const noteKey = ['notes', userID, 'note', 'note_1'] as const;
    const mailView1Key = ['mail', userID, 'views', 'v1'] as const;
    const mailView2Key = ['mail', userID, 'views', 'v2'] as const;
    const mailFolders = ['mail', userID, 'folders'] as const;

    await leaderStore.putSnapshot({
      queryHash: hashKey(noteKey),
      queryKey: noteKey,
      app: 'notes',
      tier: 'core_metadata',
      data: { id: 'note_1', content: 'old' },
      dataUpdatedAt: 1000,
    });
    await leaderStore.putSnapshot({
      queryHash: hashKey(mailView1Key),
      queryKey: mailView1Key,
      app: 'mail',
      tier: 'core_metadata',
      data: { items: [1] },
      dataUpdatedAt: 1000,
    });
    await leaderStore.putSnapshot({
      queryHash: hashKey(mailView2Key),
      queryKey: mailView2Key,
      app: 'mail',
      tier: 'core_metadata',
      data: { items: [2] },
      dataUpdatedAt: 1000,
    });
    await leaderStore.putSnapshot({
      queryHash: hashKey(mailFolders),
      queryKey: mailFolders,
      app: 'mail',
      tier: 'core_metadata',
      data: [{ id: 'inbox' }],
      dataUpdatedAt: 1000,
    });
    await leaderStore.flush();

    await follower.cache.evictSnapshot(noteKey);
    expect(await leader.cache.listSnapshots('notes')).toEqual([]);

    await follower.cache.evictSnapshots('mail', [['mail', userID, 'views']]);
    const remainingMailSnaps = await leader.cache.listSnapshots('mail');
    expect(remainingMailSnaps.map((s) => s.queryKey)).toEqual([mailFolders]);

    // 4. getRevision() memoization: stable across unchanged reads, changes on writes / syncSeq / wipe / new session.
    const rev1: CacheRevision | null = await leader.cache.getRevision();
    const rev2: CacheRevision | null = await leader.cache.getRevision();
    expect(rev1).not.toBeNull();
    expect(rev2).toEqual(rev1);
    expect(rev2?.sessionToken).toBe(rev1?.sessionToken);

    await leader.cache.putRecords([
      {
        app: 'calendar',
        entityType: 'event',
        id: 'evt_2',
        tier: 'core_metadata',
        data: { title: 'Review' },
      },
    ]);
    const revAfterWrite = await leader.cache.getRevision();
    expect(revAfterWrite?.entryCount).toBeGreaterThan(rev1!.entryCount);
    expect(revAfterWrite?.totalBytes).toBeGreaterThan(rev1!.totalBytes);

    await leaderStore.setSyncSeq(99n);
    const revAfterSeq = await leader.cache.getRevision();
    expect(revAfterSeq?.syncSeq).toBe(99n);

    await leader.clearDeviceCache({ disableCache: false });
    const revAfterWipe = await leader.cache.getRevision();
    expect(revAfterWipe?.generation).toBeGreaterThan(revAfterSeq!.generation);

    // 5. Disabled cache turns every read/write/eviction into a clean no-op / null / [].
    await leader.setUserCachePreference(false);
    expect(await leader.cache.getRevision()).toBeNull();
    expect(await leader.cache.listRecords('calendar')).toEqual([]);
    expect(await leader.cache.listSnapshots()).toEqual([]);
    await leader.cache.putRecords([
      {
        app: 'calendar',
        entityType: 'event',
        id: 'evt_blocked',
        tier: 'core_metadata',
        data: { title: 'Blocked' },
      },
    ]);
    await leader.cache.evictSnapshot(mailFolders);
    expect(await leader.cache.listRecords('calendar')).toEqual([]);

    // Opening a new session yields a distinct sessionToken symbol for cache memoization invalidation.
    const tabFresh = env.createTab();
    const freshSession = tabFresh.openSession({
      userID: 'usr_fresh_token',
      initialActiveApp: 'mail',
    });
    freshSession.start();
    await flushMicrotasks(40);
    const revFresh = await freshSession.cache.getRevision();
    expect(revFresh).not.toBeNull();
    expect(revFresh?.sessionToken).not.toBe(rev1?.sessionToken);

    // 6. Evictions & deletions on a brand-new unopened store succeed even after a prior wipe (disk generation >= 1).
    const userAfterWipe = 'usr_unopened_after_wipe';
    const priorStore = createUserCacheStore({
      userID: userAfterWipe,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    await priorStore.wipe({ terminal: false }); // Disk generation is now >= 1.
    const staleNoteKey = ['notes', userAfterWipe, 'note', 'n_stale'] as const;
    const staleViewKey = ['mail', userAfterWipe, 'views', 'v_stale'] as const;
    await priorStore.putSnapshot({
      queryHash: hashKey(staleNoteKey),
      queryKey: staleNoteKey,
      app: 'notes',
      tier: 'core_metadata',
      data: { id: 'n_stale' },
      dataUpdatedAt: 1000,
    });
    await priorStore.putSnapshot({
      queryHash: hashKey(staleViewKey),
      queryKey: staleViewKey,
      app: 'mail',
      tier: 'core_metadata',
      data: { items: [] },
      dataUpdatedAt: 1000,
    });
    await priorStore.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: 't_stale',
      tier: 'core_metadata',
      data: { title: 'Stale' },
    });
    await priorStore.flush();
    priorStore.close();

    // Fresh leader & follower sessions whose stores have NOT opened IndexedDB yet (memory gen === 0, disk gen >= 1).
    const unopenedLeaderTab = env.createTab();
    const unopenedFollowerTab = env.createTab();
    const unopenedLeaderStore = createUserCacheStore({
      userID: userAfterWipe,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const unopenedFollowerStore = createUserCacheStore({
      userID: userAfterWipe,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    cleanups.push(
      () => unopenedLeaderStore.close(),
      () => unopenedFollowerStore.close(),
    );
    expect(unopenedLeaderStore.getGeneration()).toBe(0);
    expect(unopenedFollowerStore.getGeneration()).toBe(0);
    getWorkspaceSessionHostBridge(unopenedLeaderTab.host).bindActiveStore(unopenedLeaderStore);
    getWorkspaceSessionHostBridge(unopenedLeaderTab.host).setSyncLeaderRole(
      userAfterWipe,
      'leader',
    );
    getWorkspaceSessionHostBridge(unopenedFollowerTab.host).bindActiveStore(unopenedFollowerStore);
    getWorkspaceSessionHostBridge(unopenedFollowerTab.host).setSyncLeaderRole(
      userAfterWipe,
      'follower',
    );
    const unopenedLeader = unopenedLeaderTab.openSession({ userID: userAfterWipe });
    const unopenedFollower = unopenedFollowerTab.openSession({ userID: userAfterWipe });

    await unopenedFollower.cache.evictSnapshot(staleNoteKey);
    await unopenedFollower.cache.evictSnapshots('mail', [['mail', userAfterWipe, 'views']]);
    await unopenedLeader.cache.deleteRecords([{ app: 'tasks', entityType: 'task', id: 't_stale' }]);

    expect(await unopenedLeader.cache.listSnapshots('notes')).toEqual([]);
    expect(await unopenedLeader.cache.listSnapshots('mail')).toEqual([]);
    expect(await unopenedLeader.cache.listRecords('tasks', 'task')).toEqual([]);

    // 7. Manual cache clear during putRecords/deleteRecords open microtask aborts stale write via generation guard.
    const userRace = 'usr_put_clear_race';
    const raceTab = env.createTab();
    const raceStore = createUserCacheStore({
      userID: userRace,
      indexedDB: env.idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    cleanups.push(() => raceStore.close());
    await raceStore.open();
    getWorkspaceSessionHostBridge(raceTab.host).bindActiveStore(raceStore);
    getWorkspaceSessionHostBridge(raceTab.host).setSyncLeaderRole(userRace, 'leader');
    const raceSession = raceTab.openSession({ userID: userRace });

    // Close handle so next open() yields across openGate while generationSynced is already true.
    raceStore.close();
    const openGate = deferred<void>();
    env.idb.openGate = openGate.promise;
    const putP = raceSession.cache.putRecords([
      {
        app: 'calendar',
        entityType: 'event',
        id: 'evt_stale_during_clear',
        tier: 'core_metadata',
        data: { title: 'Stale' },
      },
    ]);
    // Release openGate and trigger a non-terminal wipe before putP resumes after open().
    env.idb.openGate = null;
    const wipeP = raceStore.wipe({ terminal: false });
    openGate.resolve();
    await Promise.all([putP, wipeP]);
    expect(await raceStore.listRecords('calendar', 'event')).toEqual([]);

    // Same generation guard for deleteRecords: a manual clear during open() aborts the stale delete
    // so a post-clear fresh record with the same key is not deleted!
    await raceStore.putRecord({
      app: 'tasks',
      entityType: 'task',
      id: 'tsk_race_del',
      tier: 'core_metadata',
      data: { title: 'Pre-clear' },
    });
    raceStore.close();
    const delOpenGate = deferred<void>();
    env.idb.openGate = delOpenGate.promise;
    const delP = raceSession.cache.deleteRecords([
      { app: 'tasks', entityType: 'task', id: 'tsk_race_del' },
    ]);
    env.idb.openGate = null;
    const delWipeP = raceStore.wipe({ terminal: false });
    const postClearPutP = delWipeP.then(() =>
      raceStore.putRecord({
        app: 'tasks',
        entityType: 'task',
        id: 'tsk_race_del',
        tier: 'core_metadata',
        data: { title: 'Post-clear fresh' },
      }),
    );
    delOpenGate.resolve();
    await Promise.all([delP, postClearPutP]);
    expect(await raceStore.getRecord('tasks', 'task', 'tsk_race_del')).toMatchObject({
      data: { title: 'Post-clear fresh' },
    });
  });

  it('isolates leader election per User and falls back cleanly to local leader when Web Locks are unavailable', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const tabAlpha = env.createTab();
    const tabBeta = env.createTab();
    const sessionAlpha = tabAlpha.openSession({ userID: 'usr_alpha', initialActiveApp: 'mail' });
    const sessionBeta = tabBeta.openSession({ userID: 'usr_beta', initialActiveApp: 'mail' });

    sessionAlpha.start();
    sessionBeta.start();
    await flushMicrotasks(40);

    expect(sessionAlpha.isLeader()).toBe(true);
    expect(sessionBeta.isLeader()).toBe(true);
    expect(tabAlpha.stream.handles).toHaveLength(1);
    expect(tabBeta.stream.handles).toHaveLength(1);

    // Fallback when navigator.locks is null (e.g. non-secure HTTP context): runs directly as local leader.
    const tabNoLocks = env.createTab({ locks: null });
    const sessionNoLocks = tabNoLocks.openSession({
      userID: 'usr_plain_http',
      initialActiveApp: 'mail',
    });
    sessionNoLocks.start();
    await flushMicrotasks(40);

    expect(sessionNoLocks.isLeader()).toBe(true);
    expect(sessionNoLocks.getRole()).toBe('leader');
    expect(tabNoLocks.stream.handles).toHaveLength(1);
  });

  it('tears down locks, SSE, IDB, and participant handles on freeze/pagehide with follower failover and validates persisted generations on resume/pageshow', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const userID = 'usr_bfcache_failover';

    const tabA = env.createTab();
    const tabB = env.createTab();
    const tabC = env.createTab();

    const closeHandlesA = vi.fn();
    const closeHandlesB = vi.fn();
    const closeHandlesC = vi.fn();
    tabA.host.registerStorageParticipant({ closeHandles: closeHandlesA });
    tabB.host.registerStorageParticipant({ closeHandles: closeHandlesB });
    tabC.host.registerStorageParticipant({ closeHandles: closeHandlesC });

    const onEndA = vi.fn();
    const sessionA = tabA.openSession({ userID, initialActiveApp: 'mail', onEndSession: onEndA });
    const sessionB = tabB.openSession({ userID, initialActiveApp: 'mail' });
    const sessionC = tabC.openSession({ userID, initialActiveApp: 'mail' });

    const statusesB: string[] = [];
    const roleSnapshotsA: Array<{ role: SyncRole; isLeader: boolean }> = [];
    const roleSnapshotsB: Array<{ role: SyncRole; isLeader: boolean }> = [];
    cleanups.push(
      sessionA.subscribe(() =>
        roleSnapshotsA.push({ role: sessionA.getRole(), isLeader: sessionA.isLeader() }),
      ),
      sessionB.subscribe(() => {
        statusesB.push(sessionB.getConnectionStatus());
        roleSnapshotsB.push({ role: sessionB.getRole(), isLeader: sessionB.isLeader() });
      }),
    );

    sessionA.start();
    await flushMicrotasks(40);
    tabA.stream.handles[0]!.open({ latestSeq: 100n });
    await flushMicrotasks(10);

    sessionB.start();
    sessionC.start();
    await flushMicrotasks(40);

    // Exact bfcache-safe lifecycle listener set (strictly no `unload` or `beforeunload`!).
    expect([...new Set(tabA.platform.registeredLifecycleTypes())].sort()).toEqual([
      'freeze',
      'pagehide',
      'pageshow',
      'resume',
      'visibilitychange',
    ]);

    const storeA = getWorkspaceSessionHostBridge(tabA.host).getActiveStore()!;
    const storeB = getWorkspaceSessionHostBridge(tabB.host).getActiveStore()!;
    const storeC = getWorkspaceSessionHostBridge(tabC.host).getActiveStore()!;
    await Promise.all([storeA.open(), storeB.open(), storeC.open()]);
    const closeSpyA = vi.spyOn(storeA, 'close');
    const closeSpyB = vi.spyOn(storeB, 'close');
    const closeSpyC = vi.spyOn(storeC, 'close');

    // Leader emits event id=104 (mirrored to followers B and C).
    tabA.stream.handles[0]!.emit('item.changed', { pillar: 'notes' }, '104');
    await flushMicrotasks(10);

    // Follower C freezes -> aborts queued lock, closes IDB & participant handles.
    tabC.platform.fireFreeze();
    await flushMicrotasks(20);
    expect(closeSpyC).toHaveBeenCalledTimes(1);
    expect(closeHandlesC).toHaveBeenCalledTimes(1);
    expect(sessionC.getRole()).toBe('suspended');
    expect(env.locks.queuedCount(syncLeaderLockName(userID))).toBe(1);

    // Leader A freezes -> aborts SSE, closes IDB & participant handles, releases lock -> Tab B promotes!
    const staleKeyA = ['contacts', userID, 'list'] as const;
    tabA.queryClient.setQueryData(staleKeyA, ['stale-a']);
    recordQuerySeqValue(tabA.queryClient, staleKeyA, 104n);
    const invalidateSpyA = vi.spyOn(tabA.queryClient, 'invalidateQueries');

    tabA.platform.fireFreeze();
    await flushMicrotasks(40);
    expect(tabA.stream.handles[0]!.connection.signal.aborted).toBe(true);
    expect(closeSpyA).toHaveBeenCalledTimes(1);
    expect(closeHandlesA).toHaveBeenCalledTimes(1);
    expect(sessionA.getRole()).toBe('suspended');
    expect(sessionB.isLeader()).toBe(true);
    expect(statusesB[statusesB.length - 1]).toBe('reconnecting');
    expect(tabB.stream.handles).toHaveLength(1);
    expect(tabB.stream.handles[0]!.connection.lastEventID).toBe('104');

    tabB.stream.handles[0]!.open({ latestSeq: 105n });
    tabB.stream.handles[0]!.emit('item.changed', { pillar: 'mail' }, '106');
    await flushMicrotasks(10);

    // Tab A resumes as follower -> sees event ID advanced from 104 -> 106 and runs follower reconnect catch-up!
    invalidateSpyA.mockClear();
    tabA.platform.fireResume();
    await flushMicrotasks(40);
    expect(sessionA.getRole()).toBe('follower');
    expect(onEndA).not.toHaveBeenCalled();
    expect(invalidateSpyA).toHaveBeenCalledWith(expect.objectContaining({ queryKey: staleKeyA }));

    // Leader B enters bfcache (pagehide persisted=true) -> Tab A promotes seamlessly with Last-Event-ID=106!
    tabB.platform.firePageHide(true);
    await flushMicrotasks(40);
    expect(tabB.stream.handles[0]!.connection.signal.aborted).toBe(true);
    expect(closeSpyB).toHaveBeenCalledTimes(1);
    expect(closeHandlesB).toHaveBeenCalledTimes(1);
    expect(sessionB.getRole()).toBe('suspended');
    expect(sessionA.isLeader()).toBe(true);
    expect(tabA.stream.handles).toHaveLength(2);
    expect(tabA.stream.handles[1]!.connection.lastEventID).toBe('106');

    // When Leader A also hits pagehide, ZERO locks and ZERO BroadcastChannels remain open!
    tabA.platform.firePageHide(false);
    await flushMicrotasks(20);
    expect(env.locks.totalHeldCount()).toBe(0);
    expect(env.hub.openCount()).toBe(0);

    // Tab B wakes from bfcache (pageshow persisted=true) -> becomes leader cleanly!
    tabB.platform.firePageShow(true);
    await flushMicrotasks(40);
    expect(sessionB.isLeader()).toBe(true);
    expect(tabB.stream.handles).toHaveLength(2);
    tabB.stream.handles[1]!.open({ latestSeq: 107n });
    await flushMicrotasks(10);

    // Generation check 1: Tab A freezes (misses broadcast) while Tab B runs cache-disabled wipe ->
    // Tab A resumes, reads persisted cache_disabled_generation > preSuspend, and disables storage WITHOUT signing out!
    tabA.platform.firePageShow(true);
    await flushMicrotasks(40);
    await storeA.open();
    tabA.platform.fireFreeze();
    await flushMicrotasks(20);

    await sessionB.clearDeviceCache({ disableCache: true, reason: 'admin_disabled' });
    await flushMicrotasks(20);

    tabA.platform.fireResume();
    await flushMicrotasks(40);
    expect(sessionA.isStorageAllowed()).toBe(false);
    expect(onEndA).not.toHaveBeenCalled();

    // Generation check 2: Re-enable Tab A, enter bfcache, then Tab B runs terminal wipe ->
    // Tab A wakes via pageshow, detects terminal_wipe_generation > preSuspend, and ends session!
    storeA.setDisabled(false);
    await storeA.open();
    tabA.platform.firePageHide(true);
    await flushMicrotasks(20);

    await sessionB.terminate('sign_out');
    await flushMicrotasks(20);

    tabA.platform.firePageShow(true);
    await flushMicrotasks(50);
    expect(onEndA).toHaveBeenCalledTimes(1);

    // Generation check 3: Historical terminal_wipe_generation=1 from a prior login does NOT falsely sign out
    // a fresh session that freezes/resumes before its store ever opens IDB!
    const userHist = 'usr_bfcache_historical';
    const histStore = createUserCacheStore({ userID: userHist, indexedDB: env.idb.factory });
    await histStore.wipe({ terminal: true });
    histStore.close();

    const openGateHist = deferred<void>();
    env.idb.openGate = openGateHist.promise;
    const tabHist = env.createTab();
    const onEndHist = vi.fn();
    const sessionHist = tabHist.openSession({
      userID: userHist,
      initialActiveApp: 'mail',
      onEndSession: onEndHist,
    });
    sessionHist.start();
    await flushMicrotasks(30);
    tabHist.stream.handles[0]!.open({ latestSeq: 1n });
    await flushMicrotasks(10);

    tabHist.platform.fireFreeze();
    tabHist.platform.fireResume();
    await flushMicrotasks(30);
    expect(onEndHist).not.toHaveBeenCalled();
    expect(sessionHist.isLeader()).toBe(true);

    // Every subscriber notification on both tabs saw consistent isLeader() matching role (no stale useIsSyncLeader!).
    for (const snap of [...roleSnapshotsA, ...roleSnapshotsB]) {
      expect(snap.isLeader).toBe(snap.role === 'leader');
    }
    expect(roleSnapshotsA).toContainEqual({ role: 'suspended', isLeader: false });
    expect(roleSnapshotsB).toContainEqual({ role: 'leader', isLeader: true });

    env.idb.openGate = null;
    openGateHist.resolve();
  });

  it('starts the real warm-up scheduler automatically on leader failover without navigation and stops it on freeze', async () => {
    vi.useFakeTimers();
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());
    const userID = 'usr_warmup_failover';

    const warmRunsA: string[] = [];
    const warmRunsB: string[] = [];
    let abortedWhileLeaderB = false;
    const warmTaskStartedB = deferred<void>();
    const warmTaskBlockB = deferred<void>();

    const tabA = env.createTab();
    const tabB = env.createTab();
    const hostA = createWorkspaceSessionHost({
      platform: tabA.platform.port,
      runtimeEngine: { loadRuntime: async () => createSessionRuntimeModule() },
    });
    const hostB = createWorkspaceSessionHost({
      platform: tabB.platform.port,
      runtimeEngine: { loadRuntime: async () => createSessionRuntimeModule() },
    });
    cleanups.push(
      () => hostA.resetForTesting(),
      () => hostB.resetForTesting(),
    );

    const sessionA = hostA.openSession({
      userID,
      initialActiveApp: 'mail',
      transport: {
        queryClient: tabA.queryClient,
        connectEvents: tabA.stream.connect,
        createWarmupTasks: () => [
          {
            id: 'task-a',
            app: 'mail',
            kind: 'metadata',
            order: 0,
            run: async () => {
              warmRunsA.push('ran');
            },
          },
        ],
      },
    });
    const sessionB = hostB.openSession({
      userID,
      initialActiveApp: 'mail',
      transport: {
        queryClient: tabB.queryClient,
        connectEvents: tabB.stream.connect,
        createWarmupTasks: () => [
          {
            id: 'task-b',
            app: 'mail',
            kind: 'metadata',
            order: 0,
            run: async (ctx) => {
              warmRunsB.push('ran');
              ctx.signal.addEventListener('abort', () => {
                abortedWhileLeaderB = true;
              });
              warmTaskStartedB.resolve();
              await warmTaskBlockB.promise;
            },
          },
        ],
      },
    });

    sessionA.start();
    await flushMicrotasks(40);
    tabA.stream.handles[0]!.open({ latestSeq: 1n });
    sessionB.start();
    await flushMicrotasks(40);
    // Advance rAF + idle callback timers so BOTH tabs' real warm-up schedulers are running.
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks(40);

    expect(sessionA.isLeader()).toBe(true);
    expect(sessionB.isLeader()).toBe(false);
    expect(warmRunsA).toEqual(['ran']);
    expect(warmRunsB).toEqual([]);

    // Tab A freezes -> Tab B promotes to leader WITHOUT any navigation -> Tab B's warm-up scheduler runs immediately!
    tabA.platform.fireFreeze();
    await flushMicrotasks(40);
    await vi.advanceTimersByTimeAsync(50);
    await warmTaskStartedB.promise;

    expect(sessionB.isLeader()).toBe(true);
    expect(warmRunsB).toEqual(['ran']);

    // Tab B freezes -> its warm-up scheduler immediately observes isLeader() === false and aborts in-flight work!
    tabB.platform.fireFreeze();
    await flushMicrotasks(20);
    expect(abortedWhileLeaderB).toBe(true);
    warmTaskBlockB.resolve();
  });

  it('releases note-recovery tab Web Lock on freeze via StorageParticipant and reclaims a fresh non-colliding lock after resume', async () => {
    const env = createFakeMultiHostEnv();
    cleanups.push(() => env.cleanup());

    const locks = createFakeLockManager();
    const sessionStore = createMemoryStorage();

    const prevIDB = globalThis.indexedDB;
    const prevKeyRange = globalThis.IDBKeyRange;
    const prevSessionStorage = globalThis.sessionStorage;
    const prevNavLocks = navigator.locks;

    Object.defineProperty(globalThis, 'indexedDB', { value: env.idb.factory, configurable: true });
    Object.defineProperty(globalThis, 'IDBKeyRange', {
      value: FakeIDBKeyRange,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: sessionStore,
      configurable: true,
    });
    Object.defineProperty(navigator, 'locks', { value: locks.manager, configurable: true });

    const userID = 'usr_note_recovery_reclaim';
    cleanups.push(() => {
      closeNoteRecoveryHandles();
      Object.defineProperty(globalThis, 'indexedDB', { value: prevIDB, configurable: true });
      Object.defineProperty(globalThis, 'IDBKeyRange', { value: prevKeyRange, configurable: true });
      Object.defineProperty(globalThis, 'sessionStorage', {
        value: prevSessionStorage,
        configurable: true,
      });
      Object.defineProperty(navigator, 'locks', { value: prevNavLocks, configurable: true });
    });

    closeNoteRecoveryHandles();

    const tab = env.createTab({ locks });
    tab.host.registerStorageParticipant({
      closeHandles: closeNoteRecoveryHandles,
    });
    const session = tab.openSession({ userID, initialActiveApp: 'notes' });
    session.start();
    await flushMicrotasks(40);
    tab.stream.handles[0]!.open({ latestSeq: 1n });
    await flushMicrotasks(10);

    const access = await noteDraftAccess(userID, 'note_resume_1');
    const originalTabID = access.key[2]!;
    expect(locks.isHeld(`outpost:note-draft-tab:${originalTabID}`)).toBe(true);

    // Freeze invokes StorageParticipant.closeHandles() -> releases note-recovery tab lock!
    tab.platform.fireFreeze();
    await flushMicrotasks(20);
    expect(locks.isHeld(`outpost:note-draft-tab:${originalTabID}`)).toBe(false);

    // Duplicated tab claims the old tab ID lock while this tab is frozen.
    let releaseDupLock!: () => void;
    void locks.manager.request(
      `outpost:note-draft-tab:${originalTabID}`,
      { mode: 'exclusive' },
      () =>
        new Promise<void>((resolve) => {
          releaseDupLock = resolve;
        }),
    );
    cleanups.push(() => releaseDupLock?.());
    await flushMicrotasks(10);
    expect(locks.isHeld(`outpost:note-draft-tab:${originalTabID}`)).toBe(true);

    // Resume tab -> editor writes draft -> lazily reclaims a fresh non-colliding tab lock & key!
    tab.platform.fireResume();
    await flushMicrotasks(30);

    await writeNoteDraft(access, {
      base: { id: 'note_resume_1', title: 'Resume', content: '', etag: 'e1' } as NoteDraft['base'],
      content: 'Saved safely after resume',
      conflicted: false,
    });

    expect(access.key[2]).not.toBe(originalTabID);
    expect(locks.isHeld(`outpost:note-draft-tab:${access.key[2]}`)).toBe(true);
    expect((await readNoteDraft(access))?.content).toBe('Saved safely after resume');

    await clearNoteDrafts(userID);
    closeNoteRecoveryHandles();
  });
});
