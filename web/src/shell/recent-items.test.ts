import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetForTesting, workspaceSessionHost } from '../session/host';
import {
  MAX_RECENT_ITEMS,
  RECENT_ITEM_KINDS,
  addRecentItemEntry,
  clearRecentItems,
  isRecentItemKind,
  normalizeRecentItems,
  readRecentItems,
  recentItemsStorageKey,
  recordRecentItem,
  removeRecentItem,
  removeRecentItemEntry,
  type RecentItem,
} from './recent-items';

describe('recent-items', () => {
  it('scopes the storage key per user', () => {
    expect(recentItemsStorageKey('usr_alice')).toBe('outpost.recent.items.usr_alice');
    expect(recentItemsStorageKey('usr_bob')).not.toBe(recentItemsStorageKey('usr_alice'));
  });

  it('validates all 6 pillar kinds', () => {
    expect(RECENT_ITEM_KINDS).toEqual(['email', 'event', 'note', 'file', 'contact', 'task']);
    for (const kind of RECENT_ITEM_KINDS) {
      expect(isRecentItemKind(kind)).toBe(true);
    }
    expect(isRecentItemKind('folder')).toBe(false);
    expect(isRecentItemKind(null)).toBe(false);
  });

  it('adds items newest-first, deduplicates by kind+id, and updates metadata on revisit', () => {
    let items: RecentItem[] = [];
    items = addRecentItemEntry(items, {
      kind: 'note',
      id: 'itm_1',
      title: '  Launch Plan  ',
      subtitle: 'Notes/Launch Plan.md',
      openedAt: 1000,
    });
    items = addRecentItemEntry(items, {
      kind: 'task',
      id: 'tsk_1',
      title: 'Ship links',
      taskRef: 'T-01',
      openedAt: 2000,
    });
    items = addRecentItemEntry(items, {
      kind: 'note',
      id: 'itm_1',
      title: 'Launch Plan v2',
      subtitle: 'Notes/Launch Plan v2.md',
      openedAt: 3000,
    });

    expect(items).toEqual([
      {
        kind: 'note',
        id: 'itm_1',
        title: 'Launch Plan v2',
        subtitle: 'Notes/Launch Plan v2.md',
        openedAt: 3000,
      },
      {
        kind: 'task',
        id: 'tsk_1',
        title: 'Ship links',
        taskRef: 'T-01',
        openedAt: 2000,
      },
    ]);
  });

  it('keeps distinct items that share an id across different kinds', () => {
    let items: RecentItem[] = [];
    items = addRecentItemEntry(items, {
      kind: 'note',
      id: 'itm_shared',
      title: 'Shared Note',
      openedAt: 100,
    });
    items = addRecentItemEntry(items, {
      kind: 'file',
      id: 'itm_shared',
      title: 'Shared File',
      openedAt: 200,
    });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.kind)).toEqual(['file', 'note']);
  });

  it('ignores blank id or title', () => {
    const existing: RecentItem[] = [
      { kind: 'email', id: 'msg_1', title: 'Invoice', openedAt: 100 },
    ];
    expect(
      addRecentItemEntry(existing, { kind: 'email', id: '  ', title: 'Invoice', openedAt: 200 }),
    ).toEqual(existing);
    expect(
      addRecentItemEntry(existing, { kind: 'email', id: 'msg_2', title: '   ', openedAt: 200 }),
    ).toEqual(existing);
  });

  it('caps the MRU list at MAX_RECENT_ITEMS (15)', () => {
    expect(MAX_RECENT_ITEMS).toBe(15);
    let items: RecentItem[] = [];
    for (let i = 1; i <= MAX_RECENT_ITEMS + 5; i++) {
      items = addRecentItemEntry(items, {
        kind: 'note',
        id: `itm_${i}`,
        title: `Note ${i}`,
        openedAt: i * 1000,
      });
    }
    expect(items).toHaveLength(MAX_RECENT_ITEMS);
    expect(items[0]?.id).toBe('itm_20');
    expect(items.at(-1)?.id).toBe('itm_6');
  });

  it('removes a single entry cleanly by kind+id', () => {
    const items: RecentItem[] = [
      { kind: 'note', id: 'itm_1', title: 'Note 1', openedAt: 300 },
      { kind: 'file', id: 'itm_1', title: 'File 1', openedAt: 200 },
      { kind: 'contact', id: 'cnt_1', title: 'Dana', openedAt: 100 },
    ];
    expect(removeRecentItemEntry(items, 'note', 'itm_1')).toEqual([
      { kind: 'file', id: 'itm_1', title: 'File 1', openedAt: 200 },
      { kind: 'contact', id: 'cnt_1', title: 'Dana', openedAt: 100 },
    ]);
  });

  it('removes a task entry by T- ref as well as tsk_ id', () => {
    const items: RecentItem[] = [
      { kind: 'task', id: 'tsk_1', taskRef: 'T-01', title: 'First task', openedAt: 300 },
      { kind: 'task', id: 'tsk_2', taskRef: 'T-12', title: 'Second task', openedAt: 200 },
    ];
    expect(removeRecentItemEntry(items, 'task', 't-1')).toEqual([
      { kind: 'task', id: 'tsk_2', taskRef: 'T-12', title: 'Second task', openedAt: 200 },
    ]);
    expect(removeRecentItemEntry(items, 'task', 'T-012')).toEqual([
      { kind: 'task', id: 'tsk_1', taskRef: 'T-01', title: 'First task', openedAt: 300 },
    ]);
  });

  it('drops corrupted or invalid stored values gracefully', () => {
    expect(normalizeRecentItems(null)).toEqual([]);
    expect(normalizeRecentItems('bad')).toEqual([]);
    expect(
      normalizeRecentItems([
        {
          kind: 'contact',
          id: 'cnt_1',
          title: ' Dana Whitfield ',
          subtitle: 'dana@example.com',
          openedAt: 500,
        },
        { kind: 'invalid', id: 'x', title: 'Nope', openedAt: 400 },
        { kind: 'note', id: '', title: 'Missing ID', openedAt: 300 },
        { kind: 'note', id: 'itm_1', title: '   ', openedAt: 200 },
        { kind: 'contact', id: 'cnt_1', title: 'Duplicate Dana', openedAt: 100 },
        { kind: 'task', id: 'tsk_2', title: 'Fix bug', taskRef: 'T-02', openedAt: 'bad' },
        42,
      ]),
    ).toEqual([
      {
        kind: 'contact',
        id: 'cnt_1',
        title: 'Dana Whitfield',
        subtitle: 'dana@example.com',
        openedAt: 500,
      },
      { kind: 'task', id: 'tsk_2', title: 'Fix bug', taskRef: 'T-02', openedAt: 0 },
    ]);
  });

  describe('localStorage persistence per user', () => {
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
      clearRecentItems('usr_alice');
      clearRecentItems('usr_bob');
    });

    afterEach(() => {
      resetForTesting();
      vi.unstubAllGlobals();
    });

    it('isolates recent items per user and supports record, remove, and clear', () => {
      recordRecentItem('usr_alice', { kind: 'note', id: 'itm_1', title: 'Alice Note' });
      recordRecentItem('usr_alice', {
        kind: 'event',
        id: 'evt_1',
        title: 'Standup',
        subtitle: '2026-12-07',
      });
      recordRecentItem('usr_bob', { kind: 'contact', id: 'cnt_1', title: 'Bob Contact' });

      expect(readRecentItems('usr_alice').map((i) => `${i.kind}:${i.id}`)).toEqual([
        'event:evt_1',
        'note:itm_1',
      ]);
      expect(readRecentItems('usr_bob').map((i) => `${i.kind}:${i.id}`)).toEqual(['contact:cnt_1']);

      removeRecentItem('usr_alice', 'event', 'evt_1');
      expect(readRecentItems('usr_alice').map((i) => `${i.kind}:${i.id}`)).toEqual(['note:itm_1']);

      clearRecentItems('usr_alice');
      expect(readRecentItems('usr_alice')).toEqual([]);
      expect(readRecentItems('usr_bob')).toHaveLength(1);
    });

    it('keeps recent items in memory when persistent storage is disallowed and clears via StorageParticipant', async () => {
      const session = workspaceSessionHost.openSession({
        userID: 'usr_alice',
        isSharedDevice: true,
        transport: { queryClient: new QueryClient() },
      });
      try {
        recordRecentItem('usr_alice', { kind: 'note', id: 'itm_secret', title: 'Private Note' });
        expect(fakeStorage.length).toBe(0);
        expect(readRecentItems('usr_alice').map((i) => i.id)).toEqual(['itm_secret']);

        await session.clearDeviceCache({ disableCache: true, reason: 'shared_device' });
        expect(readRecentItems('usr_alice')).toEqual([]);
      } finally {
        session.dispose();
      }
    });
  });
});
