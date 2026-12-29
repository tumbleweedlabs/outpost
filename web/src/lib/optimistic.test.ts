import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { attachQueryPersistence } from '../cache/query-persistence';
import type { QuerySnapshot, UserCacheStore } from '../cache/types';
import { getOptimisticScope } from './optimistic';

interface Item {
  id: string;
  name: string;
  starred: boolean;
}

function makeFakeStore(userID: string): { store: UserCacheStore; puts: QuerySnapshot[] } {
  const puts: QuerySnapshot[] = [];
  const store = {
    userID,
    isDisabled: () => false,
    getGeneration: () => 1,
    getMode: () => 'idb',
    putSnapshot: vi.fn(async (snap: QuerySnapshot) => {
      puts.push(snap);
    }),
  } as unknown as UserCacheStore;
  return { store, puts };
}

describe('getOptimisticScope', () => {
  it('applies optimistic writes without persisting unconfirmed state to IndexedDB, and rolls back cleanly', () => {
    const qc = new QueryClient();
    const userID = 'usr_1';
    const { store, puts } = makeFakeStore(userID);
    const detach = attachQueryPersistence(qc, store);

    const key = ['drive', userID, null, false, undefined] as const;
    qc.setQueryData(key, {
      pages: [{ items: [{ id: 'a', name: 'Alpha.txt', starred: false }] }],
      pageParams: [undefined],
    });
    expect(puts).toHaveLength(1);
    puts.length = 0;

    const scope = getOptimisticScope(qc, `drive:${userID}`);
    const tx = scope.begin({
      prefixes: [['drive', userID]],
      apply: (_qk, data) => {
        const inf = data as { pages: Array<{ items: Item[] }>; pageParams: unknown[] };
        return {
          ...inf,
          pages: inf.pages.map((p) => ({
            ...p,
            items: p.items.map((item) => (item.id === 'a' ? { ...item, starred: true } : item)),
          })),
        };
      },
    });

    // Immediate optimistic update in QueryClient, zero unconfirmed IDB writes.
    const optimistic = qc.getQueryData<{ pages: Array<{ items: Item[] }> }>(key);
    expect(optimistic?.pages[0]?.items[0]?.starred).toBe(true);
    expect(puts).toHaveLength(0);

    // Pure rollback restores QueryClient without writing stale data to IDB.
    tx.rollback();
    const restored = qc.getQueryData<{ pages: Array<{ items: Item[] }> }>(key);
    expect(restored?.pages[0]?.items[0]?.starred).toBe(false);
    expect(puts).toHaveLength(0);
    expect(scope.activeCount()).toBe(0);

    detach();
  });

  it('persists confirmed state to IndexedDB once all overlapping mutations settle', () => {
    const qc = new QueryClient();
    const userID = 'usr_1';
    const { store, puts } = makeFakeStore(userID);
    const detach = attachQueryPersistence(qc, store);

    const key = ['drive', userID, null, false, undefined] as const;
    qc.setQueryData(key, {
      pages: [{ items: [{ id: 'a', name: 'Alpha.txt', starred: false }] }],
      pageParams: [undefined],
    });
    puts.length = 0;

    const scope = getOptimisticScope(qc, `drive:${userID}`);
    const onIdle = vi.fn();
    const tx = scope.begin({
      prefixes: [['drive', userID]],
      apply: (_qk, data) => {
        const inf = data as { pages: Array<{ items: Item[] }>; pageParams: unknown[] };
        return {
          ...inf,
          pages: inf.pages.map((p) => ({
            ...p,
            items: p.items.map((item) => (item.id === 'a' ? { ...item, starred: true } : item)),
          })),
        };
      },
    });
    expect(puts).toHaveLength(0);

    tx.commit({ onIdle });
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(
      qc.getQueryData<{ pages: Array<{ items: Item[] }> }>(key)?.pages[0]?.items[0]?.starred,
    ).toBe(true);
    expect(puts).toHaveLength(1);
    expect((puts[0]!.data as { pages: Array<{ items: Item[] }> }).pages[0]?.items[0]?.starred).toBe(
      true,
    );
    expect(scope.activeCount()).toBe(0);

    detach();
  });

  it('preserves a newer mutation when an older concurrent mutation fails', () => {
    const qc = new QueryClient();
    const key = ['drive', 'usr_1', null, false, undefined] as const;
    qc.setQueryData<Item[]>(key, [
      { id: 'a', name: 'Alpha.txt', starred: false },
      { id: 'b', name: 'Beta.txt', starred: false },
    ]);

    const scope = getOptimisticScope(qc, 'drive:usr_1');
    const idleA = vi.fn();
    const idleB = vi.fn();

    // Older tx1 stars 'a'
    const tx1 = scope.begin({
      prefixes: [['drive', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: true } : i)),
    });
    // Newer tx2 stars 'b'
    const tx2 = scope.begin({
      prefixes: [['drive', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'b' ? { ...i, starred: true } : i)),
    });

    expect(qc.getQueryData<Item[]>(key)).toEqual([
      { id: 'a', name: 'Alpha.txt', starred: true },
      { id: 'b', name: 'Beta.txt', starred: true },
    ]);

    // tx2 succeeds while tx1 is still in flight: onIdle is deferred until tx1 also settles.
    tx2.commit({ onIdle: idleB });
    expect(idleB).not.toHaveBeenCalled();
    expect(qc.getQueryData<Item[]>(key)).toEqual([
      { id: 'a', name: 'Alpha.txt', starred: true },
      { id: 'b', name: 'Beta.txt', starred: true },
    ]);

    // Older tx1 now fails: only 'a' rolls back; 'b' stays starred!
    tx1.rollback({ onIdle: idleA });
    expect(qc.getQueryData<Item[]>(key)).toEqual([
      { id: 'a', name: 'Alpha.txt', starred: false },
      { id: 'b', name: 'Beta.txt', starred: true },
    ]);
    expect(idleB).toHaveBeenCalledTimes(1);
    expect(idleA).toHaveBeenCalledTimes(1);
    expect(scope.activeCount()).toBe(0);
  });

  it('handles rapid double-toggle on the same item when newer fails OR newer confirms before older', () => {
    const qc = new QueryClient();
    const key = ['drive', 'usr_1', null, false, undefined] as const;
    qc.setQueryData<Item[]>(key, [{ id: 'a', name: 'Alpha.txt', starred: false }]);

    const scope = getOptimisticScope(qc, 'drive:usr_1');

    // Case 1: Star (tx1) then unstar (tx2). tx1 succeeds first, tx2 fails -> rolls back to tx1 (true).
    const tx1 = scope.begin({
      prefixes: [['drive', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: true } : i)),
    });
    const tx2 = scope.begin({
      prefixes: [['drive', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: false } : i)),
    });
    expect(qc.getQueryData<Item[]>(key)?.[0]?.starred).toBe(false);

    tx1.commit();
    expect(qc.getQueryData<Item[]>(key)?.[0]?.starred).toBe(false);

    tx2.rollback();
    expect(qc.getQueryData<Item[]>(key)?.[0]?.starred).toBe(true);

    // Case 2: Reset to false; star (tx3) then unstar (tx4), with NEWER tx4 confirming FIRST.
    qc.setQueryData<Item[]>(key, [{ id: 'a', name: 'Alpha.txt', starred: false }]);
    const tx3 = scope.begin({
      prefixes: [['drive', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: true } : i)),
    });
    const tx4 = scope.begin({
      prefixes: [['drive', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: false } : i)),
    });
    expect(qc.getQueryData<Item[]>(key)?.[0]?.starred).toBe(false);

    tx4.commit();
    expect(qc.getQueryData<Item[]>(key)?.[0]?.starred).toBe(false);

    // Older tx3 confirms second -> must fold in start order (tx3 then tx4), staying false!
    tx3.commit();
    expect(qc.getQueryData<Item[]>(key)?.[0]?.starred).toBe(false);

    // Case 3: Star (tx5) then unstar (tx6); tx6 confirms first, then older tx5 fails -> stays false!
    const tx5 = scope.begin({
      prefixes: [['drive', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: true } : i)),
    });
    const tx6 = scope.begin({
      prefixes: [['drive', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: false } : i)),
    });
    tx6.commit();
    tx5.rollback();
    expect(qc.getQueryData<Item[]>(key)?.[0]?.starred).toBe(false);
  });

  it('preserves unrelated queries and mid-transaction external writes (autosave / SSE patches) on commit and rollback', () => {
    const qc = new QueryClient();
    const listKey = ['notes', 'usr_1', 'list'] as const;
    const docKey = ['notes', 'usr_1', 'note', 'n1'] as const;
    qc.setQueryData<Item[]>(listKey, [{ id: 'n1', name: 'Alpha', starred: false }]);
    qc.setQueryData(docKey, { id: 'n1', etag: 'v1', body: 'Initial' });

    const scope = getOptimisticScope(qc, 'drive-notes:usr_1');
    const tx = scope.begin({
      prefixes: [['notes', 'usr_1']],
      apply: (qk, data) => {
        if (qk[2] !== 'list') return data;
        return (data as Item[]).map((i) => (i.id === 'n1' ? { ...i, starred: true } : i));
      },
    });

    // External autosave writes fresher doc while pin transaction is in flight.
    qc.setQueryData(docKey, { id: 'n1', etag: 'v2', body: 'Typed mid-pin' });
    // External SSE patch updates name on the tracked list query while pin is in flight.
    qc.setQueryData<Item[]>(listKey, [{ id: 'n1', name: 'Alpha SSE', starred: true }]);

    tx.commit();
    expect(qc.getQueryData(docKey)).toEqual({ id: 'n1', etag: 'v2', body: 'Typed mid-pin' });
    expect(qc.getQueryData<Item[]>(listKey)).toEqual([
      { id: 'n1', name: 'Alpha SSE', starred: true },
    ]);

    // Same protection on rollback: external doc write survives untouched!
    const tx2 = scope.begin({
      prefixes: [['notes', 'usr_1']],
      apply: (qk, data) => {
        if (qk[2] !== 'list') return data;
        return (data as Item[]).map((i) => (i.id === 'n1' ? { ...i, starred: false } : i));
      },
    });
    qc.setQueryData(docKey, { id: 'n1', etag: 'v3', body: 'Autosaved before rollback' });
    tx2.rollback();
    expect(qc.getQueryData(docKey)).toEqual({
      id: 'n1',
      etag: 'v3',
      body: 'Autosaved before rollback',
    });
  });

  it('does not cancel first loads with no cached data, and restarts cancelled refetches on idle even after rollback', async () => {
    const qc = new QueryClient();
    const firstLoadKey = ['drive', 'usr_1', 'first-load'] as const;
    const cachedKey = ['drive', 'usr_1', 'cached'] as const;
    qc.setQueryData<Item[]>(cachedKey, [{ id: 'a', name: 'Alpha.txt', starred: false }]);

    let resolveFirstLoad!: (value: Item[]) => void;
    let firstLoadAborted = false;
    const firstLoadPromise = qc.fetchQuery({
      queryKey: firstLoadKey,
      queryFn: ({ signal }) =>
        new Promise<Item[]>((resolve) => {
          signal.addEventListener('abort', () => {
            firstLoadAborted = true;
          });
          resolveFirstLoad = resolve;
        }),
    });

    let cachedFetchCount = 0;
    let cachedAborted = false;
    void qc
      .fetchQuery({
        queryKey: cachedKey,
        queryFn: ({ signal }) => {
          cachedFetchCount += 1;
          if (cachedFetchCount === 1) {
            return new Promise<Item[]>((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                cachedAborted = true;
                reject(new DOMException('Aborted', 'AbortError'));
              });
            });
          }
          return Promise.resolve([{ id: 'a', name: 'Refreshed.txt', starred: false }]);
        },
      })
      .catch(() => {});

    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const scope = getOptimisticScope(qc, 'drive:usr_1');
    const tx = scope.begin({
      prefixes: [['drive', 'usr_1']],
      apply: (qk, data) => {
        if (qk[2] !== 'cached') return data;
        return (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: true } : i));
      },
    });

    expect(firstLoadAborted).toBe(false);
    expect(cachedAborted).toBe(true);

    tx.rollback();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: cachedKey, exact: true });

    resolveFirstLoad([{ id: 'b', name: 'Loaded.txt', starred: false }]);
    await expect(firstLoadPromise).resolves.toEqual([
      { id: 'b', name: 'Loaded.txt', starred: false },
    ]);
  });

  it('never resurrects wiped queries or confirmedEntries if QueryClient was cleared mid-flight', () => {
    const qc = new QueryClient();
    const key = ['contacts', 'usr_1', 'list'] as const;
    const newCardKey = ['contacts', 'usr_1', 'card', 'cnt_new'] as const;
    qc.setQueryData<Item[]>(key, [{ id: 'a', name: 'Alpha', starred: false }]);

    const scope = getOptimisticScope(qc, 'contacts:usr_1');
    const onIdle = vi.fn();
    const tx = scope.begin({
      prefixes: [['contacts', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: true } : i)),
    });

    // Simulate sign-out / cross-tab terminal wipe clearing QueryClient.
    qc.clear();

    tx.commit({
      confirmedEntries: [{ queryKey: newCardKey, data: { id: 'cnt_new', name: 'Leaked' } }],
      onIdle,
    });
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(qc.getQueryData(newCardKey)).toBeUndefined();
    expect(onIdle).not.toHaveBeenCalled();

    // Also verify rollback after clear does not resurrect data.
    qc.setQueryData<Item[]>(key, [{ id: 'a', name: 'Alpha', starred: false }]);
    const tx2 = scope.begin({
      prefixes: [['contacts', 'usr_1']],
      apply: (_qk, data) =>
        (data as Item[]).map((i) => (i.id === 'a' ? { ...i, starred: true } : i)),
    });
    qc.clear();
    tx2.rollback({ onIdle });
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(onIdle).not.toHaveBeenCalled();
  });

  it('serializes overlapping entity keys in strict FIFO order via scope.serialize', async () => {
    const qc = new QueryClient();
    const scope = getOptimisticScope(qc, 'drive:usr_1');
    const order: string[] = [];

    let finishFirst!: () => void;
    const first = scope.serialize('item:a', () => {
      order.push('start-1');
      return new Promise<void>((resolve) => {
        finishFirst = () => {
          order.push('end-1');
          resolve();
        };
      });
    });

    const second = scope.serialize('item:a', async () => {
      order.push('start-2');
      order.push('end-2');
    });

    await Promise.resolve();
    expect(order).toEqual(['start-1']);

    finishFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });
});
