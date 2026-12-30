import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBroadcastHub, createFakeStreamTransport } from '../realtime/test-sync-env';
import { workspaceSessionHost } from '../session/host';
import {
  ADMIN_MOBILE_PUSH_UPDATED_EVENT,
  ADMIN_STORAGE_USAGE_CHANGED_EVENT,
  adminOperationalChannelName,
  parseAdminStorageUsageChangedEvent,
  subscribeAdminOperationalEvents,
} from './events';
import { adminMobilePushKey, type AdminMobilePushStatus } from './mobile-push-queries';
import {
  adminInstanceUsageKey,
  adminUserUsageKey,
  type InstanceStorageUsage,
} from './storage-queries';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  workspaceSessionHost.resetForTesting();
  vi.useRealTimers();
});

describe('Admin operational SSE — storage.usage_changed and mobile_push.updated', () => {
  it('parses valid storage.usage_changed frames and rejects malformed payloads', () => {
    expect(
      parseAdminStorageUsageChangedEvent(
        JSON.stringify({
          total_bytes: 1024,
          warning_workspaces: 1,
          exceeded_workspaces: 0,
          user_ids: ['usr-1'],
          policy_changed: false,
        }),
      ),
    ).toEqual({
      total_bytes: 1024,
      warning_workspaces: 1,
      exceeded_workspaces: 0,
      user_ids: ['usr-1'],
      policy_changed: false,
    });

    expect(parseAdminStorageUsageChangedEvent('not-json')).toBeNull();
    expect(parseAdminStorageUsageChangedEvent(JSON.stringify({ total_bytes: 'bad' }))).toBeNull();
    expect(
      parseAdminStorageUsageChangedEvent(
        JSON.stringify({
          total_bytes: 100,
          warning_workspaces: 0,
          exceeded_workspaces: 0,
          user_ids: [123],
        }),
      ),
    ).toBeNull();
  });

  it('patches instance usage in-place, targets affected per-user storage modals, updates mobile push, and refreshes on reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const adminID = 'admin-1';
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const transport = createFakeStreamTransport();
    const stop = subscribeAdminOperationalEvents(queryClient, adminID, transport.connect);
    cleanups.push(() => {
      stop();
      queryClient.clear();
    });

    const initialInstance: InstanceStorageUsage = {
      total_bytes: 500,
      warning_workspaces: 0,
      exceeded_workspaces: 0,
      categories: [{ category: 'files', bytes: 500 }],
    };
    const instanceFetch = vi.fn(async () => initialInstance);
    const user1Fetch = vi.fn(async () => ({ total_bytes: 200 }));
    const user2Fetch = vi.fn(async () => ({ total_bytes: 300 }));
    const thresholdFetch = vi.fn(async () => ({ threshold_bytes: 1000, locked: false }));
    const mobilePushFetch = vi.fn(async (): Promise<AdminMobilePushStatus> => ({
      status: 'disabled',
      managed_by_config: false,
      locked: false,
      contact_email: '',
      contact_email_locked: false,
      using_custom_relay: false,
      notices: [],
    }));

    const obsInstance = new QueryObserver(queryClient, {
      queryKey: adminInstanceUsageKey(adminID),
      queryFn: instanceFetch,
    });
    const obsUser1 = new QueryObserver(queryClient, {
      queryKey: adminUserUsageKey(adminID, 'usr-1'),
      queryFn: user1Fetch,
    });
    const obsUser2 = new QueryObserver(queryClient, {
      queryKey: adminUserUsageKey(adminID, 'usr-2'),
      queryFn: user2Fetch,
    });
    const obsThreshold = new QueryObserver(queryClient, {
      queryKey: ['admin', 'storage-threshold', adminID],
      queryFn: thresholdFetch,
    });
    const obsMobilePush = new QueryObserver(queryClient, {
      queryKey: adminMobilePushKey(adminID),
      queryFn: mobilePushFetch,
    });
    for (const obs of [obsInstance, obsUser1, obsUser2, obsThreshold, obsMobilePush]) {
      cleanups.push(obs.subscribe(() => {}));
    }
    await vi.advanceTimersByTimeAsync(0);

    const conn1 = transport.handles[0]!;
    conn1.open();
    await vi.advanceTimersByTimeAsync(0);

    // Idle for 2 minutes -> zero polling fetches.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(instanceFetch).toHaveBeenCalledTimes(1);
    expect(user1Fetch).toHaveBeenCalledTimes(1);
    expect(user2Fetch).toHaveBeenCalledTimes(1);
    expect(mobilePushFetch).toHaveBeenCalledTimes(1);

    // 1. storage.usage_changed for usr-1 patches instance summary in-place (0 extra instance HTTP fetches)
    //    and invalidates ONLY usr-1's open modal (not usr-2 or threshold).
    conn1.emit(ADMIN_STORAGE_USAGE_CHANGED_EVENT, {
      total_bytes: 900,
      warning_workspaces: 1,
      exceeded_workspaces: 0,
      user_ids: ['usr-1'],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(queryClient.getQueryData<InstanceStorageUsage>(adminInstanceUsageKey(adminID))).toEqual({
      total_bytes: 900,
      warning_workspaces: 1,
      exceeded_workspaces: 0,
      categories: [{ category: 'files', bytes: 500 }],
    });
    expect(instanceFetch).toHaveBeenCalledTimes(1);
    expect(user1Fetch).toHaveBeenCalledTimes(2);
    expect(user2Fetch).toHaveBeenCalledTimes(1);
    expect(thresholdFetch).toHaveBeenCalledTimes(1);

    // 2. policy_changed invalidates all open user modals and default threshold.
    conn1.emit(ADMIN_STORAGE_USAGE_CHANGED_EVENT, {
      total_bytes: 900,
      warning_workspaces: 0,
      exceeded_workspaces: 1,
      policy_changed: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(user1Fetch).toHaveBeenCalledTimes(3);
    expect(user2Fetch).toHaveBeenCalledTimes(2);
    expect(thresholdFetch).toHaveBeenCalledTimes(2);

    // 3. mobile_push.updated patches cache directly with zero polling.
    conn1.emit(ADMIN_MOBILE_PUSH_UPDATED_EVENT, {
      status: 'revoked',
      managed_by_config: false,
      contact_email: '',
      revoked_at: '2027-03-10T10:00:00Z',
      notices: [{ id: 'n-1', text: 'Maintenance', published_at: '2027-03-10T09:00:00Z' }],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(
      queryClient.getQueryData<AdminMobilePushStatus>(adminMobilePushKey(adminID))?.status,
    ).toBe('revoked');
    expect(mobilePushFetch).toHaveBeenCalledTimes(1);

    // 4. Reconnect refreshes non-replayed ephemeral Admin storage and mobile push queries.
    conn1.close();
    await vi.advanceTimersByTimeAsync(1_000);
    const conn2 = transport.handles[1]!;
    conn2.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(instanceFetch).toHaveBeenCalledTimes(2);
    expect(user1Fetch).toHaveBeenCalledTimes(4);
    expect(user2Fetch).toHaveBeenCalledTimes(3);
    expect(mobilePushFetch).toHaveBeenCalledTimes(2);
  });

  it('opens the Admin operational SSE stream ONLY in the leader tab and relays storage/mobile-push updates to followers over BroadcastChannel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const adminID = 'admin-1';
    const hub = createFakeBroadcastHub();
    const transport = createFakeStreamTransport();

    const leaderClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const followerClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const seedUsage: InstanceStorageUsage = {
      total_bytes: 100,
      warning_workspaces: 0,
      exceeded_workspaces: 0,
      categories: [{ category: 'files', bytes: 100 }],
    };
    leaderClient.setQueryData(adminInstanceUsageKey(adminID), seedUsage);
    followerClient.setQueryData(adminInstanceUsageKey(adminID), seedUsage);

    const stopLeader = subscribeAdminOperationalEvents(leaderClient, adminID, {
      isLeader: true,
      connect: transport.connect,
      createBroadcastChannel: hub.createChannel,
      tabID: 'tab-leader',
    });
    const stopFollower = subscribeAdminOperationalEvents(followerClient, adminID, {
      isLeader: false,
      connect: transport.connect,
      createBroadcastChannel: hub.createChannel,
      tabID: 'tab-follower',
    });
    cleanups.push(() => {
      stopLeader();
      stopFollower();
      leaderClient.clear();
      followerClient.clear();
    });

    // Only the leader opened a stream (0 follower connections).
    expect(transport.handles).toHaveLength(1);
    transport.handles[0]!.open();
    await vi.advanceTimersByTimeAsync(0);

    transport.handles[0]!.emit(ADMIN_STORAGE_USAGE_CHANGED_EVENT, {
      total_bytes: 777,
      warning_workspaces: 2,
      exceeded_workspaces: 1,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(
      leaderClient.getQueryData<InstanceStorageUsage>(adminInstanceUsageKey(adminID))?.total_bytes,
    ).toBe(777);
    expect(
      followerClient.getQueryData<InstanceStorageUsage>(adminInstanceUsageKey(adminID)),
    ).toEqual({
      total_bytes: 777,
      warning_workspaces: 2,
      exceeded_workspaces: 1,
      categories: [{ category: 'files', bytes: 100 }],
    });
  });

  it('reads workspaceSessionHost.getTabID() dynamically across tab ID rotations', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const adminID = 'admin-1';
    const hub = createFakeBroadcastHub();
    const transport = createFakeStreamTransport();

    const initialTabID = workspaceSessionHost.rotateTabID('admin-tab-before');

    const leaderClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const followerClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const seedUsage: InstanceStorageUsage = {
      total_bytes: 100,
      warning_workspaces: 0,
      exceeded_workspaces: 0,
      categories: [{ category: 'files', bytes: 100 }],
    };
    leaderClient.setQueryData(adminInstanceUsageKey(adminID), seedUsage);
    followerClient.setQueryData(adminInstanceUsageKey(adminID), seedUsage);

    const stopLeader = subscribeAdminOperationalEvents(leaderClient, adminID, {
      isLeader: true,
      connect: transport.connect,
      createBroadcastChannel: hub.createChannel,
    });
    const stopFollower = subscribeAdminOperationalEvents(followerClient, adminID, {
      isLeader: false,
      connect: transport.connect,
      createBroadcastChannel: hub.createChannel,
    });
    const spyChannel = hub.createChannel(adminOperationalChannelName(adminID))!;
    const observedOutgoing: Array<{ tabID?: string; type?: string }> = [];
    spyChannel.onmessage = (event) => {
      observedOutgoing.push(event.data as { tabID?: string; type?: string });
    };
    cleanups.push(() => {
      spyChannel.close();
      stopLeader();
      stopFollower();
      leaderClient.clear();
      followerClient.clear();
    });

    transport.handles[0]!.open();
    await vi.advanceTimersByTimeAsync(0);

    // Rotate tabID after subscribing; outgoing leader broadcasts must use the rotated tabID.
    const rotatedTabID = workspaceSessionHost.rotateTabID('admin-tab-after');
    transport.handles[0]!.emit(ADMIN_STORAGE_USAGE_CHANGED_EVENT, {
      total_bytes: 400,
      warning_workspaces: 0,
      exceeded_workspaces: 0,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(observedOutgoing).toHaveLength(1);
    expect(observedOutgoing[0]!.tabID).toBe(rotatedTabID);
    // Follower shares the same host tabID (`rotatedTabID`), so self-echo was ignored.
    expect(
      followerClient.getQueryData<InstanceStorageUsage>(adminInstanceUsageKey(adminID))
        ?.total_bytes,
    ).toBe(100);

    // A peer broadcast using the old tabID is no longer filtered as self and updates the follower.
    spyChannel.postMessage({
      type: 'storage.usage_changed',
      tabID: initialTabID,
      payload: {
        total_bytes: 555,
        warning_workspaces: 1,
        exceeded_workspaces: 0,
      },
    });
    expect(
      followerClient.getQueryData<InstanceStorageUsage>(adminInstanceUsageKey(adminID))
        ?.total_bytes,
    ).toBe(555);
  });
});
