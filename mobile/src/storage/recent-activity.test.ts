import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  MAX_RECENT_OPENED_ITEMS,
  MAX_RECENT_SEARCHES,
  clearRecentActivity,
  clearRecentOpenedItems,
  clearRecentSearches,
  listRecentOpenedItems,
  listRecentSearches,
  openMobileStorage,
  recordRecentOpenedItem,
  recordRecentSearch,
  removeRecentOpenedItem,
  removeRecentSearch,
} from './index';
import { createNodeSqliteDriver, createNodeStorageFilesystem } from './node-sqlite-adapter';
import type { StorageRootPaths } from './paths';

describe('Per-device recent searches & recently opened items (cache.db)', () => {
  let tempDir: string;
  let roots: StorageRootPaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-recent-'));
    roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('stores per-device recent searches (max 6) and recently opened items (max 15) inside cache.db and clears on explicit clear, clearCache(), and sign-out', async () => {
    expect(MAX_RECENT_SEARCHES).toBe(6);
    expect(MAX_RECENT_OPENED_ITEMS).toBe(15);

    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    try {
      // Blank query is ignored.
      expect(await recordRecentSearch(storage.cache, { query: '   ' })).toBeNull();

      // Insert 8 searches -> retains newest 6.
      for (let i = 1; i <= 8; i += 1) {
        await recordRecentSearch(storage.cache, {
          query: `Query ${i}`,
          scope: i % 2 === 0 ? 'mail' : 'all',
          searchedAt: `2026-12-19T10:00:0${i}.000Z`,
        });
      }
      const afterEight = await listRecentSearches(storage.cache);
      expect(afterEight.map((r) => r.query)).toEqual([
        'Query 8',
        'Query 7',
        'Query 6',
        'Query 5',
        'Query 4',
        'Query 3',
      ]);

      // Re-searching an existing query (case/whitespace variant) deduplicates and bumps to top.
      await recordRecentSearch(storage.cache, {
        query: '  query   4 ',
        scope: 'contacts',
        searchedAt: '2026-12-19T10:01:00.000Z',
      });
      const afterBump = await listRecentSearches(storage.cache);
      expect(afterBump).toHaveLength(6);
      expect(afterBump[0]).toEqual({
        query: 'query 4',
        scope: 'contacts',
        searchedAt: '2026-12-19T10:01:00.000Z',
      });

      // Remove one search and verify explicit clearRecentSearches.
      await removeRecentSearch(storage.cache, 'QUERY 7');
      expect((await listRecentSearches(storage.cache)).map((r) => r.query)).not.toContain(
        'Query 7',
      );
      await clearRecentSearches(storage.cache);
      expect(await listRecentSearches(storage.cache)).toEqual([]);

      // Insert 17 opened items -> retains newest 15.
      for (let i = 1; i <= 17; i += 1) {
        const padded = String(i).padStart(2, '0');
        await recordRecentOpenedItem(storage.cache, {
          pillar: i % 2 === 0 ? 'contacts' : 'mail',
          itemId: `itm_${padded}`,
          title: `Item ${padded}`,
          subtitle: `Sub ${padded}`,
          route: i % 2 === 0 ? `/contacts/${padded}` : `/email/${padded}`,
          metadata: { seq: i },
          openedAt: `2026-12-19T11:00:${padded}.000Z`,
        });
      }
      const recentItems = await listRecentOpenedItems(storage.cache);
      expect(recentItems).toHaveLength(15);
      expect(recentItems[0]?.itemId).toBe('itm_17');
      expect(recentItems[14]?.itemId).toBe('itm_03');

      // Re-opening an older item bumps it to top and updates metadata without duplicating.
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: 'itm_05',
        title: 'Item 05 Updated',
        subtitle: 'Updated',
        metadata: { seq: 500 },
        openedAt: '2026-12-19T11:05:00.000Z',
      });
      const afterReopen = await listRecentOpenedItems(storage.cache);
      expect(afterReopen).toHaveLength(15);
      expect(afterReopen[0]).toMatchObject({
        pillar: 'mail',
        itemId: 'itm_05',
        title: 'Item 05 Updated',
        metadata: { seq: 500 },
      });

      // Pillar filtering & single-item removal.
      const onlyContacts = await listRecentOpenedItems(storage.cache, { pillar: 'contacts' });
      expect(onlyContacts.every((item) => item.pillar === 'contacts')).toBe(true);
      await removeRecentOpenedItem(storage.cache, 'mail', 'itm_05');
      expect((await listRecentOpenedItems(storage.cache)).map((i) => i.itemId)).not.toContain(
        'itm_05',
      );

      // Explicit Unified Search Clear button wipes both searches and opened items.
      await recordRecentSearch(storage.cache, { query: 'keep before clear' });
      await clearRecentActivity(storage.cache);
      expect(await listRecentSearches(storage.cache)).toEqual([]);
      expect(await listRecentOpenedItems(storage.cache)).toEqual([]);

      // Re-seed and verify clearCache() wipes both while keeping durable.db intact.
      await storage.durable.enqueuePendingChange({
        id: 'chg_keep_on_clear_cache',
        itemKey: 'mail:draft_keep',
        entityType: 'mail_draft',
        entityId: 'draft_keep',
        action: 'mail.send',
        payload: {},
        idempotencyKey: 'idem-keep-recent',
      });
      await recordRecentSearch(storage.cache, { query: 'before clear cache' });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'contacts',
        itemId: 'cnt_1',
        title: 'Maya Lin',
      });
      await storage.clearCache();
      expect(await listRecentSearches(storage.cache)).toEqual([]);
      expect(await listRecentOpenedItems(storage.cache)).toEqual([]);
      expect((await storage.durable.getPendingChangeById('chg_keep_on_clear_cache'))?.id).toBe(
        'chg_keep_on_clear_cache',
      );

      // Re-seed, clearRecentOpenedItems works independently, and wipeScope() (sign-out) wipes all.
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: 'msg_99',
        title: 'Thread 99',
      });
      await clearRecentOpenedItems(storage.cache);
      expect(await listRecentOpenedItems(storage.cache)).toEqual([]);

      await recordRecentSearch(storage.cache, { query: 'before signout' });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: 'msg_signout',
        title: 'Signout thread',
      });
      await storage.wipeScope();
    } finally {
      await storage.close();
    }

    // Reopening after sign-out wipe starts with an empty cache.db.
    const afterSignOut = await openMobileStorage({ roots, scope, driver, filesystem });
    try {
      expect(await listRecentSearches(afterSignOut.cache)).toEqual([]);
      expect(await listRecentOpenedItems(afterSignOut.cache)).toEqual([]);
    } finally {
      await afterSignOut.close();
    }
  });
});
