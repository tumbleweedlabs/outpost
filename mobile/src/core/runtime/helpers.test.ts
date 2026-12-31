import type { AuthSignOutController } from '../../auth/signout';
import { createInstanceReachabilityTracker } from '../../sync/reachability';
import { getRetryVersionForUrl } from '../authorized-image-cache';
import type { ForegroundAppState, ForegroundLifecycleListener } from '../contracts';
import { MOBILE_PROTOCOL_HEADER } from '../http';
import {
  COLD_LAUNCH_HYDRATION_TIMEOUT_MS,
  DELTA_BACKED_QUERY_STALE_TIME_MS,
  OFFLINE_PERSISTED_QUERY_GC_TIME_MS,
  createForegroundLifecycleBridge,
  createMobileQueryClient,
  createRuntimeApiFetch,
  formatStartupStorageError,
  resolveNativeTransferStorageDirs,
} from './helpers';

function createFakeForegroundSource(initial: ForegroundAppState = 'foreground') {
  let current = initial;
  const listeners = new Set<ForegroundLifecycleListener>();
  let subscribeCalls = 0;

  return {
    source: {
      getState: () => current,
      subscribe: (listener: ForegroundLifecycleListener) => {
        subscribeCalls += 1;
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    emit(next: ForegroundAppState) {
      current = next;
      for (const listener of [...listeners]) {
        listener(next);
      }
    },
    listenerCount: () => listeners.size,
    subscribeCalls: () => subscribeCalls,
  };
}

describe('runtime/helpers', () => {
  describe('formatStartupStorageError', () => {
    it('extracts trimmed message, code, stage, attemptCount, and ISO timestamp from Error and custom-coded errors', () => {
      const coded = Object.assign(new Error('  disk is full  '), { code: '  SQLITE_FULL  ' });
      const formatted = formatStartupStorageError(coded, 'open_storage', 2);

      expect(formatted).toMatchObject({
        message: 'disk is full',
        code: 'SQLITE_FULL',
        stage: 'open_storage',
        attemptCount: 2,
      });
      expect(Number.isNaN(Date.parse(formatted.occurredAt))).toBe(false);

      const namedErr = new TypeError('bad schema');
      expect(formatStartupStorageError(namedErr, 'boot', 1)).toMatchObject({
        message: 'bad schema',
        code: 'TypeError',
        stage: 'boot',
        attemptCount: 1,
      });

      const plainErr = new Error('plain failure');
      const plainFormatted = formatStartupStorageError(plainErr, 'session_start', 3);
      expect(plainFormatted.code).toBeUndefined();
      expect('code' in plainFormatted).toBe(false);
    });

    it('falls back cleanly for strings, blank strings, and unknown non-error values', () => {
      expect(formatStartupStorageError('  locked  ', 'boot', 1)).toMatchObject({
        message: 'locked',
        stage: 'boot',
        attemptCount: 1,
      });
      expect(formatStartupStorageError('   ', 'open_storage', 1)).toMatchObject({
        message: 'Unknown local storage startup error',
        stage: 'open_storage',
        attemptCount: 1,
      });
      expect(formatStartupStorageError(null, 'session_start', 4)).toMatchObject({
        message: 'Unknown local storage startup error',
        stage: 'session_start',
        attemptCount: 4,
      });
    });
  });

  describe('resolveNativeTransferStorageDirs', () => {
    it('resolves iOS Library/Application Support and App Group shared dirs without duplicates', () => {
      const dirs = resolveNativeTransferStorageDirs(
        {
          persistentBaseDir: 'file:///var/mobile/Containers/Data/Application/UUID/Documents/',
          cacheBaseDir: 'file:///var/mobile/Containers/Data/Application/UUID/Library/Caches',
          handoffBaseDir: 'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID',
        },
        'ios',
      );

      expect(dirs).toEqual(
        expect.arrayContaining([
          'file:///var/mobile/Containers/Data/Application/UUID/Documents/outpost-transfers',
          'file:///var/mobile/Containers/Data/Application/UUID/Documents/outpost-offline',
          'file:///var/mobile/Containers/Data/Application/UUID/Library/Application Support/outpost-transfers',
          'file:///var/mobile/Containers/Data/Application/UUID/Library/Application Support/outpost-offline',
          'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/outpost-transfers',
          'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/outpost-shared-meta',
          'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/outpost-handoff',
          'file:///var/mobile/Containers/Data/Application/UUID/Documents/outpost-intake',
        ]),
      );
      expect(new Set(dirs).size).toBe(dirs.length);
    });

    it('resolves Android no_backup dirs and handoffBaseDir outpost-offline dir', () => {
      const dirs = resolveNativeTransferStorageDirs(
        {
          persistentBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/files',
          cacheBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/cache',
          handoffBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup',
        },
        'android',
      );

      expect(dirs).toEqual(
        expect.arrayContaining([
          'file:///data/user/0/com.tumbleweedlabs.outpost/files/outpost-transfers',
          'file:///data/user/0/com.tumbleweedlabs.outpost/files/outpost-offline',
          'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-transfers',
          'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-offline',
          'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-handoff',
          'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-intake',
          'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-shared-meta',
        ]),
      );
      expect(new Set(dirs).size).toBe(dirs.length);
    });

    it('omits platform-specific iOS/Android parent directories on non-native platforms', () => {
      const dirs = resolveNativeTransferStorageDirs(
        {
          persistentBaseDir: '/tmp/outpost/persistent',
          cacheBaseDir: '/tmp/outpost/cache',
        },
        'web',
      );

      expect(dirs).toContain('/tmp/outpost/persistent/outpost-transfers');
      expect(dirs).toContain('/tmp/outpost/persistent/outpost-offline');
      expect(dirs.some((d) => d.includes('Application Support'))).toBe(false);
      expect(dirs.some((d) => d.includes('no_backup'))).toBe(false);
    });
  });

  describe('createForegroundLifecycleBridge', () => {
    it('shares a single source subscription, deduplicates emissions, runs onBeforeNotify first, and cleans up when empty', () => {
      const fake = createFakeForegroundSource('foreground');
      const events: string[] = [];
      const bridge = createForegroundLifecycleBridge(fake.source, (next) => {
        events.push(`before-initial:${next}`);
      });

      expect(bridge.getSnapshot()).toBe('foreground');
      expect(fake.listenerCount()).toBe(0);

      const unsub1 = bridge.subscribe((next) => events.push(`sub1:${next}`));
      const unsub2 = bridge.subscribe((next) => events.push(`sub2:${next}`));
      expect(fake.listenerCount()).toBe(1);
      expect(fake.subscribeCalls()).toBe(1);

      fake.emit('background');
      fake.emit('background');
      expect(events).toEqual(['before-initial:background', 'sub1:background', 'sub2:background']);

      events.length = 0;
      bridge.setOnBeforeNotify((next) => events.push(`before-updated:${next}`));
      fake.emit('foreground');
      expect(events).toEqual(['before-updated:foreground', 'sub1:foreground', 'sub2:foreground']);

      unsub1();
      expect(fake.listenerCount()).toBe(1);
      unsub2();
      expect(fake.listenerCount()).toBe(0);

      // Re-subscribing attaches cleanly again and tracks current source state.
      events.length = 0;
      const unsub3 = bridge.subscribe((next) => events.push(`sub3:${next}`));
      expect(fake.listenerCount()).toBe(1);
      expect(fake.subscribeCalls()).toBe(2);
      fake.emit('background');
      expect(events).toEqual(['before-updated:background', 'sub3:background']);
      unsub3();
      expect(fake.listenerCount()).toBe(0);
    });
  });

  describe('createMobileQueryClient & timing constants', () => {
    it('configures storm-free defaults and expected timing constants', () => {
      expect(OFFLINE_PERSISTED_QUERY_GC_TIME_MS).toBe(24 * 60 * 60 * 1000);
      expect(COLD_LAUNCH_HYDRATION_TIMEOUT_MS).toBe(1_500);
      expect(DELTA_BACKED_QUERY_STALE_TIME_MS).toBe(5 * 60_000);

      const client = createMobileQueryClient();
      try {
        const queries = client.getDefaultOptions().queries;
        expect(queries?.gcTime).toBe(OFFLINE_PERSISTED_QUERY_GC_TIME_MS);
        expect(queries?.refetchOnWindowFocus).toBe(false);
        expect(typeof queries?.staleTime).toBe('function');
        if (typeof queries?.staleTime === 'function') {
          expect(
            queries.staleTime({ queryKey: ['mail', 'list', 'unified:all_inboxes'] } as never),
          ).toBe(DELTA_BACKED_QUERY_STALE_TIME_MS);
          expect(queries.staleTime({ queryKey: ['unified-search', 'online', 'q'] } as never)).toBe(
            0,
          );
        }
      } finally {
        client.clear();
      }
    });
  });

  describe('createRuntimeApiFetch protocol & auth-failure handling', () => {
    it('injects X-Outpost-Mobile-Protocol, retries once on 401 refresh, and notifies authorized image cache', async () => {
      const reachability = createInstanceReachabilityTracker();
      const observedHeaders: { readonly protocol: string | null; readonly auth: string | null }[] =
        [];
      const handleApiAuthFailure = jest.fn(async () => ({
        action: 'retry_with_token' as const,
        accessToken: 'fresh_token',
      }));
      const signOutController = {
        signOut: async () => undefined,
        handleApiAuthFailure,
      } as unknown as AuthSignOutController;

      const baseFetch: typeof fetch = jest.fn(async (input) => {
        const req = input as Request;
        observedHeaders.push({
          protocol: req.headers.get(MOBILE_PROTOCOL_HEADER),
          auth: req.headers.get('Authorization'),
        });
        if (observedHeaders.length === 1) {
          return new Response(JSON.stringify({ code: 'unauthorized' }), { status: 401 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

      const apiFetch = createRuntimeApiFetch({
        baseFetch,
        protocolRevision: 7,
        reachability,
        signOutController,
      });

      try {
        const beforeEpoch = getRetryVersionForUrl('https://outpost.example.test/api/v1/photo');
        const res = await apiFetch('https://outpost.example.test/api/v1/notes', {
          headers: { Authorization: 'Bearer stale_token' },
        });
        expect(res.status).toBe(200);
        expect(observedHeaders).toEqual([
          { protocol: '7', auth: 'Bearer stale_token' },
          { protocol: '7', auth: 'Bearer fresh_token' },
        ]);
        expect(handleApiAuthFailure).toHaveBeenCalledWith(
          { origin: 'api', status: 401 },
          { staleAccessToken: 'stale_token' },
        );
        expect(getRetryVersionForUrl('https://outpost.example.test/api/v1/photo')).toBeGreaterThan(
          beforeEpoch,
        );
        expect(reachability.getState().status).toBe('online');
      } finally {
        reachability.dispose();
      }
    });

    it('reports HTTP 426 app_too_old details to signOutController and records reachability success', async () => {
      const reachability = createInstanceReachabilityTracker();
      const handleApiAuthFailure = jest.fn(async () => ({
        action: 'app_too_old' as const,
        wiped: false,
      }));
      const signOutController = {
        signOut: async () => undefined,
        handleApiAuthFailure,
      } as unknown as AuthSignOutController;

      const baseFetch: typeof fetch = jest.fn(async () => {
        return new Response(JSON.stringify({ min_mobile_protocol_revision: 9 }), {
          status: 426,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const apiFetch = createRuntimeApiFetch({
        baseFetch,
        protocolRevision: 7,
        reachability,
        signOutController,
      });

      try {
        const res = await apiFetch('https://outpost.example.test/api/v1/me');
        expect(res.status).toBe(426);
        expect(handleApiAuthFailure).toHaveBeenCalledWith({
          origin: 'api',
          status: 426,
          errorCode: 'app_too_old',
          minMobileProtocolRevision: 9,
        });
        expect(reachability.getState().status).toBe('online');
      } finally {
        reachability.dispose();
      }
    });
  });
});
