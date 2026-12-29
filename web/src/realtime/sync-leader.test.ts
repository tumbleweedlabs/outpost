import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashKey, QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordQuerySeqValue } from '../api/query-seq';
import { setSyncLeaderRole } from '../cache/active-store';
import { createUserCacheStore } from '../cache/idb-store';
import { attachQueryPersistence } from '../cache/query-persistence';
import { syncBroadcastChannelName, syncLeaderLockName } from '../cache/terminal-wipe';
import { createFakeIndexedDB } from '../cache/test-idb';
import { mailFoldersKey, type MailFolder } from '../mail/api';
import { createWorkspaceEventDispatcher } from './dispatcher';
import type { ConnectionStatus } from './events';
import { createSyncLeaderCoordinator, type SyncRole } from './sync-leader';
import {
  createFakeBroadcastHub,
  createFakeLifecycleTargets,
  createFakeLockManager,
  createFakeStreamTransport,
} from './test-sync-env';

const MiB = 1024 * 1024;
const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

describe('single-leader multi-tab sync & bfcache lifecycle', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    vi.useRealTimers();
  });

  it('elects one leader per User via navigator.locks + BroadcastChannel, blocks follower IDB writes, and guards stale follower patches', async () => {
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const idb = createFakeIndexedDB();
    const transportA = createFakeStreamTransport();
    const transportB = createFakeStreamTransport();

    const storeA = createUserCacheStore({
      userID: 'usr_1',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });
    const storeB = createUserCacheStore({
      userID: 'usr_1',
      indexedDB: idb.factory,
      estimateStorage: async () => ({ quota: 10 * 1024 * MiB }),
    });

    const qcA = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const qcB = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
    qcA.setQueryData(mailFoldersKey('usr_1'), initialFolders);
    qcB.setQueryData(mailFoldersKey('usr_1'), initialFolders);

    const detachPersistA = attachQueryPersistence(qcA, storeA);
    const detachPersistB = attachQueryPersistence(qcB, storeB);
    cleanups.push(
      detachPersistA,
      detachPersistB,
      () => storeA.close(),
      () => storeB.close(),
      () => setSyncLeaderRole('usr_1', null),
    );

    const lifeA = createFakeLifecycleTargets();
    const lifeB = createFakeLifecycleTargets();

    const dispA = createWorkspaceEventDispatcher({
      userID: 'usr_1',
      tabID: 'tab-A',
      queryClient: qcA,
      connect: transportA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeA.windowTarget,
      documentTarget: lifeA.documentTarget,
      getCacheStore: () => storeA,
    });
    const dispB = createWorkspaceEventDispatcher({
      userID: 'usr_1',
      tabID: 'tab-B',
      queryClient: qcB,
      connect: transportB.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeB.windowTarget,
      documentTarget: lifeB.documentTarget,
      getCacheStore: () => storeB,
    });
    cleanups.push(
      () => dispA.stop(),
      () => dispB.stop(),
    );

    const leaderReady = deferred<void>();
    const unsubRoleA = dispA.subscribeRole(() => {
      if (dispA.isLeader()) leaderReady.resolve();
    });
    cleanups.push(unsubRoleA);

    dispA.start();
    await leaderReady.promise;

    expect(dispA.isLeader()).toBe(true);
    expect(locks.isHeld(syncLeaderLockName('usr_1'))).toBe(true);
    expect(transportA.handles).toHaveLength(1);
    transportA.handles[0]!.open({ latestSeq: 50n });
    expect(dispA.getStatus()).toBe('connected');

    // Start second tab for same User -> stays follower, never opens SSE, learns connected status.
    dispB.start();
    await flushMicrotasks();

    expect(dispB.isLeader()).toBe(false);
    expect(dispB.getRole()).toBe('follower');
    expect(transportB.handles).toHaveLength(0);
    expect(dispB.getStatus()).toBe('connected');
    expect(locks.queuedCount(syncLeaderLockName('usr_1'))).toBe(1);
    expect(hub.openCount(syncBroadcastChannelName('usr_1'))).toBe(2);

    // Leader receives SSE mail.counts_updated -> both leader and follower update TanStack Query.
    // Follower must NOT echo a duplicate IndexedDB write back.
    await storeA.flush();
    await storeB.flush();
    const putsBefore = idb.putCount;

    transportA.handles[0]!.emit(
      'mail.counts_updated',
      { folders: [{ folder_id: 'inbox', unread_count: 9, total_count: 12 }] },
      '51',
    );
    await storeA.flush();
    await storeB.flush();

    expect(qcA.getQueryData<MailFolder[]>(mailFoldersKey('usr_1'))?.[0]?.unread_count).toBe(9);
    expect(qcB.getQueryData<MailFolder[]>(mailFoldersKey('usr_1'))?.[0]?.unread_count).toBe(9);
    expect(idb.putCount - putsBefore).toBe(2); // Leader only (1 snapshot + 1 lru row).

    // Async refetch completing on a follower tab must NOT write to IndexedDB when role is 'follower' (AC1).
    setSyncLeaderRole('usr_1', 'follower');
    const putsBeforeAsyncFollower = idb.putCount;
    qcB.setQueryData(['tasks', 'usr_1', 'async-refetch'], { items: ['from-follower-fetch'] });
    await storeB.flush();
    expect(idb.putCount).toBe(putsBeforeAsyncFollower);
    setSyncLeaderRole('usr_1', 'leader');

    // Leader writes a surgical snapshot to IDB and broadcasts cache.patched -> follower bypasses stale RAM & patches QueryClient!
    const tasksKey = ['tasks', 'usr_1', 'board'] as const;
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
    const putsAfterLeaderSnap = idb.putCount;
    const followerPatches: unknown[] = [];
    const patch1Done = deferred<void>();
    const unsubPatch = dispB.subscribeCachePatch((p) => {
      followerPatches.push(p);
      patch1Done.resolve();
    });
    cleanups.push(unsubPatch);

    dispA.broadcastCachePatch({
      app: 'tasks',
      queryHashes: [tasksHash],
      syncSeq: '52',
      kind: 'delta',
    });
    await patch1Done.promise;
    await storeB.flush();

    expect(qcB.getQueryData(tasksKey)).toEqual({ columns: [{ id: 'todo', count: 3 }] });
    expect(followerPatches).toEqual([
      { app: 'tasks', queryHashes: [tasksHash], syncSeq: '52', kind: 'delta' },
    ]);
    expect(idb.putCount).toBe(putsAfterLeaderSnap);

    // Stale follower patch (older seq / older dataUpdatedAt) must NOT overwrite fresher local/optimistic data (#1392).
    qcB.setQueryData(tasksKey, { columns: [{ id: 'todo', count: 99 }] }, { updatedAt: 120_000 });
    recordQuerySeqValue(qcB, tasksKey, 60n);
    const patch2Done = deferred<void>();
    const unsubPatch2 = dispB.subscribeCachePatch(() => patch2Done.resolve());
    cleanups.push(unsubPatch2);
    dispA.broadcastCachePatch({
      app: 'tasks',
      queryHashes: [tasksHash],
      syncSeq: '52',
      kind: 'delta',
    });
    await patch2Done.promise;
    expect(qcB.getQueryData(tasksKey)).toEqual({ columns: [{ id: 'todo', count: 99 }] });

    // Stopping a leader dispatcher transitions isLeader() -> false and notifies role subscribers (#1394).
    const rolesAfterStop: SyncRole[] = [];
    const unsubStopRole = dispA.subscribeRole(() => rolesAfterStop.push(dispA.getRole()));
    cleanups.push(unsubStopRole);
    dispA.stop();
    expect(dispA.isLeader()).toBe(false);
    expect(dispA.getRole()).toBe('suspended');
    expect(rolesAfterStop).toContain('suspended');
  });

  it('releases Web Locks, SSE, and IndexedDB handles on freeze/pagehide with seamless failover and catch-up on resume', async () => {
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const idb = createFakeIndexedDB();
    const transportA = createFakeStreamTransport();
    const transportB = createFakeStreamTransport();
    const transportC = createFakeStreamTransport();

    const storeA = createUserCacheStore({ userID: 'usr_failover', indexedDB: idb.factory });
    const storeB = createUserCacheStore({ userID: 'usr_failover', indexedDB: idb.factory });
    const storeC = createUserCacheStore({ userID: 'usr_failover', indexedDB: idb.factory });
    await storeA.open();
    await storeB.open();
    await storeC.open();
    const closeSpyA = vi.spyOn(storeA, 'close');
    const closeSpyB = vi.spyOn(storeB, 'close');
    const closeSpyC = vi.spyOn(storeC, 'close');
    const externalCloseA = vi.fn();
    const externalCloseB = vi.fn();

    const lifeA = createFakeLifecycleTargets();
    const lifeB = createFakeLifecycleTargets();
    const lifeC = createFakeLifecycleTargets();
    const openedA: Array<{ reconnected: boolean; role: string }> = [];
    const statusesB: ConnectionStatus[] = [];
    const openedB: Array<{ reconnected: boolean; role: string }> = [];

    const aLeader1 = deferred<void>();
    const bLeader1 = deferred<void>();
    const aResumeCatchUp = deferred<void>();
    const aLeader2 = deferred<void>();
    const bLeader2 = deferred<void>();

    const coordA = createSyncLeaderCoordinator({
      userID: 'usr_failover',
      tabID: 'tab-A',
      connect: transportA.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeA.windowTarget,
      documentTarget: lifeA.documentTarget,
      getCacheStore: () => storeA,
      onCloseExternalHandles: externalCloseA,
      listener: {
        status: vi.fn(),
        opened: (reconnected, _info, role) => {
          openedA.push({ reconnected, role });
          if (reconnected && role === 'follower') aResumeCatchUp.resolve();
        },
        event: vi.fn(),
        ended: vi.fn(),
        roleChanged: (r) => {
          if (r === 'leader') {
            if (transportA.handles.length === 0) aLeader1.resolve();
            else aLeader2.resolve();
          }
        },
      },
    });
    const coordB = createSyncLeaderCoordinator({
      userID: 'usr_failover',
      tabID: 'tab-B',
      connect: transportB.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeB.windowTarget,
      documentTarget: lifeB.documentTarget,
      getCacheStore: () => storeB,
      onCloseExternalHandles: externalCloseB,
      listener: {
        status: (s) => statusesB.push(s),
        opened: (reconnected, _info, role) => openedB.push({ reconnected, role }),
        event: vi.fn(),
        ended: vi.fn(),
        roleChanged: (r) => {
          if (r === 'leader') {
            if (transportB.handles.length === 0) bLeader1.resolve();
            else bLeader2.resolve();
          }
        },
      },
    });
    const coordC = createSyncLeaderCoordinator({
      userID: 'usr_failover',
      tabID: 'tab-C',
      connect: transportC.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: lifeC.windowTarget,
      documentTarget: lifeC.documentTarget,
      getCacheStore: () => storeC,
      listener: { status: vi.fn(), opened: vi.fn(), event: vi.fn(), ended: vi.fn() },
    });
    cleanups.push(
      () => coordA.stop(),
      () => coordB.stop(),
      () => coordC.stop(),
    );

    coordA.start();
    await aLeader1.promise;
    transportA.handles[0]!.open({ latestSeq: 100n });

    // Tab B joins AFTER initial open (Important 9: learns connected + latestSeq from leader.state).
    coordB.start();
    coordC.start();
    await flushMicrotasks();

    expect(lifeA.registeredWindowTypes).toEqual(['pagehide', 'pageshow']);
    expect(lifeA.registeredDocTypes).toEqual(['freeze', 'resume']);

    // Even before any SSE event arrives, Tab B knows latestSeq=100 as fallback Last-Event-ID.
    expect(coordB.getLastEventID()).toBe('100');

    // Leader A processes event id=104 (mirrored to followers B and C).
    transportA.handles[0]!.emit('item.changed', { pillar: 'notes' }, '104');
    expect(coordB.getLastEventID()).toBe('104');

    // Follower C freezes first -> aborts its queued lock request & closes IDB handle!
    lifeC.fireFreeze();
    await flushMicrotasks();
    expect(closeSpyC).toHaveBeenCalledTimes(1);
    expect(locks.queuedCount(syncLeaderLockName('usr_failover'))).toBe(1);
    expect(coordC.getRole()).toBe('suspended');

    // Leader A freezes -> aborts SSE, closes IDB & external handles, releases Web Lock -> B promotes!
    lifeA.fireFreeze();
    await bLeader1.promise;

    expect(transportA.handles[0]!.connection.signal.aborted).toBe(true);
    expect(closeSpyA).toHaveBeenCalledTimes(1);
    expect(externalCloseA).toHaveBeenCalledTimes(1);
    expect(coordA.getRole()).toBe('suspended');
    expect(coordB.isLeader()).toBe(true);
    // Promoted tab emits 'reconnecting' before open (Nit 5) and sends Last-Event-ID=104!
    expect(statusesB[statusesB.length - 1]).toBe('reconnecting');
    expect(transportB.handles).toHaveLength(1);
    expect(transportB.handles[0]!.connection.lastEventID).toBe('104');

    transportB.handles[0]!.open({ latestSeq: 105n });
    // Late-joining follower promoted to leader runs reconnect catch-up (reconnected=true, Important 9).
    expect(openedB).toContainEqual({ reconnected: true, role: 'leader' });
    transportB.handles[0]!.emit('item.changed', { pillar: 'mail' }, '106');

    // Tab A resumes as follower -> sees event ID advanced from 104 -> 106 and runs reconnect catch-up (Blocker 2)!
    lifeA.fireResume();
    await aResumeCatchUp.promise;
    expect(coordA.getRole()).toBe('follower');
    expect(coordA.getLastEventID()).toBe('106');
    expect(openedA).toContainEqual({ reconnected: true, role: 'follower' });

    // Now Leader B enters bfcache (`pagehide` persisted=true) -> Tab A promotes seamlessly!
    lifeB.firePageHide(true);
    await aLeader2.promise;

    expect(transportB.handles[0]!.connection.signal.aborted).toBe(true);
    expect(closeSpyB).toHaveBeenCalledTimes(1);
    expect(externalCloseB).toHaveBeenCalledTimes(1);
    expect(coordB.getRole()).toBe('suspended');
    expect(coordA.isLeader()).toBe(true);
    expect(transportA.handles).toHaveLength(2);
    expect(transportA.handles[1]!.connection.lastEventID).toBe('106');

    // When Leader A also hits pagehide, ZERO locks and ZERO BroadcastChannels remain open.
    lifeA.firePageHide(false);
    await flushMicrotasks();
    expect(locks.totalHeldCount()).toBe(0);
    expect(hub.openCount()).toBe(0);

    // Tab B restores from bfcache (`pageshow` persisted=true) -> becomes leader cleanly!
    lifeB.firePageShow(true);
    await bLeader2.promise;
    expect(coordB.isLeader()).toBe(true);
    expect(transportB.handles).toHaveLength(2);
  });

  it('isolates leader locks and BroadcastChannels per User and falls back cleanly when navigator.locks is absent', async () => {
    const locks = createFakeLockManager();
    const hub = createFakeBroadcastHub();
    const transportU1 = createFakeStreamTransport();
    const transportU2 = createFakeStreamTransport();
    const u1Ready = deferred<void>();
    const u2Ready = deferred<void>();

    const coord1 = createSyncLeaderCoordinator({
      userID: 'usr_alpha',
      tabID: 'tab-1',
      connect: transportU1.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: null,
      documentTarget: null,
      listener: {
        status: vi.fn(),
        opened: vi.fn(),
        event: vi.fn(),
        ended: vi.fn(),
        roleChanged: (r) => {
          if (r === 'leader') u1Ready.resolve();
        },
      },
    });
    const coord2 = createSyncLeaderCoordinator({
      userID: 'usr_beta',
      tabID: 'tab-2',
      connect: transportU2.connect,
      locks: locks.manager,
      createBroadcastChannel: hub.createChannel,
      windowTarget: null,
      documentTarget: null,
      listener: {
        status: vi.fn(),
        opened: vi.fn(),
        event: vi.fn(),
        ended: vi.fn(),
        roleChanged: (r) => {
          if (r === 'leader') u2Ready.resolve();
        },
      },
    });
    cleanups.push(
      () => coord1.stop(),
      () => coord2.stop(),
    );

    coord1.start();
    coord2.start();
    await Promise.all([u1Ready.promise, u2Ready.promise]);

    expect(coord1.isLeader()).toBe(true);
    expect(coord2.isLeader()).toBe(true);
    expect(transportU1.handles).toHaveLength(1);
    expect(transportU2.handles).toHaveLength(1);

    // Fallback when navigator.locks is null (e.g. non-secure context): runs directly as local leader.
    const transportNoLocks = createFakeStreamTransport();
    const coordNoLocks = createSyncLeaderCoordinator({
      userID: 'usr_plain_http',
      tabID: 'tab-http',
      connect: transportNoLocks.connect,
      locks: null,
      createBroadcastChannel: hub.createChannel,
      windowTarget: null,
      documentTarget: null,
      listener: { status: vi.fn(), opened: vi.fn(), event: vi.fn(), ended: vi.fn() },
    });
    cleanups.push(() => coordNoLocks.stop());
    coordNoLocks.start();
    expect(coordNoLocks.isLeader()).toBe(true);
    expect(transportNoLocks.handles).toHaveLength(1);
  });

  it('never registers any browser `unload` listener anywhere in web/src (preserving bfcache)', () => {
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (
          entry.isFile() &&
          /\.(?:ts|tsx)$/.test(entry.name) &&
          !/\.test\.tsx?$/.test(entry.name)
        ) {
          out.push(full);
        }
      }
      return out;
    };

    const violations: string[] = [];
    const unloadRe = /addEventListener\(\s*['"]unload['"]|\bonunload\s*=/;
    for (const file of walk(srcRoot)) {
      const stripped = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      if (unloadRe.test(stripped)) {
        violations.push(relative(srcRoot, file));
      }
    }
    expect(violations).toEqual([]);
  });
});
