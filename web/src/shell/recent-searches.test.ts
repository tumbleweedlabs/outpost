import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetForTesting, workspaceSessionHost } from '../session/host';
import {
  MAX_RECENT_SEARCHES,
  addRecentSearchEntry,
  clearRecentSearches,
  normalizeRecentSearches,
  readRecentSearches,
  recentSearchesStorageKey,
  recordRecentSearch,
  removeRecentSearchEntry,
  type RecentSearchEntry,
} from './recent-searches';

describe('recent-searches', () => {
  it('scopes the storage key per user', () => {
    expect(recentSearchesStorageKey('usr_1')).toBe('outpost.search.recent.usr_1');
    expect(recentSearchesStorageKey('usr_2')).not.toBe(recentSearchesStorageKey('usr_1'));
  });

  it('adds normalized queries newest-first and deduplicates case-insensitively', () => {
    let items: RecentSearchEntry[] = [];
    items = addRecentSearchEntry(items, '  ridgeline  ');
    items = addRecentSearchEntry(items, 'quarterly invoice');
    items = addRecentSearchEntry(items, 'RIDGELINE');
    expect(items).toEqual([{ query: 'RIDGELINE' }, { query: 'quarterly invoice' }]);
  });

  it('ignores blank queries and > commands', () => {
    let items: RecentSearchEntry[] = [{ query: 'existing' }];
    expect(addRecentSearchEntry(items, '   ')).toEqual(items);
    expect(addRecentSearchEntry(items, '> today')).toEqual(items);
    expect(addRecentSearchEntry(items, '  >sidebar')).toEqual(items);
  });

  it('keeps distinct scope entries and preserves valid scopes', () => {
    let items: RecentSearchEntry[] = [];
    items = addRecentSearchEntry(items, 'invoice', 'mail');
    items = addRecentSearchEntry(items, 'invoice');
    items = addRecentSearchEntry(items, 'invoice', 'mail');
    expect(items).toEqual([{ query: 'invoice', scope: 'mail' }, { query: 'invoice' }]);
  });

  it('caps the list at MAX_RECENT_SEARCHES', () => {
    let items: RecentSearchEntry[] = [];
    for (let i = 1; i <= MAX_RECENT_SEARCHES + 4; i++) {
      items = addRecentSearchEntry(items, `query ${i}`);
    }
    expect(items).toHaveLength(MAX_RECENT_SEARCHES);
    expect(items[0]?.query).toBe(`query ${MAX_RECENT_SEARCHES + 4}`);
    expect(items.at(-1)?.query).toBe('query 5');
  });

  it('removes a single entry cleanly', () => {
    const items: RecentSearchEntry[] = [
      { query: 'invoice', scope: 'mail' },
      { query: 'invoice' },
      { query: 'ridgeline' },
    ];
    expect(removeRecentSearchEntry(items, 'INVOICE', 'mail')).toEqual([
      { query: 'invoice' },
      { query: 'ridgeline' },
    ]);
  });

  it('drops corrupted or invalid stored values gracefully', () => {
    expect(normalizeRecentSearches(null)).toEqual([]);
    expect(normalizeRecentSearches('bad')).toEqual([]);
    expect(
      normalizeRecentSearches([
        { query: '  alpha ' },
        { query: '' },
        { query: '> cmd' },
        { query: 'beta', scope: 'drive' },
        { query: 'gamma', scope: 'not-a-pillar' },
        { query: 'ALPHA' },
        42,
      ]),
    ).toEqual([{ query: 'alpha' }, { query: 'beta', scope: 'drive' }, { query: 'gamma' }]);
  });

  describe('session storage policy and StorageParticipant cleanup', () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, val: string) => {
        store.set(key, val);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => store.clear(),
      get length() {
        return store.size;
      },
      key: (idx: number) => [...store.keys()][idx] ?? null,
    };

    beforeEach(() => {
      store.clear();
      vi.stubGlobal('localStorage', fakeStorage);
      resetForTesting();
      clearRecentSearches('usr_alice');
    });

    afterEach(() => {
      resetForTesting();
      vi.unstubAllGlobals();
    });

    it('keeps recent searches in memory when persistent storage is disallowed and clears via StorageParticipant', async () => {
      const session = workspaceSessionHost.openSession({
        userID: 'usr_alice',
        isSharedDevice: true,
        transport: { queryClient: new QueryClient() },
      });
      try {
        recordRecentSearch('usr_alice', 'confidential query', 'notes');
        expect(fakeStorage.length).toBe(0);
        expect(readRecentSearches('usr_alice')).toEqual([
          { query: 'confidential query', scope: 'notes' },
        ]);

        await session.clearDeviceCache({ disableCache: true, reason: 'shared_device' });
        expect(readRecentSearches('usr_alice')).toEqual([]);
      } finally {
        session.dispose();
      }
    });
  });
});
