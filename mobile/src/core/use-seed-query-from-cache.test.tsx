import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';

import {
  useSeedQueryFromCache,
  type UseSeedQueryFromCacheOptions,
} from './use-seed-query-from-cache';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Infinity,
      },
    },
  });
}

function SeedProbe<T>({ options }: { readonly options: UseSeedQueryFromCacheOptions<T> }) {
  useSeedQueryFromCache(options);
  return <Text testID="seed-probe">mounted</Text>;
}

function QueryBackedSeedProbe({
  queryKey,
  read,
  fetchLive,
}: {
  readonly queryKey: readonly unknown[];
  readonly read: () => Promise<string | null | undefined>;
  readonly fetchLive: () => Promise<string>;
}) {
  useSeedQueryFromCache<string>({
    enabled: true,
    queryKey,
    read,
  });
  const query = useQuery<string>({
    queryKey,
    queryFn: fetchLive,
    staleTime: 60_000,
  });
  return <Text testID="query-value">{query.data ?? 'loading'}</Text>;
}

describe('useSeedQueryFromCache', () => {
  const clients: QueryClient[] = [];

  function trackClient(client: QueryClient): QueryClient {
    clients.push(client);
    return client;
  }

  afterEach(() => {
    for (const client of clients.splice(0)) {
      client.clear();
    }
  });

  it('seeds a cold QueryClient entry with { updatedAt: 0 } so a live query paints cached data immediately and still reconciles', async () => {
    const queryClient = trackClient(createTestQueryClient());
    const cacheRead = createDeferred<string>();
    const liveFetch = createDeferred<string>();
    const queryKey = ['tasks', 'list', 'all'] as const;

    await render(
      <QueryClientProvider client={queryClient}>
        <QueryBackedSeedProbe
          queryKey={queryKey}
          read={() => cacheRead.promise}
          fetchLive={() => liveFetch.promise}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('query-value')).toHaveTextContent('loading');

    await act(async () => {
      cacheRead.resolve('cached-from-sqlite');
      await cacheRead.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId('query-value')).toHaveTextContent('cached-from-sqlite');
    });
    expect(queryClient.getQueryData(queryKey)).toBe('cached-from-sqlite');
    expect(queryClient.getQueryState(queryKey)?.dataUpdatedAt).toBe(0);

    await act(async () => {
      liveFetch.resolve('fresh-from-server');
      await liveFetch.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId('query-value')).toHaveTextContent('fresh-from-server');
    });
    expect(queryClient.getQueryData(queryKey)).toBe('fresh-from-server');
    expect(queryClient.getQueryState(queryKey)?.dataUpdatedAt).toBeGreaterThan(0);
  });

  it('skips reading cache and never overwrites live server data already in QueryClient', async () => {
    const queryClient = trackClient(createTestQueryClient());
    const queryKey = ['mail', 'thread', 't-1'] as const;
    queryClient.setQueryData(queryKey, { subject: 'Live subject' });
    const liveUpdatedAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt;
    const read = jest.fn(async () => ({ subject: 'Stale cached subject' }));

    await render(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey,
            read,
          }}
        />
      </QueryClientProvider>,
    );

    expect(read).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(queryKey)).toEqual({ subject: 'Live subject' });
    expect(queryClient.getQueryState(queryKey)?.dataUpdatedAt).toBe(liveUpdatedAt);
  });

  it('never overwrites live server data (including explicit null) that arrives while a cache read is in flight', async () => {
    const queryClient = trackClient(createTestQueryClient());
    const queryKey = ['mail', 'message', 'm-1'] as const;
    const cacheRead = createDeferred<{ id: string; body: string }>();

    await render(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey,
            read: () => cacheRead.promise,
          }}
        />
      </QueryClientProvider>,
    );

    // Live server response settles before the SQLite read finishes.
    queryClient.setQueryData(queryKey, { id: 'm-1', body: 'live-body' });
    const liveUpdatedAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt;

    await act(async () => {
      cacheRead.resolve({ id: 'm-1', body: 'stale-cache-body' });
      await cacheRead.promise;
    });

    expect(queryClient.getQueryData(queryKey)).toEqual({ id: 'm-1', body: 'live-body' });
    expect(queryClient.getQueryState(queryKey)?.dataUpdatedAt).toBe(liveUpdatedAt);

    // Also verify a live `null` result is preserved and not clobbered by stale cache data.
    const nullKey = ['mail', 'message', 'm-missing'] as const;
    const nullCacheRead = createDeferred<{ id: string } | null>();
    await render(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: nullKey,
            read: () => nullCacheRead.promise,
          }}
        />
      </QueryClientProvider>,
    );

    queryClient.setQueryData(nullKey, null);
    await act(async () => {
      nullCacheRead.resolve({ id: 'm-missing' });
      await nullCacheRead.promise;
    });

    expect(queryClient.getQueryData(nullKey)).toBeNull();
  });

  it('filters empty cache reads with hasData and skips null/undefined reads', async () => {
    const queryClient = trackClient(createTestQueryClient());
    const emptyKey = ['tasks', 'tags'] as const;
    const nullKey = ['tasks', 'detail', 'missing'] as const;
    const undefinedKey = ['tasks', 'detail', 'absent'] as const;
    const populatedKey = ['tasks', 'stages'] as const;

    const emptyHasData = jest.fn((items: readonly string[]) => items.length > 0);
    const nullHasData = jest.fn(() => true);

    await render(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: emptyKey,
            read: async () => [] as readonly string[],
            hasData: emptyHasData,
          }}
        />
        <SeedProbe
          options={{
            enabled: true,
            queryKey: nullKey,
            read: async () => null as string | null,
            hasData: nullHasData,
          }}
        />
        <SeedProbe
          options={{
            enabled: true,
            queryKey: undefinedKey,
            read: async () => undefined as string | undefined,
            hasData: nullHasData,
          }}
        />
        <SeedProbe
          options={{
            enabled: true,
            queryKey: populatedKey,
            read: async () => ['Inbox', 'Done'] as readonly string[],
            hasData: (items) => items.length > 0,
          }}
        />
      </QueryClientProvider>,
    );

    expect(emptyHasData).toHaveBeenCalledWith([]);
    expect(nullHasData).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(emptyKey)).toBeUndefined();
    expect(queryClient.getQueryData(nullKey)).toBeUndefined();
    expect(queryClient.getQueryData(undefinedKey)).toBeUndefined();
    expect(queryClient.getQueryData(populatedKey)).toEqual(['Inbox', 'Done']);
    expect(queryClient.getQueryState(populatedKey)?.dataUpdatedAt).toBe(0);
  });

  it('re-triggers seeding when seedVersion changes (primitive token or store instance) and cancels superseded in-flight reads', async () => {
    const queryClient = trackClient(createTestQueryClient());
    const queryKey = ['tasks', 'view', 'today'] as const;

    // 1. Primitive seedVersion token (e.g. prerequisite metadata hydrating).
    let readCount = 0;
    const firstRead = createDeferred<readonly string[]>();
    const secondRead = createDeferred<readonly string[]>();
    const readForVersion =
      (deferred: ReturnType<typeof createDeferred<readonly string[]>>) => () => {
        readCount += 1;
        return deferred.promise;
      };

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: [...queryKey],
            seedVersion: '0:0',
            read: readForVersion(firstRead),
            hasData: (items) => items.length > 0,
          }}
        />
      </QueryClientProvider>,
    );

    expect(readCount).toBe(1);

    // Re-rendering with a fresh structurally equal queryKey and unchanged seedVersion does not re-read.
    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: [...queryKey],
            seedVersion: '0:0',
            read: readForVersion(firstRead),
            hasData: (items) => items.length > 0,
          }}
        />
      </QueryClientProvider>,
    );
    expect(readCount).toBe(1);

    // Changing seedVersion cancels the superseded in-flight read and starts a fresh one.
    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: [...queryKey],
            seedVersion: '1:3',
            read: readForVersion(secondRead),
            hasData: (items) => items.length > 0,
          }}
        />
      </QueryClientProvider>,
    );
    expect(readCount).toBe(2);

    // Superseded first read resolves late and must be ignored.
    await act(async () => {
      firstRead.resolve(['stale-before-metadata']);
      await firstRead.promise;
    });
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();

    // Second read resolves empty, leaving the query unseeded for a store-instance swap.
    await act(async () => {
      secondRead.resolve([]);
      await secondRead.promise;
    });
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();

    // 2. Store-instance reference change via seedVersion re-triggers seeding with the new store.
    const storeA = { id: 'store-a', read: jest.fn(async () => [] as readonly string[]) };
    const storeB = {
      id: 'store-b',
      read: jest.fn(async () => ['task-from-store-b'] as readonly string[]),
    };

    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey,
            seedVersion: storeA,
            read: () => storeA.read(),
            hasData: (items) => items.length > 0,
          }}
        />
      </QueryClientProvider>,
    );
    expect(storeA.read).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();

    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey,
            seedVersion: storeB,
            read: () => storeB.read(),
            hasData: (items) => items.length > 0,
          }}
        />
      </QueryClientProvider>,
    );
    expect(storeB.read).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(queryKey)).toEqual(['task-from-store-b']);
    expect(queryClient.getQueryState(queryKey)?.dataUpdatedAt).toBe(0);

    // Once seeded (or live), further seedVersion changes do not overwrite or re-read.
    const storeC = {
      id: 'store-c',
      read: jest.fn(async () => ['should-not-overwrite'] as readonly string[]),
    };
    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey,
            seedVersion: storeC,
            read: () => storeC.read(),
          }}
        />
      </QueryClientProvider>,
    );
    expect(storeC.read).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(queryKey)).toEqual(['task-from-store-b']);
  });

  it('cancels an in-flight cache read when unmounted before it resolves', async () => {
    const queryClient = trackClient(createTestQueryClient());
    const queryKey = ['tasks', 'detail', 't-42'] as const;
    const cacheRead = createDeferred<{ id: string }>();

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey,
            read: () => cacheRead.promise,
          }}
        />
      </QueryClientProvider>,
    );

    await view.unmount();

    await act(async () => {
      cacheRead.resolve({ id: 't-42' });
      await cacheRead.promise;
    });

    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
  });

  it('cancels an in-flight cache read when queryKey changes and seeds only the new key', async () => {
    const queryClient = trackClient(createTestQueryClient());
    const keyA = ['mail', 'thread', 'thread-a'] as const;
    const keyB = ['mail', 'thread', 'thread-b'] as const;
    const readA = createDeferred<string>();
    const readB = createDeferred<string>();

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: keyA,
            read: () => readA.promise,
          }}
        />
      </QueryClientProvider>,
    );

    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: keyB,
            read: () => readB.promise,
          }}
        />
      </QueryClientProvider>,
    );

    await act(async () => {
      readA.resolve('stale-thread-a');
      await readA.promise;
    });
    expect(queryClient.getQueryData(keyA)).toBeUndefined();
    expect(queryClient.getQueryData(keyB)).toBeUndefined();

    await act(async () => {
      readB.resolve('cached-thread-b');
      await readB.promise;
    });
    expect(queryClient.getQueryData(keyA)).toBeUndefined();
    expect(queryClient.getQueryData(keyB)).toBe('cached-thread-b');
    expect(queryClient.getQueryState(keyB)?.dataUpdatedAt).toBe(0);
  });

  it('respects enabled toggling and cancels in-flight reads when disabled', async () => {
    const queryClient = trackClient(createTestQueryClient());
    const queryKey = ['tasks', 'counts'] as const;
    const read = jest.fn(() => createDeferred<number>().promise);

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: false,
            queryKey,
            read,
          }}
        />
      </QueryClientProvider>,
    );
    expect(read).not.toHaveBeenCalled();

    const inflight = createDeferred<number>();
    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey,
            read: () => inflight.promise,
          }}
        />
      </QueryClientProvider>,
    );

    // Disable while the read is still pending.
    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: false,
            queryKey,
            read: () => inflight.promise,
          }}
        />
      </QueryClientProvider>,
    );

    await act(async () => {
      inflight.resolve(7);
      await inflight.promise;
    });
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();

    // Re-enabling seeds normally.
    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey,
            read: async () => 12,
          }}
        />
      </QueryClientProvider>,
    );
    expect(queryClient.getQueryData(queryKey)).toBe(12);
    expect(queryClient.getQueryState(queryKey)?.dataUpdatedAt).toBe(0);
  });

  it('swallows both rejected promises and synchronous throws from read() without crashing', async () => {
    const queryClient = trackClient(createTestQueryClient());
    const asyncErrKey = ['tasks', 'async-error'] as const;
    const syncErrKey = ['tasks', 'sync-error'] as const;
    const rejected = createDeferred<string>();

    await render(
      <QueryClientProvider client={queryClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: asyncErrKey,
            read: () => rejected.promise,
          }}
        />
        <SeedProbe
          options={{
            enabled: true,
            queryKey: syncErrKey,
            read: () => {
              throw new Error('sqlite unavailable synchronously');
            },
          }}
        />
      </QueryClientProvider>,
    );

    await act(async () => {
      rejected.reject(new Error('sqlite read failed'));
      await rejected.promise.catch(() => undefined);
    });

    expect(screen.getAllByTestId('seed-probe')).toHaveLength(2);
    expect(queryClient.getQueryData(asyncErrKey)).toBeUndefined();
    expect(queryClient.getQueryData(syncErrKey)).toBeUndefined();
  });

  it('uses context QueryClient by default, prefers explicit queryClient over context, and supports explicit queryClient without a provider', async () => {
    const contextClient = trackClient(createTestQueryClient());
    const explicitClientA = trackClient(createTestQueryClient());
    const explicitClientB = trackClient(createTestQueryClient());
    const contextKey = ['seed', 'context'] as const;
    const overrideKey = ['seed', 'override'] as const;
    const standaloneKey = ['seed', 'standalone'] as const;

    // 1. Context QueryClient when options.queryClient is omitted.
    await render(
      <QueryClientProvider client={contextClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: contextKey,
            read: async () => 'from-context-client',
          }}
        />
      </QueryClientProvider>,
    );
    expect(contextClient.getQueryData(contextKey)).toBe('from-context-client');
    expect(contextClient.getQueryState(contextKey)?.dataUpdatedAt).toBe(0);

    // 2. Explicit queryClient overrides context QueryClient without touching contextClient.
    await render(
      <QueryClientProvider client={contextClient}>
        <SeedProbe
          options={{
            enabled: true,
            queryKey: overrideKey,
            queryClient: explicitClientA,
            read: async () => 'from-explicit-client',
          }}
        />
      </QueryClientProvider>,
    );
    expect(explicitClientA.getQueryData(overrideKey)).toBe('from-explicit-client');
    expect(explicitClientA.getQueryState(overrideKey)?.dataUpdatedAt).toBe(0);
    expect(contextClient.getQueryData(overrideKey)).toBeUndefined();

    // 3. Explicit queryClient works outside any QueryClientProvider and re-seeds when swapped.
    const standalone = await render(
      <SeedProbe
        options={{
          enabled: true,
          queryKey: standaloneKey,
          queryClient: explicitClientA,
          read: async () => 'standalone-a',
        }}
      />,
    );
    expect(explicitClientA.getQueryData(standaloneKey)).toBe('standalone-a');
    expect(explicitClientA.getQueryState(standaloneKey)?.dataUpdatedAt).toBe(0);

    await standalone.rerender(
      <SeedProbe
        options={{
          enabled: true,
          queryKey: standaloneKey,
          queryClient: explicitClientB,
          read: async () => 'standalone-b',
        }}
      />,
    );
    expect(explicitClientB.getQueryData(standaloneKey)).toBe('standalone-b');
    expect(explicitClientB.getQueryState(standaloneKey)?.dataUpdatedAt).toBe(0);
  });
});
