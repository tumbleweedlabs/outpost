/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import type {
  CalendarEventDocument,
  CalendarEventResource,
  CalendarResource,
} from '../../calendar-primitives/types';
import { openCacheDatabase, serializeCacheFtsWrite } from '../../storage/cache-db';
import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';
import { listRecentOpenedItems, recordRecentOpenedItem } from '../../storage/recent-activity';
import type { SqliteDatabase, SqliteDatabaseDriver } from '../../storage/types';
import {
  createDiskFullGuard,
  createStoreCoreBundle,
  createSyncReconcileCoordinator,
  type StoreSyncChange,
} from '../core/index';
import {
  createDeferred,
  createStoreCoreTestContext,
  createStrictSyncReconcileStoreDelegates,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createOfflineSearchStore } from '../search';
import {
  CALENDAR_CACHED_CALENDARS_KEY,
  createCalendarReadThroughStore,
  type CalendarReadThroughStore,
} from './index';

function jsonResponse(
  body: unknown,
  init?: { readonly status?: number; readonly headers?: Record<string, string> },
): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
}

function makeCalendar(
  overrides: Partial<CalendarResource> & { readonly id: string; readonly name: string },
): CalendarResource {
  return {
    slug: overrides.id,
    color: '#3b82f6',
    order: 0,
    hidden: false,
    read_only: false,
    dav_exposed: false,
    etag: `etag_${overrides.id}`,
    ...overrides,
  };
}

function makeOccurrence(
  overrides: Partial<CalendarEventResource> & {
    readonly id: string;
    readonly start: string;
    readonly end: string;
  },
): CalendarEventResource {
  return {
    calendar_id: 'cal_work',
    summary: `Event ${overrides.id}`,
    editable_start: true,
    recurring: false,
    etag: `"etag-${overrides.id}"`,
    ...overrides,
  };
}

function makeEventDoc(
  overrides: Partial<CalendarEventDocument> & { readonly id: string },
): CalendarEventDocument {
  return {
    calendar_id: 'cal_work',
    summary: `Event ${overrides.id}`,
    start: '2026-12-10T15:00:00Z',
    end: '2026-12-10T16:00:00Z',
    wall_start: '2026-12-10T15:00:00',
    wall_end: '2026-12-10T16:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: `"doc-${overrides.id}-1"`,
    icalendar: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR',
    alarm_offsets: null,
    other_alarms: 0,
    attendees: null,
    can_counter: false,
    ...overrides,
  };
}

interface ReconcileHarness {
  readonly env: StoreCoreTestContext;
  readonly store: CalendarReadThroughStore;
  readonly search: ReturnType<typeof createOfflineSearchStore>;
  readonly backgroundErrors: unknown[];
  setHandler(fn: (url: URL, init: RequestInit | undefined) => Promise<Response> | Response): void;
}

async function createHarness(options?: {
  readonly nowMs?: () => number;
}): Promise<ReconcileHarness> {
  const backgroundErrors: unknown[] = [];
  let handler: (url: URL, init: RequestInit | undefined) => Promise<Response> | Response = (
    url,
  ) => {
    throw new Error(`Unhandled test HTTP request: ${url.toString()}`);
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(new URL(rawUrl), init);
  };

  const env = await createStoreCoreTestContext({
    fetchImpl,
    coreBundleOptions: {
      onBackgroundError: (error) => {
        backgroundErrors.push(error);
      },
    },
  });
  const apiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
    fetch: fetchImpl,
  });
  const backgroundApiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'bg-token' },
    fetch: fetchImpl,
  });

  const store = createCalendarReadThroughStore({
    core: env.core,
    apiClient,
    backgroundApiClient,
    getPreferences: env.ctx.getPreferences,
    nowMs: options?.nowMs,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
  });
  const search = createOfflineSearchStore({ cache: env.cache });

  return {
    env,
    store,
    search,
    backgroundErrors,
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('CalendarReadThroughStore — local projections, search-hit ingestion & sync reconciliation (#1715)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(options?: { readonly nowMs?: () => number }): Promise<ReconcileHarness> {
    const h = await createHarness(options);
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()!.cleanup();
    }
  });

  describe('Slice 1: captureFenceToken, captureGeneration, upsertCachedEventDocuments & upsertCachedOccurrences', () => {
    it('upserts event documents & occurrences into bulk + FTS5 with auto calendar_name resolution, freshness ordering, and event+calendar fences', async () => {
      let clockMs = Date.parse('2026-12-20T10:00:00.000Z');
      const { env, store, search, setHandler } = await setup({ nowMs: () => clockMs });

      // Seed cached Calendars so auto calendar_name resolution populates calendar_search_items.
      setHandler((url) => {
        if (url.pathname === '/api/v1/calendars') {
          return jsonResponse({
            items: [
              makeCalendar({ id: 'cal_work', name: 'Work Calendar' }),
              makeCalendar({ id: 'cal_home', name: 'Home Calendar' }),
            ],
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });
      await store.fetchCalendars();

      expect(store.captureGeneration()).toBe(0);
      const tokenBefore = store.captureFenceToken();
      expect(tokenBefore).toBeGreaterThan(0);

      // 1. Upsert event documents (auto calendar_name + bulk + FTS5)
      const doc1 = makeEventDoc({
        id: 'evt_doc_1',
        calendar_id: 'cal_work',
        summary: 'Quarterly Architecture Review',
        location: 'Room 4B',
        description: 'Deep dive into mobile stores',
        attendees: ['alice@example.com'],
        etag: '"doc-v2"',
      });
      const docRes = await store.upsertCachedEventDocuments([doc1], {
        now: '2026-12-20T10:05:00.000Z',
      });
      expect(docRes.ok).toBe(true);
      expect(docRes.writtenCount).toBe(1);

      expect((await store.readEventDetail('evt_doc_1'))?.summary).toBe(
        'Quarterly Architecture Review',
      );
      const docHits = await search.searchCalendar('Architecture');
      expect(docHits).toHaveLength(1);
      expect(docHits[0]?.calendarName).toBe('Work Calendar');
      expect(docHits[0]?.location).toBe('Room 4B');

      // Stale older-watermark upsert MUST NOT overwrite the newer cached event document.
      const staleDocRes = await store.upsertCachedEventDocuments(
        [
          makeEventDoc({
            id: 'evt_doc_1',
            calendar_id: 'cal_work',
            summary: 'Stale Old Summary',
            etag: '"doc-v1"',
          }),
        ],
        { now: '2026-12-20T10:01:00.000Z' },
      );
      expect(staleDocRes.ok).toBe(true);
      expect(staleDocRes.writtenCount).toBe(0);
      expect((await store.readEventDetail('evt_doc_1'))?.summary).toBe(
        'Quarterly Architecture Review',
      );

      // 2. Upsert occurrences into calendar_cached_occurrences + calendar_search_items
      const occ1 = makeOccurrence({
        id: 'evt_occ_1',
        calendar_id: 'cal_home',
        summary: 'Family Dinner Reservation',
        start: '2026-12-22T18:00:00Z',
        end: '2026-12-22T20:00:00Z',
        etag: '"occ-v1"',
      });
      const occRes = await store.upsertCachedOccurrences([occ1], {
        timezone: 'UTC',
        now: '2026-12-20T10:06:00.000Z',
      });
      expect(occRes.ok).toBe(true);
      expect(occRes.writtenCount).toBe(1);

      const range = await store.readOccurrencesRange({
        start: '2026-12-21',
        end: '2026-12-24',
        timezone: 'UTC',
      });
      expect(range.items.map((o) => o.id)).toEqual(['evt_occ_1']);
      const occHits = await search.searchCalendar('Family Dinner');
      expect(occHits).toHaveLength(1);
      expect(occHits[0]?.calendarName).toBe('Home Calendar');

      // 3. Fenced eventId and calendarId drop stale writes when fetchToken predates fence
      const staleToken = store.captureFenceToken();
      env.core.fences.fenceId('calendar', 'evt_fenced');
      env.core.fences.fenceId('calendar', 'cal_fenced');

      const fencedDocRes = await store.upsertCachedEventDocuments(
        [
          makeEventDoc({ id: 'evt_fenced', calendar_id: 'cal_work', summary: 'Blocked By Event' }),
          makeEventDoc({ id: 'evt_in_cal', calendar_id: 'cal_fenced', summary: 'Blocked By Cal' }),
        ],
        { fetchToken: staleToken },
      );
      expect(fencedDocRes.ok).toBe(true);
      expect(fencedDocRes.writtenCount).toBe(0);
      expect(await store.readEventDetail('evt_fenced')).toBeNull();
      expect(await store.readEventDetail('evt_in_cal')).toBeNull();

      const fencedOccRes = await store.upsertCachedOccurrences(
        [
          makeOccurrence({
            id: 'evt_fenced',
            calendar_id: 'cal_work',
            start: '2026-12-22T10:00:00Z',
            end: '2026-12-22T11:00:00Z',
          }),
          makeOccurrence({
            id: 'evt_occ_cal_fenced',
            calendar_id: 'cal_fenced',
            start: '2026-12-22T12:00:00Z',
            end: '2026-12-22T13:00:00Z',
          }),
        ],
        { timezone: 'UTC', fetchToken: staleToken },
      );
      expect(fencedOccRes.ok).toBe(true);
      expect(fencedOccRes.writtenCount).toBe(0);

      // Fresh post-fence upsert (default fresh token) succeeds and supersedes the older fence.
      clockMs += 10_000;
      const postFenceRes = await store.upsertCachedEventDocuments([
        makeEventDoc({ id: 'evt_fenced', calendar_id: 'cal_work', summary: 'Recreated Live' }),
      ]);
      expect(postFenceRes.ok).toBe(true);
      expect(postFenceRes.writtenCount).toBe(1);
      expect((await store.readEventDetail('evt_fenced'))?.summary).toBe('Recreated Live');
      expect(env.core.fences.isIdFenced('calendar', 'evt_fenced', staleToken)).toBe(false);

      // Stale rebuild generation skips cleanly.
      const genBeforeRebuild = store.captureGeneration();
      await env.cache.rebuild();
      expect(store.captureGeneration()).toBeGreaterThan(genBeforeRebuild);
      const staleGenDoc = await store.upsertCachedEventDocuments([doc1], {
        expectedGeneration: genBeforeRebuild,
      });
      expect(staleGenDoc.ok).toBe(false);
      expect(staleGenDoc.skipped).toBe(true);
      expect(staleGenDoc.stoppedReason).toBe('stale_generation');
      expect(await store.readEventDetail('evt_doc_1')).toBeNull();
    });
  });

  describe('Slice 2: evictEvents & evictCalendars (recents-first cascade, cache_values prune & O(1) fencing)', () => {
    it('evictEvents deletes recent_opened_items strictly before all 3 Calendar tables, fences synchronously against in-flight fetches, and supports fence: false', async () => {
      const sqlLog: string[] = [];
      const baseDriver = createNodeSqliteDriver();
      const recordingDriver: SqliteDatabaseDriver = {
        async open(filePath: string): Promise<SqliteDatabase> {
          const inner = await baseDriver.open(filePath);
          return {
            path: inner.path,
            exec: (sql) => inner.exec(sql),
            run(sql, params) {
              sqlLog.push(sql.replace(/\s+/g, ' ').trim());
              return inner.run(sql, params);
            },
            getFirst: (sql, params) => inner.getFirst(sql, params),
            getAll: (sql, params) => inner.getAll(sql, params),
            close: () => inner.close(),
            transaction: (fn) =>
              inner.transaction(async (tx) =>
                fn({
                  exec: (sql) => tx.exec(sql),
                  run(sql, params) {
                    sqlLog.push(sql.replace(/\s+/g, ' ').trim());
                    return tx.run(sql, params);
                  },
                  getFirst: (sql, params) => tx.getFirst(sql, params),
                  getAll: (sql, params) => tx.getAll(sql, params),
                }),
              ),
          };
        },
        deleteFile: (filePath) => baseDriver.deleteFile(filePath),
        fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
      };

      const env = await createStoreCoreTestContext();
      contexts.push(env);
      const { store: recCache } = await openCacheDatabase({
        dbPath: `${env.tempDir}/evict-events-cache.db`,
        driver: recordingDriver,
      });

      const inflightGate = createDeferred<Response>();
      const apiClient = createOutpostClient({
        baseUrl: env.scope.instanceUrl,
        auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
        fetch: async () => inflightGate.promise,
      });
      const recCore = createStoreCoreBundle({
        ...env.ctx,
        storage: { cache: recCache, durable: null },
      });
      const store = createCalendarReadThroughStore({
        core: recCore,
        apiClient,
        backgroundApiClient: apiClient,
      });
      const search = createOfflineSearchStore({ cache: recCache });

      try {
        const doomedDoc = makeEventDoc({
          id: 'evt_doomed',
          calendar_id: 'cal_work',
          summary: 'Doomed Standup',
          start: '2026-12-20T09:00:00Z',
          end: '2026-12-20T09:30:00Z',
        });
        const survivorDoc = makeEventDoc({
          id: 'evt_survivor',
          calendar_id: 'cal_work',
          summary: 'Survivor Standup',
          start: '2026-12-20T10:00:00Z',
          end: '2026-12-20T10:30:00Z',
        });
        const doomedOcc = makeOccurrence({
          id: 'evt_doomed',
          calendar_id: 'cal_work',
          summary: 'Doomed Standup',
          start: '2026-12-20T09:00:00Z',
          end: '2026-12-20T09:30:00Z',
        });
        const survivorOcc = makeOccurrence({
          id: 'evt_survivor',
          calendar_id: 'cal_work',
          summary: 'Survivor Standup',
          start: '2026-12-20T10:00:00Z',
          end: '2026-12-20T10:30:00Z',
        });

        await store.upsertCachedEventDocuments([doomedDoc, survivorDoc]);
        await store.upsertCachedOccurrences([doomedOcc, survivorOcc], { timezone: 'UTC' });
        await recordRecentOpenedItem(recCache, {
          pillar: 'calendar',
          itemId: 'evt_doomed',
          title: 'Doomed Standup',
        });
        await recordRecentOpenedItem(recCache, {
          pillar: 'calendar',
          itemId: 'evt_survivor',
          title: 'Survivor Standup',
        });
        // Same item_id on a different pillar must NEVER be touched!
        await recordRecentOpenedItem(recCache, {
          pillar: 'tasks',
          itemId: 'evt_doomed',
          title: 'Unrelated Task With Same ID',
        });

        // Start a stale in-flight occurrences fetch BEFORE evictEvents runs.
        const staleFetchPromise = store.fetchOccurrencesRange({
          start: '2026-12-19',
          end: '2026-12-22',
          timezone: 'UTC',
        });

        sqlLog.length = 0;
        const evictRes = await store.evictEvents(['evt_doomed']);
        expect(evictRes.ok).toBe(true);
        expect(evictRes.deletedEventIds).toEqual(['evt_doomed']);
        expect(evictRes.recentItemsRemoved).toBe(1);
        expect(evictRes.occurrencesDeleted).toBe(1);
        expect(evictRes.eventsDeleted).toBe(1);
        expect(evictRes.searchItemsDeleted).toBe(1);

        // Verify strict SQL ordering: recent_opened_items deleted BEFORE all 3 Calendar tables.
        const recIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM recent_opened_items'));
        const occIdx = sqlLog.findIndex((s) =>
          s.includes('DELETE FROM calendar_cached_occurrences'),
        );
        const evtIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM calendar_cached_events'));
        const ftsIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM calendar_search_items'));
        expect(recIdx).toBeGreaterThanOrEqual(0);
        expect(recIdx).toBeLessThan(occIdx);
        expect(recIdx).toBeLessThan(evtIdx);
        expect(recIdx).toBeLessThan(ftsIdx);

        // Resolve the stale in-flight fetch returning BOTH events: fence blocks doomed, survivor stays!
        inflightGate.resolve(jsonResponse({ items: [doomedOcc, survivorOcc], incomplete: false }));
        await staleFetchPromise;

        expect(await store.readEventDetail('evt_doomed')).toBeNull();
        expect(
          (
            await store.readOccurrencesRange({
              start: '2026-12-19',
              end: '2026-12-22',
              timezone: 'UTC',
            })
          ).items.map((o) => o.id),
        ).toEqual(['evt_survivor']);
        expect(await search.searchCalendar('Doomed Standup')).toEqual([]);
        expect((await search.searchCalendar('Survivor Standup')).map((h) => h.eventId)).toEqual([
          'evt_survivor',
        ]);
        expect(
          (await listRecentOpenedItems(recCache)).map((r) => `${r.pillar}:${r.itemId}`).sort(),
        ).toEqual(['calendar:evt_survivor', 'tasks:evt_doomed']);

        // `fence: false` evicts without recording a tombstone fence.
        const tokenBeforeUnfenced = store.captureFenceToken();
        const unfencedRes = await store.evictEvents(['evt_survivor'], { fence: false });
        expect(unfencedRes.ok).toBe(true);
        expect(await store.readEventDetail('evt_survivor')).toBeNull();
        expect(recCore.fences.isIdFenced('calendar', 'evt_survivor', tokenBeforeUnfenced)).toBe(
          false,
        );
      } finally {
        inflightGate.resolve(jsonResponse({ items: [], incomplete: false }));
        await recCore.queue.teardown();
        await recCache.close();
      }
    });

    it('evictCalendars collects event IDs across all 3 tables, deletes recents first, prunes calendar:cached:calendars in the same tx, and records only O(1) calendarId fences', async () => {
      const sqlLog: string[] = [];
      const baseDriver = createNodeSqliteDriver();
      const recordingDriver: SqliteDatabaseDriver = {
        async open(filePath: string): Promise<SqliteDatabase> {
          const inner = await baseDriver.open(filePath);
          return {
            path: inner.path,
            exec: (sql) => inner.exec(sql),
            run(sql, params) {
              sqlLog.push(sql.replace(/\s+/g, ' ').trim());
              return inner.run(sql, params);
            },
            getFirst: (sql, params) => inner.getFirst(sql, params),
            getAll: (sql, params) => inner.getAll(sql, params),
            close: () => inner.close(),
            transaction: (fn) =>
              inner.transaction(async (tx) =>
                fn({
                  exec: (sql) => tx.exec(sql),
                  run(sql, params) {
                    sqlLog.push(sql.replace(/\s+/g, ' ').trim());
                    return tx.run(sql, params);
                  },
                  getFirst: (sql, params) => tx.getFirst(sql, params),
                  getAll: (sql, params) => tx.getAll(sql, params),
                }),
              ),
          };
        },
        deleteFile: (filePath) => baseDriver.deleteFile(filePath),
        fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
      };

      const env = await createStoreCoreTestContext();
      contexts.push(env);
      const { store: recCache } = await openCacheDatabase({
        dbPath: `${env.tempDir}/evict-calendars-cache.db`,
        driver: recordingDriver,
      });

      const apiClient = createOutpostClient({
        baseUrl: env.scope.instanceUrl,
        auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
        fetch: async () => jsonResponse({ items: [], next_cursor: null }),
      });
      const recCore = createStoreCoreBundle({
        ...env.ctx,
        storage: { cache: recCache, durable: null },
      });
      const store = createCalendarReadThroughStore({
        core: recCore,
        apiClient,
        backgroundApiClient: apiClient,
      });

      try {
        // Seed calendars envelope with 2 calendars.
        await recCache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
          data: [
            makeCalendar({ id: 'cal_doomed', name: 'Doomed Cal' }),
            makeCalendar({ id: 'cal_keep', name: 'Keep Cal' }),
          ],
          cachedAt: '2026-12-20T10:00:00.000Z',
        });

        // Seed 3 distinct events in `cal_doomed`, each present in ONLY ONE of the 3 Calendar tables!
        await recCache.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO calendar_cached_occurrences
              (occurrence_key, event_id, recurrence_id, calendar_id, start_iso, end_iso, start_ms, end_ms, all_day, payload_json, etag, sync_generation, cached_at)
             VALUES ('cal_doomed|evt_only_occ||2026-12-20T09:00:00Z', 'evt_only_occ', '', 'cal_doomed', '2026-12-20T09:00:00Z', '2026-12-20T10:00:00Z', 1797757200000, 1797760800000, 0, ?, '"e1"', 'g1', '2026-12-20T10:00:00.000Z')`,
            [
              JSON.stringify(
                makeOccurrence({
                  id: 'evt_only_occ',
                  calendar_id: 'cal_doomed',
                  start: '2026-12-20T09:00:00Z',
                  end: '2026-12-20T10:00:00Z',
                }),
              ),
            ],
          );
          await tx.run(
            `INSERT INTO calendar_cached_events
              (event_id, recurrence_id, calendar_id, payload_json, etag, cached_at)
             VALUES ('evt_only_detail', '', 'cal_doomed', ?, '"e2"', '2026-12-20T10:00:00.000Z')`,
            [JSON.stringify(makeEventDoc({ id: 'evt_only_detail', calendar_id: 'cal_doomed' }))],
          );
          await tx.run(
            `INSERT INTO calendar_search_items
              (event_id, recurrence_id, calendar_id, calendar_name, summary, starts_at, ends_at, all_day, recurring, indexed_at)
             VALUES ('evt_only_fts', '', 'cal_doomed', 'Doomed Cal', 'FTS Only Event', '2026-12-20T11:00:00Z', '2026-12-20T12:00:00Z', 0, 0, '2026-12-20T10:00:00.000Z')`,
          );
        });
        await store.upsertCachedEventDocuments([
          makeEventDoc({ id: 'evt_keep', calendar_id: 'cal_keep', summary: 'Survivor Event' }),
        ]);

        for (const id of ['evt_only_occ', 'evt_only_detail', 'evt_only_fts', 'evt_keep']) {
          await recordRecentOpenedItem(recCache, { pillar: 'calendar', itemId: id, title: id });
        }

        const preToken = store.captureFenceToken();
        sqlLog.length = 0;
        const res = await store.evictCalendars(['cal_doomed']);
        expect(res.ok).toBe(true);
        expect(res.deletedCalendarIds).toEqual(['cal_doomed']);
        expect(res.recentItemsRemoved).toBe(3);
        expect(res.occurrencesDeleted).toBe(1);
        expect(res.eventsDeleted).toBe(1);
        expect(res.searchItemsDeleted).toBe(1);
        expect(res.cachedCalendarsPruned).toBe(1);

        // Verify SQL ordering: recent_opened_items deleted BEFORE all 3 Calendar tables.
        const recIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM recent_opened_items'));
        const occIdx = sqlLog.findIndex((s) =>
          s.includes('DELETE FROM calendar_cached_occurrences'),
        );
        const evtIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM calendar_cached_events'));
        const ftsIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM calendar_search_items'));
        const cvIdx = sqlLog.findIndex((s) => s.includes('INSERT INTO cache_values'));
        expect(recIdx).toBeGreaterThanOrEqual(0);
        expect(recIdx).toBeLessThan(occIdx);
        expect(recIdx).toBeLessThan(evtIdx);
        expect(recIdx).toBeLessThan(ftsIdx);
        expect(cvIdx).toBeGreaterThan(ftsIdx);

        // Cached calendars list was pruned inside the same tx (preserving cachedAt).
        expect((await store.readCalendars()).map((c) => c.id)).toEqual(['cal_keep']);
        const rawEnvelope = await recCache.getValue<{ cachedAt: string }>(
          CALENDAR_CACHED_CALENDARS_KEY,
        );
        expect(rawEnvelope?.cachedAt).toBe('2026-12-20T10:00:00.000Z');

        // Surviving calendar's event and recent remain intact.
        expect((await store.readEventDetail('evt_keep'))?.summary).toBe('Survivor Event');
        expect((await listRecentOpenedItems(recCache)).map((r) => r.itemId)).toEqual(['evt_keep']);

        // O(1) fencing: ONLY `('calendar', 'cal_doomed')` is fenced — NEVER individual event IDs!
        expect(recCore.fences.sizeForApp('calendar')).toBe(1);
        expect(recCore.fences.isIdFenced('calendar', 'cal_doomed', preToken)).toBe(true);
        expect(recCore.fences.isIdFenced('calendar', 'evt_only_occ', preToken)).toBe(false);
        expect(recCore.fences.isIdFenced('calendar', 'evt_only_detail', preToken)).toBe(false);
        expect(recCore.fences.isIdFenced('calendar', 'evt_only_fts', preToken)).toBe(false);
      } finally {
        await recCore.queue.teardown();
        await recCache.close();
      }
    });

    it('preserves recent_opened_items for an event that still has rows in another surviving calendar when deleting a calendar', async () => {
      const { env, store } = await setup();

      // Seed `evt_split` with an occurrence cached in `cal_a` AND a detail cached in `cal_b`,
      // plus `evt_only_a` cached strictly in `cal_a`.
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO calendar_cached_occurrences
            (occurrence_key, event_id, recurrence_id, calendar_id, start_iso, end_iso, start_ms, end_ms, all_day, payload_json, etag, sync_generation, cached_at)
           VALUES
            ('cal_a|evt_split||2026-12-20T09:00:00Z', 'evt_split', '', 'cal_a', '2026-12-20T09:00:00Z', '2026-12-20T10:00:00Z', 1797757200000, 1797760800000, 0, ?, '"e1"', 'g1', '2026-12-20T10:00:00.000Z'),
            ('cal_a|evt_only_a||2026-12-20T11:00:00Z', 'evt_only_a', '', 'cal_a', '2026-12-20T11:00:00Z', '2026-12-20T12:00:00Z', 1797764400000, 1797768000000, 0, ?, '"e2"', 'g1', '2026-12-20T10:00:00.000Z')`,
          [
            JSON.stringify(
              makeOccurrence({
                id: 'evt_split',
                calendar_id: 'cal_a',
                start: '2026-12-20T09:00:00Z',
                end: '2026-12-20T10:00:00Z',
              }),
            ),
            JSON.stringify(
              makeOccurrence({
                id: 'evt_only_a',
                calendar_id: 'cal_a',
                start: '2026-12-20T11:00:00Z',
                end: '2026-12-20T12:00:00Z',
              }),
            ),
          ],
        );
        await tx.run(
          `INSERT INTO calendar_cached_events
            (event_id, recurrence_id, calendar_id, payload_json, etag, cached_at)
           VALUES ('evt_split', '', 'cal_b', ?, '"e1-moved"', '2026-12-20T10:05:00.000Z')`,
          [JSON.stringify(makeEventDoc({ id: 'evt_split', calendar_id: 'cal_b' }))],
        );
      });

      await recordRecentOpenedItem(env.cache, {
        pillar: 'calendar',
        itemId: 'evt_split',
        title: 'Split Calendar Event',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'calendar',
        itemId: 'evt_only_a',
        title: 'Only In Calendar A',
      });

      const res = await store.evictCalendars(['cal_a']);
      expect(res.ok).toBe(true);
      expect(res.occurrencesDeleted).toBe(2);
      expect(res.recentItemsRemoved).toBe(1);

      // `evt_split`'s detail in `cal_b` AND its `recent_opened_items` entry both survive!
      expect((await store.readEventDetail('evt_split'))?.calendar_id).toBe('cal_b');
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId)).toEqual(['evt_split']);
    });
  });

  describe('Slice 3: ingestSearchHits (INSERT OR IGNORE, rich-row preservation, trashed filtering, fencing & rebuild safety)', () => {
    it('inserts new online Calendar search hits via INSERT OR IGNORE without overwriting richer full-document cached rows and filters trashed hits', async () => {
      const { env, store, search } = await setup();

      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
        data: [makeCalendar({ id: 'cal_work', name: 'Work Calendar' })],
        cachedAt: '2026-12-20T10:00:00.000Z',
      });

      // Seed a rich full-document cached event (master row with location, description, attendees, recurrence).
      const richDoc = makeEventDoc({
        id: 'evt_rich',
        calendar_id: 'cal_work',
        summary: 'Rich Cached Budget Summit',
        location: 'Boardroom A',
        description: 'Detailed annual budget breakdown',
        attendees: ['cfo@example.com', 'vp@example.com'],
        recurring: true,
        recurrence: { frequency: 'weekly', interval: 1 },
        etag: '"rich-v3"',
      });
      await store.upsertCachedEventDocuments([richDoc]);

      const fenceToken = store.captureFenceToken();
      const res = await store.ingestSearchHits(
        [
          // Thin hit for already-cached rich event (same master key) — MUST be ignored!
          {
            eventId: 'evt_rich',
            recurrenceId: '',
            calendarId: 'cal_work',
            calendarName: 'Work Calendar',
            summary: 'Thin Overwrite Attempt',
            start: '2026-12-10T15:00:00Z',
            recurring: true,
            trashed: false,
          },
          // Thin occurrence hit for already-cached rich recurring master — MUST ALSO be ignored
          // so it never suppresses the rich cached master row!
          {
            eventId: 'evt_rich',
            recurrenceId: '2026-12-17T15:00:00Z',
            calendarId: 'cal_work',
            calendarName: 'Work Calendar',
            summary: 'Thin Occurrence Attempt',
            start: '2026-12-17T15:00:00Z',
            recurring: true,
            trashed: false,
          },
          // Trashed online search hit — MUST be dropped!
          {
            eventId: 'evt_trashed_hit',
            recurrenceId: '',
            calendarId: 'cal_work',
            calendarName: 'Work Calendar',
            summary: 'Trashed Online Hit Nebula',
            start: '2026-12-21T10:00:00Z',
            recurring: false,
            trashed: true,
          },
          // Brand-new timed online hit with empty calendarName (resolved automatically from cached calendars!)
          {
            eventId: 'evt_new_hit',
            recurrenceId: '',
            calendarId: 'cal_work',
            calendarName: '',
            summary: 'New Online Hit Nebula',
            start: '2026-12-22T14:00:00Z',
            end: '2026-12-22T15:00:00Z',
            recurring: false,
            trashed: false,
          },
          // Brand-new all-day online hit
          {
            eventId: 'evt_new_allday',
            recurrenceId: '',
            calendarId: 'cal_holidays',
            calendarName: 'Holidays',
            summary: 'Solstice Holiday Nebula',
            start: '2026-12-21',
            recurring: false,
            trashed: false,
          },
        ],
        { fenceToken },
      );

      expect(res.ok).toBe(true);
      expect(res.ingestedCount).toBe(2);
      expect(res.ignoredExistingCount).toBe(2);
      expect(res.droppedTrashedCount).toBe(1);
      expect(res.droppedFencedCount).toBe(0);

      // Rich cached row is 100% preserved and no stray occurrence row was inserted for `evt_rich`.
      const richRows = await env.cache.withDatabase((db) =>
        db.getAll<{
          recurrence_id: string;
          summary: string;
          location: string;
          description: string;
          attendees_json: string;
          etag: string | null;
        }>(
          'SELECT recurrence_id, summary, location, description, attendees_json, etag FROM calendar_search_items WHERE event_id = ?',
          ['evt_rich'],
        ),
      );
      expect(richRows).toEqual([
        {
          recurrence_id: '',
          summary: 'Rich Cached Budget Summit',
          location: 'Boardroom A',
          description: 'Detailed annual budget breakdown',
          attendees_json: JSON.stringify(['cfo@example.com', 'vp@example.com']),
          etag: '"rich-v3"',
        },
      ]);

      // Brand-new hits are searchable via offline search, while trashed hit was never stored.
      const nebulaHits = await search.searchCalendar('Nebula');
      expect(nebulaHits.map((h) => h.eventId).sort()).toEqual(['evt_new_allday', 'evt_new_hit']);
      expect(nebulaHits.find((h) => h.eventId === 'evt_new_hit')?.calendarName).toBe(
        'Work Calendar',
      );
      expect(nebulaHits.find((h) => h.eventId === 'evt_new_allday')?.allDay).toBe(true);

      // A later full-document upsert enriches the thin ingested search hit cleanly.
      const enrichRes = await store.upsertCachedEventDocuments([
        makeEventDoc({
          id: 'evt_new_hit',
          calendar_id: 'cal_work',
          summary: 'New Online Hit Nebula Enriched',
          location: 'Studio 9',
          description: 'Full event description after detail load',
          etag: '"enriched-v1"',
        }),
      ]);
      expect(enrichRes.ok).toBe(true);
      const enrichedHits = await search.searchCalendar('Studio 9');
      expect(enrichedHits.map((h) => h.eventId)).toEqual(['evt_new_hit']);
    });

    it('drops hits fenced by eventId or calendarId (both before queueing and mid-FTS-lane) and cancels on cache rebuild', async () => {
      const { env, store, search } = await setup();

      const preFenceToken = store.captureFenceToken();
      env.core.fences.fenceId('calendar', 'evt_fenced_pre');
      env.core.fences.fenceId('calendar', 'cal_fenced_pre');

      // Block the shared FTS lane so mid-queue fences arrive before ingestSearchHits commits.
      const gateEntered = createDeferred();
      const releaseGate = createDeferred();
      const ftsBlocker = serializeCacheFtsWrite(env.cache, async () => {
        gateEntered.resolve();
        await releaseGate.promise;
      });
      await gateEntered.promise;

      const ingestPromise = store.ingestSearchHits(
        [
          {
            eventId: 'evt_fenced_pre',
            calendarId: 'cal_work',
            summary: 'Fenced Pre Event',
            start: '2026-12-22T10:00:00Z',
          },
          {
            eventId: 'evt_in_fenced_cal_pre',
            calendarId: 'cal_fenced_pre',
            summary: 'Fenced Pre Calendar',
            start: '2026-12-22T11:00:00Z',
          },
          {
            eventId: 'evt_fenced_mid_queue',
            calendarId: 'cal_work',
            summary: 'Fenced Mid Queue Event',
            start: '2026-12-22T12:00:00Z',
          },
          {
            eventId: 'evt_in_fenced_cal_mid',
            calendarId: 'cal_fenced_mid_queue',
            summary: 'Fenced Mid Queue Calendar',
            start: '2026-12-22T13:00:00Z',
          },
          {
            eventId: 'evt_survivor_hit',
            calendarId: 'cal_work',
            summary: 'Survivor Search Hit',
            start: '2026-12-22T14:00:00Z',
          },
        ],
        { fenceToken: preFenceToken },
      );

      // Fence an event AND a calendar while ingestSearchHits is waiting on the FTS lane!
      env.core.fences.fenceId('calendar', 'evt_fenced_mid_queue');
      env.core.fences.fenceId('calendar', 'cal_fenced_mid_queue');
      releaseGate.resolve();
      await ftsBlocker;

      const res = await ingestPromise;
      expect(res.ok).toBe(true);
      expect(res.ingestedCount).toBe(1);
      expect(res.droppedFencedCount).toBe(4);
      expect(await search.searchCalendar('Fenced')).toEqual([]);
      expect((await search.searchCalendar('Survivor Search Hit')).map((h) => h.eventId)).toEqual([
        'evt_survivor_hit',
      ]);

      // Stale rebuild generation skips cleanly.
      const genBefore = store.captureGeneration();
      await env.cache.rebuild();
      const staleRes = await store.ingestSearchHits(
        [
          {
            eventId: 'evt_post_rebuild',
            calendarId: 'cal_work',
            summary: 'Post Rebuild Hit',
            start: '2026-12-23T10:00:00Z',
          },
        ],
        { fenceToken: store.captureFenceToken(), expectedGeneration: genBefore },
      );
      expect(staleRes.ok).toBe(false);
      expect(staleRes.skipped).toBe(true);
      expect(staleRes.stoppedReason).toBe('stale_generation');
      expect(await search.searchCalendar('Post Rebuild Hit')).toEqual([]);
    });

    it('allows concurrent in-flight fetchEventDetail and fetchOccurrencesRange started before ingestSearchHits to supersede thin search-hit rows', async () => {
      const { env, store, search, setHandler } = await setup();

      const detailGate = createDeferred<Response>();
      const occGate = createDeferred<Response>();
      setHandler((url) => {
        if (url.pathname === '/api/v1/calendar/events/evt_race_detail') {
          return detailGate.promise;
        }
        if (url.pathname === '/api/v1/calendar/occurrences') {
          return occGate.promise;
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Start BOTH fetches BEFORE `ingestSearchHits` runs (capturing earlier requestStartedAt watermarks).
      const detailPromise = store.fetchEventDetail('evt_race_detail');
      const occPromise = store.fetchOccurrencesRange({
        start: '2026-12-20',
        end: '2026-12-23',
        timezone: 'UTC',
      });
      await flushMicrotasks(10);

      // 2. While both fetches are in flight, ingest thin online search hits for both events.
      const ingestRes = await store.ingestSearchHits(
        [
          {
            eventId: 'evt_race_detail',
            recurrenceId: '',
            calendarId: 'cal_work',
            calendarName: 'Work',
            summary: 'Thin Detail Hit',
            start: '2026-12-21T10:00:00Z',
          },
          {
            eventId: 'evt_race_occ',
            recurrenceId: '',
            calendarId: 'cal_work',
            calendarName: 'Work',
            summary: 'Thin Occurrence Hit',
            start: '2026-12-21T14:00:00Z',
          },
        ],
        { fenceToken: store.captureFenceToken() },
      );
      expect(ingestRes.ok).toBe(true);
      expect(ingestRes.ingestedCount).toBe(2);

      // 3. Complete both earlier-started fetches with richer / updated payloads.
      detailGate.resolve(
        jsonResponse(
          makeEventDoc({
            id: 'evt_race_detail',
            calendar_id: 'cal_work',
            summary: 'Rich Full Detail Winner',
            location: 'Atrium Conference Room',
            description: 'Full agenda and notes',
            attendees: ['lead@example.com'],
            etag: '"detail-rich-v1"',
          }),
        ),
      );
      occGate.resolve(
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_race_occ',
              calendar_id: 'cal_work',
              summary: 'Updated Occurrence Winner',
              start: '2026-12-21T14:00:00Z',
              end: '2026-12-21T15:00:00Z',
              etag: '"occ-fresh-v2"',
            }),
          ],
          incomplete: false,
        }),
      );

      const [detailRes, occRes] = await Promise.all([detailPromise, occPromise]);
      expect(detailRes.cacheCommitted).toBe(true);
      expect(occRes.cacheCommitted).toBe(true);

      // Both thin search-hit rows were superseded by the concurrent real fetches!
      const detailSearchRow = await env.cache.withDatabase((db) =>
        db.getFirst<{
          summary: string;
          location: string;
          attendees_json: string;
          etag: string | null;
        }>(
          "SELECT summary, location, attendees_json, etag FROM calendar_search_items WHERE event_id = 'evt_race_detail' AND recurrence_id = ''",
        ),
      );
      expect(detailSearchRow).toEqual({
        summary: 'Rich Full Detail Winner',
        location: 'Atrium Conference Room',
        attendees_json: JSON.stringify(['lead@example.com']),
        etag: '"detail-rich-v1"',
      });

      const occSearchRow = await env.cache.withDatabase((db) =>
        db.getFirst<{ summary: string; etag: string | null }>(
          "SELECT summary, etag FROM calendar_search_items WHERE event_id = 'evt_race_occ' AND recurrence_id = ''",
        ),
      );
      expect(occSearchRow).toEqual({
        summary: 'Updated Occurrence Winner',
        etag: '"occ-fresh-v2"',
      });
      expect((await search.searchCalendar('Atrium Conference Room')).map((h) => h.eventId)).toEqual(
        ['evt_race_detail'],
      );
      expect(
        (await search.searchCalendar('Updated Occurrence Winner')).map((h) => h.eventId),
      ).toEqual(['evt_race_occ']);
    });
  });

  describe('Slice 4: Calendar reconcileSyncChanges delegate end-to-end with SyncReconcileCoordinator (#1708 matrix)', () => {
    it('handles event & calendar_event delete tombstones (recents-first, all 3 tables, markEpoch fence & hasLaterLiveUpsert protection)', async () => {
      const sqlLog: string[] = [];
      const baseDriver = createNodeSqliteDriver();
      const recordingDriver: SqliteDatabaseDriver = {
        async open(filePath: string): Promise<SqliteDatabase> {
          const inner = await baseDriver.open(filePath);
          return {
            path: inner.path,
            exec: (sql) => inner.exec(sql),
            run(sql, params) {
              sqlLog.push(sql.replace(/\s+/g, ' ').trim());
              return inner.run(sql, params);
            },
            getFirst: (sql, params) => inner.getFirst(sql, params),
            getAll: (sql, params) => inner.getAll(sql, params),
            close: () => inner.close(),
            transaction: (fn) =>
              inner.transaction(async (tx) =>
                fn({
                  exec: (sql) => tx.exec(sql),
                  run(sql, params) {
                    sqlLog.push(sql.replace(/\s+/g, ' ').trim());
                    return tx.run(sql, params);
                  },
                  getFirst: (sql, params) => tx.getFirst(sql, params),
                  getAll: (sql, params) => tx.getAll(sql, params),
                }),
              ),
          };
        },
        deleteFile: (filePath) => baseDriver.deleteFile(filePath),
        fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
      };

      const env = await createStoreCoreTestContext();
      contexts.push(env);
      const { store: recCache } = await openCacheDatabase({
        dbPath: `${env.tempDir}/reconcile-event-delete.db`,
        driver: recordingDriver,
      });

      const apiClient = createOutpostClient({
        baseUrl: env.scope.instanceUrl,
        auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
        fetch: async () => jsonResponse({ items: [] }),
      });
      const recCore = createStoreCoreBundle({
        ...env.ctx,
        storage: { cache: recCache, durable: null },
      });
      const store = createCalendarReadThroughStore({
        core: recCore,
        apiClient,
        backgroundApiClient: apiClient,
      });
      const search = createOfflineSearchStore({ cache: recCache });
      const coordinator = createSyncReconcileCoordinator({
        cache: recCore.cache,
        queue: recCore.queue,
        fences: recCore.fences,
        onDiskFull: recCore.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          calendar: store.reconcileSyncChanges,
        }),
      });

      try {
        await recCache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
          data: [makeCalendar({ id: 'cal_work', name: 'Work' })],
          cachedAt: '2026-12-20T09:00:00.000Z',
        });

        const e1Doc = makeEventDoc({
          id: 'evt_del_1',
          calendar_id: 'cal_work',
          summary: 'Delete Via Event Type',
          start: '2026-12-20T09:00:00Z',
          end: '2026-12-20T10:00:00Z',
        });
        const e2Doc = makeEventDoc({
          id: 'evt_del_2',
          calendar_id: 'cal_work',
          summary: 'Delete Via Calendar Event Type',
          start: '2026-12-20T11:00:00Z',
          end: '2026-12-20T12:00:00Z',
        });
        const e3Doc = makeEventDoc({
          id: 'evt_del_then_live',
          calendar_id: 'cal_work',
          summary: 'Deleted Then Restored In Same Batch',
          start: '2026-12-20T13:00:00Z',
          end: '2026-12-20T14:00:00Z',
        });
        const eKeepDoc = makeEventDoc({
          id: 'evt_keep',
          calendar_id: 'cal_work',
          summary: 'Survivor Event',
          start: '2026-12-20T15:00:00Z',
          end: '2026-12-20T16:00:00Z',
        });

        await store.upsertCachedEventDocuments([e1Doc, e2Doc, e3Doc, eKeepDoc]);
        await store.upsertCachedOccurrences(
          [
            makeOccurrence({
              id: 'evt_del_1',
              calendar_id: 'cal_work',
              summary: e1Doc.summary,
              start: e1Doc.start,
              end: e1Doc.end,
            }),
            makeOccurrence({
              id: 'evt_del_2',
              calendar_id: 'cal_work',
              summary: e2Doc.summary,
              start: e2Doc.start,
              end: e2Doc.end,
            }),
            makeOccurrence({
              id: 'evt_keep',
              calendar_id: 'cal_work',
              summary: eKeepDoc.summary,
              start: eKeepDoc.start,
              end: eKeepDoc.end,
            }),
          ],
          { timezone: 'UTC' },
        );

        for (const id of ['evt_del_1', 'evt_del_2', 'evt_del_then_live', 'evt_keep']) {
          await recordRecentOpenedItem(recCache, { pillar: 'calendar', itemId: id, title: id });
        }

        const preMarkToken = store.captureFenceToken();
        const changes: readonly StoreSyncChange[] = [
          { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_del_1', op: 'delete' },
          {
            pillar: 'calendar',
            resource_type: 'calendar_event',
            resource_id: 'evt_del_2',
            op: 'delete',
          },
          {
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_del_then_live',
            op: 'delete',
          },
          {
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_del_then_live',
            op: 'upsert',
            etag: '"restored-v2"',
          },
        ];

        const mark = coordinator.markSyncTombstones(changes);
        const postMarkToken = store.captureFenceToken();

        sqlLog.length = 0;
        const result = await coordinator.reconcileSyncChanges(changes, { tombstoneMark: mark });
        expect(result.ok).toBe(true);
        expect(result.recentItemsRemoved).toBe(3);
        expect(result.calendarEvicted).toBeGreaterThan(0);

        // Strict ordering: recent_opened_items deleted BEFORE all 3 Calendar tables.
        const recIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM recent_opened_items'));
        const occIdx = sqlLog.findIndex((s) =>
          s.includes('DELETE FROM calendar_cached_occurrences'),
        );
        const evtIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM calendar_cached_events'));
        const ftsIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM calendar_search_items'));
        expect(recIdx).toBeGreaterThanOrEqual(0);
        expect(recIdx).toBeLessThan(occIdx);
        expect(recIdx).toBeLessThan(evtIdx);
        expect(recIdx).toBeLessThan(ftsIdx);

        // Deleted events are gone from all 3 tables & recents; survivor & calendars list intact.
        expect(await store.readEventDetail('evt_del_1')).toBeNull();
        expect(await store.readEventDetail('evt_del_2')).toBeNull();
        expect(await store.readEventDetail('evt_keep')).not.toBeNull();
        expect(
          (
            await store.readOccurrencesRange({
              start: '2026-12-19',
              end: '2026-12-22',
              timezone: 'UTC',
            })
          ).items.map((o) => o.id),
        ).toEqual(['evt_keep']);
        expect(await search.searchCalendar('Delete Via')).toEqual([]);
        expect((await store.readCalendars()).map((c) => c.id)).toEqual(['cal_work']);
        expect((await listRecentOpenedItems(recCache)).map((r) => r.itemId)).toEqual(['evt_keep']);

        // Fences recorded at markEpoch: preMark blocked, postMark allowed, later live upsert NOT fenced.
        expect(recCore.fences.isIdFenced('calendar', 'evt_del_1', preMarkToken)).toBe(true);
        expect(recCore.fences.isIdFenced('calendar', 'evt_del_2', preMarkToken)).toBe(true);
        expect(recCore.fences.isIdFenced('calendar', 'evt_del_1', postMarkToken)).toBe(false);
        expect(recCore.fences.isIdFenced('calendar', 'evt_del_2', postMarkToken)).toBe(false);
        expect(recCore.fences.isIdFenced('calendar', 'evt_del_then_live', preMarkToken)).toBe(
          false,
        );
      } finally {
        await recCore.queue.teardown();
        await recCache.close();
      }
    });

    it('handles calendar delete across all 3 tables + cache_values pruning + O(1) fencing with >2,048 cached events and never falsely fences moved events', async () => {
      const { env, store, search } = await setup();
      const coordinator = createSyncReconcileCoordinator({
        cache: env.core.cache,
        queue: env.core.queue,
        fences: env.core.fences,
        onDiskFull: env.core.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          calendar: store.reconcileSyncChanges,
        }),
      });

      // Seed calendars in legacy format to verify cache_values pruning handles legacy too.
      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
        calendars: [
          makeCalendar({ id: 'cal_giant', name: 'Giant Calendar' }),
          makeCalendar({ id: 'cal_unrelated', name: 'Unrelated Calendar' }),
        ],
        cachedAt: '2026-12-20T09:00:00.000Z',
      });

      // Bulk-seed 2,100 events (> 2,048 TombstoneFenceRegistry cap!) into `cal_giant` across
      // all 3 Calendar tables, plus an event only in occurrences, only in details, and only in FTS5,
      // plus `evt_moved_same_batch` and `evt_moved_earlier`.
      const GIANT_EVENT_COUNT = 2_100;
      await env.cache.withTransaction(async (tx) => {
        for (let i = 0; i < GIANT_EVENT_COUNT; i += 1) {
          const eventId = `evt_giant_${i}`;
          const startIso = '2026-12-20T10:00:00Z';
          const endIso = '2026-12-20T11:00:00Z';
          const startMs = Date.parse(startIso);
          const endMs = Date.parse(endIso);
          if (i % 3 === 0) {
            await tx.run(
              `INSERT INTO calendar_cached_occurrences
                (occurrence_key, event_id, recurrence_id, calendar_id, start_iso, end_iso, start_ms, end_ms, all_day, payload_json, etag, sync_generation, cached_at)
               VALUES (?, ?, '', 'cal_giant', ?, ?, ?, ?, 0, ?, ?, 'g1', '2026-12-20T09:00:00.000Z')`,
              [
                `cal_giant|${eventId}||${startIso}`,
                eventId,
                startIso,
                endIso,
                startMs,
                endMs,
                JSON.stringify(
                  makeOccurrence({
                    id: eventId,
                    calendar_id: 'cal_giant',
                    start: startIso,
                    end: endIso,
                  }),
                ),
                `"e-${i}"`,
              ],
            );
          } else if (i % 3 === 1) {
            await tx.run(
              `INSERT INTO calendar_cached_events
                (event_id, recurrence_id, calendar_id, payload_json, etag, cached_at)
               VALUES (?, '', 'cal_giant', ?, ?, '2026-12-20T09:00:00.000Z')`,
              [
                eventId,
                JSON.stringify(makeEventDoc({ id: eventId, calendar_id: 'cal_giant' })),
                `"e-${i}"`,
              ],
            );
          } else {
            await tx.run(
              `INSERT INTO calendar_search_items
                (event_id, recurrence_id, calendar_id, calendar_name, summary, starts_at, ends_at, all_day, recurring, indexed_at)
               VALUES (?, '', 'cal_giant', 'Giant Calendar', ?, ?, ?, 0, 0, '2026-12-20T09:00:00.000Z')`,
              [eventId, `Giant Event ${i}`, startIso, endIso],
            );
          }
        }
      });

      // Seed two events that were in `cal_giant` and moved out to `cal_unrelated`:
      // 1) `evt_moved_same_batch`: moved via an `event upsert` right before `cal_giant` delete in the SAME batch.
      // 2) `evt_moved_earlier`: moved on server before `cal_giant` delete (stale row still in `cal_giant`,
      //    while an in-flight pre-delete fetch returns it with `calendar_id: 'cal_unrelated'`).
      await store.upsertCachedEventDocuments([
        makeEventDoc({
          id: 'evt_moved_same_batch',
          calendar_id: 'cal_giant',
          summary: 'Moved Same Batch',
        }),
        makeEventDoc({
          id: 'evt_moved_earlier',
          calendar_id: 'cal_giant',
          summary: 'Moved Earlier',
        }),
        makeEventDoc({
          id: 'evt_unrelated_existing',
          calendar_id: 'cal_unrelated',
          summary: 'Unrelated Existing Event',
        }),
      ]);

      // Record recents for one giant event from each of the 3 tables + the moved event + unrelated event.
      for (const id of [
        'evt_giant_0', // occurrences-only
        'evt_giant_1', // detail-only
        'evt_giant_2', // fts-only
        'evt_moved_same_batch',
        'evt_unrelated_existing',
      ]) {
        await recordRecentOpenedItem(env.cache, { pillar: 'calendar', itemId: id, title: id });
      }

      // Capture pre-delete fetch token (simulating concurrent in-flight fetches started BEFORE delete!).
      const preDeleteToken = store.captureFenceToken();

      const changes: readonly StoreSyncChange[] = [
        // Event moved out of `cal_giant` to `cal_unrelated` right before `cal_giant` is deleted!
        {
          pillar: 'calendar',
          resource_type: 'event',
          resource_id: 'evt_moved_same_batch',
          parent_id: 'cal_unrelated',
          op: 'upsert',
        },
        {
          pillar: 'calendar',
          resource_type: 'calendar',
          resource_id: 'cal_giant',
          op: 'delete',
        },
      ];

      const mark = coordinator.markSyncTombstones(changes);
      const res = await coordinator.reconcileSyncChanges(changes, { tombstoneMark: mark });
      expect(res.ok).toBe(true);
      expect(res.calendarEvicted).toBeGreaterThanOrEqual(GIANT_EVENT_COUNT);
      expect(res.recentItemsRemoved).toBe(3);

      // All 3 Calendar tables have ZERO remaining rows for `cal_giant`.
      const remainingGiant = await env.cache.withDatabase(async (db) => {
        const c1 = await db.getFirst<{ n: number }>(
          "SELECT COUNT(*) AS n FROM calendar_cached_occurrences WHERE calendar_id = 'cal_giant'",
        );
        const c2 = await db.getFirst<{ n: number }>(
          "SELECT COUNT(*) AS n FROM calendar_cached_events WHERE calendar_id = 'cal_giant'",
        );
        const c3 = await db.getFirst<{ n: number }>(
          "SELECT COUNT(*) AS n FROM calendar_search_items WHERE calendar_id = 'cal_giant'",
        );
        return (c1?.n ?? 0) + (c2?.n ?? 0) + (c3?.n ?? 0);
      });
      expect(remainingGiant).toBe(0);

      // `cal_giant` was pruned from `calendar:cached:calendars` in the same tx.
      expect((await store.readCalendars()).map((c) => c.id)).toEqual(['cal_unrelated']);

      // Recents for the 3 giant events (one from each table) were removed; moved & unrelated recents survived!
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId).sort()).toEqual([
        'evt_moved_same_batch',
        'evt_unrelated_existing',
      ]);

      // STRICT O(1) FENCING CHECK:
      // Deleting a 2,100-event Calendar MUST record ONLY 1 fence entry (`cal_giant`), NEVER overflowing 2,048!
      expect(env.core.fences.sizeForApp('calendar')).toBe(1);
      expect(env.core.fences.isIdFenced('calendar', 'cal_giant', preDeleteToken)).toBe(true);
      expect(env.core.fences.isIdFenced('calendar', 'cal_unrelated', preDeleteToken)).toBe(false);
      expect(env.core.fences.isIdFenced('calendar', 'evt_giant_0', preDeleteToken)).toBe(false);
      expect(env.core.fences.isIdFenced('calendar', 'evt_moved_earlier', preDeleteToken)).toBe(
        false,
      );
      expect(env.core.fences.isIdFenced('calendar', 'evt_moved_same_batch', preDeleteToken)).toBe(
        false,
      );

      // 1. Pre-delete in-flight write returning an event still in `cal_giant` IS blocked by the O(1) calendar fence.
      const blockedGiantWrite = await store.upsertCachedEventDocuments(
        [makeEventDoc({ id: 'evt_giant_0', calendar_id: 'cal_giant', summary: 'Resurrected' })],
        { fetchToken: preDeleteToken },
      );
      expect(blockedGiantWrite.writtenCount).toBe(0);
      expect(await store.readEventDetail('evt_giant_0')).toBeNull();

      // 2. Pre-delete in-flight write for an UNRELATED calendar succeeds (zero fence-cap overflow!).
      const unrelatedWrite = await store.upsertCachedEventDocuments(
        [
          makeEventDoc({
            id: 'evt_unrelated_inflight',
            calendar_id: 'cal_unrelated',
            summary: 'Unrelated Inflight Write',
          }),
        ],
        { fetchToken: preDeleteToken },
      );
      expect(unrelatedWrite.writtenCount).toBe(1);
      expect((await store.readEventDetail('evt_unrelated_inflight'))?.summary).toBe(
        'Unrelated Inflight Write',
      );

      // 3. Pre-delete in-flight write for BOTH moved events (now under `cal_unrelated`) succeeds cleanly!
      const movedWrites = await store.upsertCachedEventDocuments(
        [
          makeEventDoc({
            id: 'evt_moved_same_batch',
            calendar_id: 'cal_unrelated',
            summary: 'Moved Same Batch Now In Unrelated',
          }),
          makeEventDoc({
            id: 'evt_moved_earlier',
            calendar_id: 'cal_unrelated',
            summary: 'Moved Earlier Now In Unrelated',
          }),
        ],
        { fetchToken: preDeleteToken },
      );
      expect(movedWrites.writtenCount).toBe(2);
      expect((await store.readEventDetail('evt_moved_same_batch'))?.calendar_id).toBe(
        'cal_unrelated',
      );
      expect((await store.readEventDetail('evt_moved_earlier'))?.calendar_id).toBe('cal_unrelated');
      expect((await search.searchCalendar('Moved Earlier')).map((h) => h.eventId)).toEqual([
        'evt_moved_earlier',
      ]);
    });

    it('treats calendar upsert (rename/recolor/visibility) as an explicit no-op and prunes mismatched calendar_id/etag across all 3 tables on event upsert while keeping recents intact', async () => {
      const { env, store, search } = await setup();
      const coordinator = createSyncReconcileCoordinator({
        cache: env.core.cache,
        queue: env.core.queue,
        fences: env.core.fences,
        onDiskFull: env.core.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          calendar: store.reconcileSyncChanges,
        }),
      });

      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
        data: [
          makeCalendar({ id: 'cal_work', name: 'Work' }),
          makeCalendar({ id: 'cal_personal', name: 'Personal' }),
        ],
        cachedAt: '2026-12-20T09:00:00.000Z',
      });

      const evtMove = makeEventDoc({
        id: 'evt_move',
        calendar_id: 'cal_work',
        summary: 'Moved Event Quartz',
        start: '2026-12-21T09:00:00Z',
        end: '2026-12-21T10:00:00Z',
        etag: '"etag-move-1"',
      });
      const evtEtag = makeEventDoc({
        id: 'evt_etag',
        calendar_id: 'cal_work',
        summary: 'Edited ETag Event Quartz',
        start: '2026-12-21T11:00:00Z',
        end: '2026-12-21T12:00:00Z',
        etag: '"etag-old"',
      });
      const evtMatch = makeEventDoc({
        id: 'evt_match',
        calendar_id: 'cal_work',
        summary: 'Matching Version Event Quartz',
        start: '2026-12-21T13:00:00Z',
        end: '2026-12-21T14:00:00Z',
        etag: '"etag-same"',
      });

      await store.upsertCachedEventDocuments([evtMove, evtEtag, evtMatch]);
      await store.upsertCachedOccurrences(
        [
          makeOccurrence({
            id: 'evt_move',
            calendar_id: 'cal_work',
            summary: evtMove.summary,
            start: evtMove.start,
            end: evtMove.end,
            etag: '"etag-move-1"',
          }),
          makeOccurrence({
            id: 'evt_etag',
            calendar_id: 'cal_work',
            summary: evtEtag.summary,
            start: evtEtag.start,
            end: evtEtag.end,
            etag: '"etag-old"',
          }),
          makeOccurrence({
            id: 'evt_match',
            calendar_id: 'cal_work',
            summary: evtMatch.summary,
            start: evtMatch.start,
            end: evtMatch.end,
            etag: '"etag-same"',
          }),
        ],
        { timezone: 'UTC' },
      );

      for (const id of ['evt_move', 'evt_etag', 'evt_match']) {
        await recordRecentOpenedItem(env.cache, { pillar: 'calendar', itemId: id, title: id });
      }

      const preToken = store.captureFenceToken();

      // 1. `calendar` upsert (rename/recolor/visibility) MUST be a complete no-op.
      const calUpsertRes = await coordinator.reconcileSyncChanges([
        {
          pillar: 'calendar',
          resource_type: 'calendar',
          resource_id: 'cal_work',
          op: 'upsert',
          etag: '"cal-renamed-v2"',
        },
      ]);
      expect(calUpsertRes.ok).toBe(true);
      expect(calUpsertRes.calendarEvicted).toBe(0);
      expect(calUpsertRes.recentItemsRemoved).toBe(0);
      expect((await search.searchCalendar('Quartz')).map((h) => h.eventId).sort()).toEqual([
        'evt_etag',
        'evt_match',
        'evt_move',
      ]);
      expect(env.core.fences.sizeForApp('calendar')).toBe(0);

      // 2. `event` / `calendar_event` upserts with parent_id and/or etag.
      const eventUpsertRes = await coordinator.reconcileSyncChanges([
        // Moved to `cal_personal` (parent_id mismatch) -> prune all 3 tables!
        {
          pillar: 'calendar',
          resource_type: 'event',
          resource_id: 'evt_move',
          parent_id: 'cal_personal',
          op: 'upsert',
        },
        // Edited on another device (etag mismatch) via `calendar_event` alias -> prune all 3 tables!
        {
          pillar: 'calendar',
          resource_type: 'calendar_event',
          resource_id: 'evt_etag',
          parent_id: 'cal_work',
          etag: '"etag-new"',
          op: 'upsert',
        },
        // Matching parent_id AND matching etag -> keep intact across all 3 tables!
        {
          pillar: 'calendar',
          resource_type: 'event',
          resource_id: 'evt_match',
          parent_id: 'cal_work',
          etag: '"etag-same"',
          op: 'upsert',
        },
      ]);
      expect(eventUpsertRes.ok).toBe(true);
      expect(eventUpsertRes.calendarEvicted).toBe(6); // 3 tables × 2 mismatched events
      expect(eventUpsertRes.recentItemsRemoved).toBe(0);

      // Mismatched events pruned from all 3 Calendar tables; matching event preserved!
      expect(await store.readEventDetail('evt_move')).toBeNull();
      expect(await store.readEventDetail('evt_etag')).toBeNull();
      expect((await store.readEventDetail('evt_match'))?.summary).toBe(
        'Matching Version Event Quartz',
      );
      expect(
        (
          await store.readOccurrencesRange({
            start: '2026-12-20',
            end: '2026-12-23',
            timezone: 'UTC',
          })
        ).items.map((o) => o.id),
      ).toEqual(['evt_match']);
      expect((await search.searchCalendar('Quartz')).map((h) => h.eventId)).toEqual(['evt_match']);

      // `recent_opened_items` stayed completely untouched for ALL 3 events, and NO fences recorded!
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId).sort()).toEqual([
        'evt_etag',
        'evt_match',
        'evt_move',
      ]);
      expect(env.core.fences.isIdFenced('calendar', 'evt_move', preToken)).toBe(false);
      expect(env.core.fences.isIdFenced('calendar', 'evt_etag', preToken)).toBe(false);
    });
  });

  describe('Slice 5: rebuild-overtake race, teardown cancel/drain, legacy FTS5 concurrency, DiskFullGuard recovery & ADR-0036 isolation', () => {
    it('discards pre-rebuild writes cleanly when cache.rebuild() overtakes an in-flight fetch, chunked upsert, or sync reconciliation', async () => {
      const { env, store, search, setHandler } = await setup();
      const coordinator = createSyncReconcileCoordinator({
        cache: env.core.cache,
        queue: env.core.queue,
        fences: env.core.fences,
        onDiskFull: env.core.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          calendar: store.reconcileSyncChanges,
        }),
      });

      // 1. In-flight fetchEventDetail overtaken by cache.rebuild()
      const detailGate = createDeferred<Response>();
      setHandler((url) => {
        if (url.pathname === '/api/v1/calendar/events/evt_rebuild_fetch') {
          return detailGate.promise;
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const inFlightDetail = store.fetchEventDetail('evt_rebuild_fetch');
      await flushMicrotasks(10);

      // 2. Queued upsertCachedEventDocuments & reconcileSyncChanges blocked on the FTS lane
      //    when cache.rebuild() executes.
      const ftsEntered = createDeferred();
      const releaseFts = createDeferred();
      const ftsBlocker = serializeCacheFtsWrite(env.cache, async () => {
        ftsEntered.resolve();
        await releaseFts.promise;
      });
      await ftsEntered.promise;

      const genBefore = store.captureGeneration();
      const queuedUpsert = store.upsertCachedEventDocuments(
        [
          makeEventDoc({
            id: 'evt_rebuild_queued',
            calendar_id: 'cal_work',
            summary: 'Pre-Rebuild Queued Doc',
          }),
        ],
        { expectedGeneration: genBefore },
      );
      const queuedReconcile = coordinator.reconcileSyncChanges(
        [
          {
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_rebuild_reconcile',
            op: 'delete',
          },
        ],
        { expectedGeneration: genBefore },
      );

      // Run rebuild BEFORE releasing the network gate or FTS lane!
      await env.cache.rebuild();
      expect(store.captureGeneration()).toBe(genBefore + 1);

      releaseFts.resolve();
      await ftsBlocker;
      detailGate.resolve(
        jsonResponse(
          makeEventDoc({
            id: 'evt_rebuild_fetch',
            calendar_id: 'cal_work',
            summary: 'Pre-Rebuild Network Doc',
          }),
        ),
      );

      const [detailRes, upsertRes, reconcileRes] = await Promise.all([
        inFlightDetail,
        queuedUpsert,
        queuedReconcile,
      ]);

      expect(detailRes.cacheCommitted).toBe(false);
      expect(detailRes.cacheWriteOutcome).toBe('skipped');
      expect(upsertRes.ok).toBe(false);
      expect(upsertRes.skipped).toBe(true);
      expect(upsertRes.stoppedReason).toBe('stale_generation');
      expect(reconcileRes.ok).toBe(false);
      expect(reconcileRes.skipped).toBe(true);
      expect(reconcileRes.stoppedReason).toBe('stale_generation');

      // Rebuilt cache.db stays completely clean of pre-rebuild writes.
      expect(await store.readEventDetail('evt_rebuild_fetch')).toBeNull();
      expect(await store.readEventDetail('evt_rebuild_queued')).toBeNull();
      expect(await search.searchCalendar('Pre-Rebuild')).toEqual([]);

      // Fresh post-rebuild writes commit cleanly.
      const postRebuildRes = await store.upsertCachedEventDocuments([
        makeEventDoc({
          id: 'evt_post_rebuild_live',
          calendar_id: 'cal_work',
          summary: 'Post Rebuild Live Event',
        }),
      ]);
      expect(postRebuildRes.ok).toBe(true);
      expect((await store.readEventDetail('evt_post_rebuild_live'))?.summary).toBe(
        'Post Rebuild Live Event',
      );
    });

    it('cancels queued unstarted writes and drains active SQLite transactions strictly before storage.close() on session teardown', async () => {
      const txEntered = createDeferred();
      const releaseTx = createDeferred();
      let pauseNextCalendarInsert = false;

      const baseDriver = createNodeSqliteDriver();
      const pausingDriver: SqliteDatabaseDriver = {
        async open(filePath: string): Promise<SqliteDatabase> {
          const inner = await baseDriver.open(filePath);
          return {
            path: inner.path,
            exec: (sql) => inner.exec(sql),
            run: (sql, params) => inner.run(sql, params),
            getFirst: (sql, params) => inner.getFirst(sql, params),
            getAll: (sql, params) => inner.getAll(sql, params),
            close: () => inner.close(),
            transaction: (fn) =>
              inner.transaction(async (tx) =>
                fn({
                  exec: (sql) => tx.exec(sql),
                  async run(sql, params) {
                    if (
                      pauseNextCalendarInsert &&
                      sql.includes('INSERT INTO calendar_cached_events')
                    ) {
                      pauseNextCalendarInsert = false;
                      txEntered.resolve();
                      await releaseTx.promise;
                    }
                    return tx.run(sql, params);
                  },
                  getFirst: (sql, params) => tx.getFirst(sql, params),
                  getAll: (sql, params) => tx.getAll(sql, params),
                }),
              ),
          };
        },
        deleteFile: (filePath) => baseDriver.deleteFile(filePath),
        fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
      };

      const env = await createStoreCoreTestContext();
      contexts.push(env);
      const { store: pauseCache } = await openCacheDatabase({
        dbPath: `${env.tempDir}/teardown-drain-cache.db`,
        driver: pausingDriver,
      });
      const recCore = createStoreCoreBundle({
        ...env.ctx,
        storage: { cache: pauseCache, durable: null },
      });
      const apiClient = createOutpostClient({
        baseUrl: env.scope.instanceUrl,
        auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
        fetch: async () => jsonResponse({ items: [] }),
      });
      const store = createCalendarReadThroughStore({
        core: recCore,
        apiClient,
        backgroundApiClient: apiClient,
      });
      const coordinator = createSyncReconcileCoordinator({
        cache: recCore.cache,
        queue: recCore.queue,
        fences: recCore.fences,
        onDiskFull: recCore.onDiskFull,
        teardownSignal: env.ctx.teardownSignal,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          calendar: store.reconcileSyncChanges,
        }),
      });

      // Start an active `stores.calendar` SQLite transaction and pause mid-transaction.
      pauseNextCalendarInsert = true;
      const activeDocWrite = store.upsertCachedEventDocuments([
        makeEventDoc({
          id: 'evt_td_active',
          calendar_id: 'cal_work',
          summary: 'Active In-Flight Write',
        }),
      ]);
      await txEntered.promise;

      // Queue additional Calendar writes behind the active write on the same lane and FTS lane.
      const queuedDocs = store.upsertCachedEventDocuments([
        makeEventDoc({
          id: 'evt_td_queued',
          calendar_id: 'cal_work',
          summary: 'Queued Before Teardown',
        }),
      ]);
      const queuedOccs = store.upsertCachedOccurrences(
        [
          makeOccurrence({
            id: 'evt_td_2',
            calendar_id: 'cal_work',
            start: '2026-12-20T10:00:00Z',
            end: '2026-12-20T11:00:00Z',
          }),
        ],
        { timezone: 'UTC' },
      );
      const queuedReconcile = coordinator.reconcileSyncChanges([
        { pillar: 'calendar', resource_type: 'event', resource_id: 'evt_td_active', op: 'delete' },
      ]);

      // Start session teardown: queued unstarted writes cancel immediately, while teardown
      // waits for `activeDocWrite` to drain cleanly before resolving!
      let teardownCompleted = false;
      const teardownPromise = env.runSessionTeardown().then(() => {
        teardownCompleted = true;
      });
      await flushMicrotasks(10);

      // Teardown MUST still be waiting while `activeDocWrite` holds its active SQLite transaction.
      expect(teardownCompleted).toBe(false);

      // Queued unstarted writes already resolved as cancelled (`teardown`).
      const [docsRes, occsRes, recRes] = await Promise.all([
        queuedDocs,
        queuedOccs,
        queuedReconcile,
      ]);
      expect(docsRes.ok).toBe(false);
      expect(docsRes.stoppedReason).toBe('teardown');
      expect(occsRes.ok).toBe(false);
      expect(occsRes.stoppedReason).toBe('teardown');
      expect(recRes.ok).toBe(false);
      expect(recRes.stoppedReason).toBe('teardown');

      // Release the active SQLite transaction -> finishes cleanly, then teardown resolves!
      releaseTx.resolve();
      const activeRes = await activeDocWrite;
      await teardownPromise;
      expect(activeRes.ok).toBe(true);
      expect(teardownCompleted).toBe(true);

      // storage.close() succeeds cleanly after teardown drain without any open transaction race.
      await pauseCache.close();

      // Post-teardown calls skip immediately with 'teardown' without touching closed storage.
      const postTdEvict = await store.evictEvents(['evt_td_active']);
      expect(postTdEvict.ok).toBe(false);
      expect(postTdEvict.skipped).toBe(true);
      expect(postTdEvict.stoppedReason).toBe('teardown');

      const postTdCalEvict = await store.evictCalendars(['cal_work']);
      expect(postTdCalEvict.ok).toBe(false);
      expect(postTdCalEvict.skipped).toBe(true);
      expect(postTdCalEvict.stoppedReason).toBe('teardown');

      const postTdHits = await store.ingestSearchHits(
        [{ eventId: 'evt_td_hit', calendarId: 'cal_work', summary: 'After Teardown' }],
        { fenceToken: store.captureFenceToken() },
      );
      expect(postTdHits.ok).toBe(false);
      expect(postTdHits.skipped).toBe(true);
      expect(postTdHits.stoppedReason).toBe('teardown');
    });

    it('interleaves legacy serializeCacheFtsWrite with store FTS writes and coordinator reconciliation without deadlock or overlap', async () => {
      const { env, store, search } = await setup();
      const coordinator = createSyncReconcileCoordinator({
        cache: env.core.cache,
        queue: env.core.queue,
        fences: env.core.fences,
        onDiskFull: env.core.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          calendar: store.reconcileSyncChanges,
        }),
      });

      const events: string[] = [];
      const legacyGate = createDeferred();

      // Legacy FTS writer acquires `serializeCacheFtsWrite` first.
      const legacyWrite1 = serializeCacheFtsWrite(env.cache, async () => {
        events.push('legacy1:enter');
        await env.cache.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO calendar_search_items
              (event_id, recurrence_id, calendar_id, calendar_name, summary, starts_at, ends_at, all_day, recurring, indexed_at)
             VALUES ('evt_legacy_1', '', 'cal_work', 'Work', 'Legacy FTS Event One', '2026-12-20T09:00:00Z', '2026-12-20T10:00:00Z', 0, 0, '2026-12-20T09:00:00.000Z')`,
          );
        });
        await legacyGate.promise;
        events.push('legacy1:exit');
      });

      // Queue concurrent store FTS writes + search-hit ingestion + sync reconciliation while legacy holds FTS lane.
      const storeDocWrite = store
        .upsertCachedEventDocuments([
          makeEventDoc({
            id: 'evt_store_fts',
            calendar_id: 'cal_work',
            summary: 'Store FTS Doc Event',
          }),
        ])
        .then((res) => {
          events.push('storeDoc:done');
          return res;
        });

      const storeHitWrite = store
        .ingestSearchHits(
          [
            {
              eventId: 'evt_store_hit',
              calendarId: 'cal_work',
              calendarName: 'Work',
              summary: 'Store FTS Hit Event',
              start: '2026-12-20T11:00:00Z',
            },
          ],
          { fenceToken: store.captureFenceToken() },
        )
        .then((res) => {
          events.push('storeHit:done');
          return res;
        });

      const legacyWrite2 = serializeCacheFtsWrite(env.cache, async () => {
        events.push('legacy2:enter');
        await env.cache.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO calendar_search_items
              (event_id, recurrence_id, calendar_id, calendar_name, summary, starts_at, ends_at, all_day, recurring, indexed_at)
             VALUES ('evt_legacy_2', '', 'cal_work', 'Work', 'Legacy FTS Event Two', '2026-12-20T12:00:00Z', '2026-12-20T13:00:00Z', 0, 0, '2026-12-20T09:00:00.000Z')`,
          );
        });
        events.push('legacy2:exit');
      });

      const reconcileWrite = coordinator
        .reconcileSyncChanges([
          {
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_legacy_1',
            op: 'delete',
          },
        ])
        .then((res) => {
          events.push('reconcile:done');
          return res;
        });

      await flushMicrotasks(10);
      // None of the queued store/legacy writes can run until legacyWrite1 releases the FTS lane.
      expect(events).toEqual(['legacy1:enter']);

      legacyGate.resolve();
      const [, docRes, hitRes, , recRes] = await Promise.all([
        legacyWrite1,
        storeDocWrite,
        storeHitWrite,
        legacyWrite2,
        reconcileWrite,
      ]);

      expect(docRes.ok).toBe(true);
      expect(hitRes.ok).toBe(true);
      expect(recRes.ok).toBe(true);
      expect(events[0]).toBe('legacy1:enter');
      expect(events[1]).toBe('legacy1:exit');

      // `evt_legacy_1` was evicted by reconciliation; all other FTS rows committed cleanly!
      expect(await search.searchCalendar('Legacy FTS Event One')).toEqual([]);
      expect((await search.searchCalendar('Legacy FTS Event Two')).map((h) => h.eventId)).toEqual([
        'evt_legacy_2',
      ]);
      expect((await search.searchCalendar('Store FTS Doc Event')).map((h) => h.eventId)).toEqual([
        'evt_store_fts',
      ]);
      expect((await search.searchCalendar('Store FTS Hit Event')).map((h) => h.eventId)).toEqual([
        'evt_store_hit',
      ]);
    });

    it('recovers cleanly across stateless vs per-run DiskFullGuard failures and contains transient SQLITE_BUSY errors', async () => {
      const { env, store, backgroundErrors } = await setup();
      const coordinator = createSyncReconcileCoordinator({
        cache: env.core.cache,
        queue: env.core.queue,
        fences: env.core.fences,
        onDiskFull: env.core.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          calendar: store.reconcileSyncChanges,
        }),
      });

      const diskFullErr = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
        errcode: 13,
      });

      // 1. Stateless disk-full error notifies session `onDiskFull` and recovers immediately when space returns.
      env.sqlite.failNextTransaction(diskFullErr);
      const statelessFail = await store.upsertCachedEventDocuments([
        makeEventDoc({ id: 'evt_df_stateless', calendar_id: 'cal_work', summary: 'Stateless DF' }),
      ]);
      expect(statelessFail.ok).toBe(false);
      expect(statelessFail.skipped).toBe(true);
      expect(statelessFail.stoppedReason).toBe('disk_full');
      expect(env.diskFullErrors).toContain(diskFullErr);

      env.sqlite.clearFaults();
      const statelessRecover = await store.upsertCachedEventDocuments([
        makeEventDoc({ id: 'evt_df_stateless', calendar_id: 'cal_work', summary: 'Recovered OK' }),
      ]);
      expect(statelessRecover.ok).toBe(true);
      expect((await store.readEventDetail('evt_df_stateless'))?.summary).toBe('Recovered OK');

      // 2. Per-run DiskFullGuard trips once and short-circuits every subsequent operation sharing that guard.
      const runGuard = createDiskFullGuard();
      env.sqlite.failNextTransaction(diskFullErr);
      const dfOcc = await store.upsertCachedOccurrences(
        [
          makeOccurrence({
            id: 'evt_df_occ',
            calendar_id: 'cal_work',
            start: '2026-12-20T10:00:00Z',
            end: '2026-12-20T11:00:00Z',
          }),
        ],
        { timezone: 'UTC', diskFullGuard: runGuard },
      );
      expect(dfOcc.ok).toBe(false);
      expect(dfOcc.skipped).toBe(true);
      expect(dfOcc.stoppedReason).toBe('disk_full');
      expect(runGuard.isDiskFull()).toBe(true);

      const dfEvict = await store.evictEvents(['evt_df_stateless'], { diskFullGuard: runGuard });
      expect(dfEvict.ok).toBe(false);
      expect(dfEvict.stoppedReason).toBe('disk_full');

      const dfCalEvict = await store.evictCalendars(['cal_work'], { diskFullGuard: runGuard });
      expect(dfCalEvict.ok).toBe(false);
      expect(dfCalEvict.stoppedReason).toBe('disk_full');

      const dfHits = await store.ingestSearchHits(
        [{ eventId: 'evt_df_hit', calendarId: 'cal_work', summary: 'DF Hit' }],
        { fenceToken: store.captureFenceToken(), diskFullGuard: runGuard },
      );
      expect(dfHits.ok).toBe(false);
      expect(dfHits.stoppedReason).toBe('disk_full');

      const dfReconcile = await coordinator.reconcileSyncChanges(
        [
          {
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_df_stateless',
            op: 'delete',
          },
        ],
        { diskFullGuard: runGuard },
      );
      expect(dfReconcile.ok).toBe(false);
      expect(dfReconcile.stoppedReason).toBe('disk_full');

      // Stateless write AFTER the tripped per-run guard succeeds normally once space returns!
      env.sqlite.clearFaults();
      const postGuardWrite = await store.upsertCachedEventDocuments([
        makeEventDoc({
          id: 'evt_post_guard',
          calendar_id: 'cal_work',
          summary: 'Post Guard Recovery',
        }),
      ]);
      expect(postGuardWrite.ok).toBe(true);
      expect((await store.readEventDetail('evt_post_guard'))?.summary).toBe('Post Guard Recovery');

      // 3. Transient non-disk-full SQLite errors (`SQLITE_BUSY`) are contained via `onBackgroundError`.
      const busyErr = new Error('SQLITE_BUSY: database is locked');
      env.sqlite.failNextTransaction(busyErr);
      const busyDoc = await store.upsertCachedEventDocuments([
        makeEventDoc({ id: 'evt_busy', calendar_id: 'cal_work', summary: 'Busy Doc' }),
      ]);
      expect(busyDoc.ok).toBe(false);
      expect(busyDoc.skipped).toBe(false);
      expect(busyDoc.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const busyOcc = await store.upsertCachedOccurrences(
        [
          makeOccurrence({
            id: 'evt_busy_occ',
            calendar_id: 'cal_work',
            start: '2026-12-20T10:00:00Z',
            end: '2026-12-20T11:00:00Z',
          }),
        ],
        { timezone: 'UTC' },
      );
      expect(busyOcc.ok).toBe(false);
      expect(busyOcc.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const busyEvict = await store.evictEvents(['evt_busy']);
      expect(busyEvict.ok).toBe(false);
      expect(busyEvict.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const busyCalEvict = await store.evictCalendars(['cal_work']);
      expect(busyCalEvict.ok).toBe(false);
      expect(busyCalEvict.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const busyHit = await store.ingestSearchHits(
        [{ eventId: 'evt_busy_hit', calendarId: 'cal_work', summary: 'Busy Hit' }],
        { fenceToken: store.captureFenceToken() },
      );
      expect(busyHit.ok).toBe(false);
      expect(busyHit.error).toBe(busyErr);

      expect(backgroundErrors).toEqual([busyErr, busyErr, busyErr, busyErr, busyErr]);
    });

    it('enforces strict ADR-0036 two-bundle (Instance, User) isolation across data, fences, watermarks, queues, and rebuild generations', async () => {
      const createBundle = async (
        scope: { readonly instanceUrl: string; readonly familyId: string; readonly userId: string },
        nowMs?: () => number,
      ) => {
        const env = await createStoreCoreTestContext({ scope });
        contexts.push(env);
        const apiClient = createOutpostClient({
          baseUrl: scope.instanceUrl,
          auth: { mode: 'bearer', getAccessToken: () => `tok-${scope.userId}` },
          fetch: async () => jsonResponse({ items: [] }),
        });
        const store = createCalendarReadThroughStore({
          core: env.core,
          apiClient,
          backgroundApiClient: apiClient,
          nowMs,
        });
        const search = createOfflineSearchStore({ cache: env.cache });
        const coordinator = createSyncReconcileCoordinator({
          cache: env.core.cache,
          queue: env.core.queue,
          fences: env.core.fences,
          onDiskFull: env.core.onDiskFull,
          teardownSignal: env.ctx.teardownSignal,
          storeDelegates: createStrictSyncReconcileStoreDelegates({
            calendar: store.reconcileSyncChanges,
          }),
        });
        return { env, store, search, coordinator };
      };

      const bundleA = await createBundle(
        { instanceUrl: 'https://alpha.example.test', familyId: 'fam_a', userId: 'usr_a' },
        () => Date.parse('2099-01-01T00:00:00.000Z'), // Far-future watermark clock on bundle A
      );
      const bundleB = await createBundle(
        { instanceUrl: 'https://beta.example.test', familyId: 'fam_b', userId: 'usr_b' },
        () => Date.parse('2026-12-20T10:00:00.000Z'),
      );

      // 1. Seed identical event_id and calendar_id on BOTH bundles — verify zero cross-bundle data or watermark leakage.
      await bundleA.store.upsertCachedEventDocuments([
        makeEventDoc({
          id: 'evt_shared',
          calendar_id: 'cal_shared',
          summary: 'Alpha Secret Event',
          etag: '"a-v1"',
        }),
      ]);
      await bundleB.store.upsertCachedEventDocuments([
        makeEventDoc({
          id: 'evt_shared',
          calendar_id: 'cal_shared',
          summary: 'Beta Public Event',
          etag: '"b-v1"',
        }),
      ]);

      expect((await bundleA.store.readEventDetail('evt_shared'))?.summary).toBe(
        'Alpha Secret Event',
      );
      expect((await bundleB.store.readEventDetail('evt_shared'))?.summary).toBe(
        'Beta Public Event',
      );

      // Bundle B's monotonic watermark clock was NOT poisoned by Bundle A's 2099 clock!
      const betaUpdate = await bundleB.store.upsertCachedEventDocuments(
        [
          makeEventDoc({
            id: 'evt_shared',
            calendar_id: 'cal_shared',
            summary: 'Beta Updated Event',
            etag: '"b-v2"',
          }),
        ],
        { now: '2026-12-20T11:00:00.000Z' },
      );
      expect(betaUpdate.ok).toBe(true);
      expect(betaUpdate.writtenCount).toBe(1);
      expect((await bundleB.store.readEventDetail('evt_shared'))?.summary).toBe(
        'Beta Updated Event',
      );

      // 2. Deleting `cal_shared` on Bundle A fences ONLY Bundle A, NEVER Bundle B.
      const preTokenA = bundleA.store.captureFenceToken();
      const preTokenB = bundleB.store.captureFenceToken();

      const markA = bundleA.coordinator.markSyncTombstones([
        { pillar: 'calendar', resource_type: 'calendar', resource_id: 'cal_shared', op: 'delete' },
      ]);
      await bundleA.coordinator.reconcileSyncChanges(
        [
          {
            pillar: 'calendar',
            resource_type: 'calendar',
            resource_id: 'cal_shared',
            op: 'delete',
          },
        ],
        { tombstoneMark: markA },
      );

      expect(await bundleA.store.readEventDetail('evt_shared')).toBeNull();
      expect((await bundleB.store.readEventDetail('evt_shared'))?.summary).toBe(
        'Beta Updated Event',
      );

      // Pre-delete write is blocked on A but commits cleanly on B!
      const blockedA = await bundleA.store.ingestSearchHits(
        [{ eventId: 'evt_resurrect', calendarId: 'cal_shared', summary: 'Blocked On A' }],
        { fenceToken: preTokenA },
      );
      expect(blockedA.ingestedCount).toBe(0);
      expect(blockedA.droppedFencedCount).toBe(1);

      const allowedB = await bundleB.store.ingestSearchHits(
        [{ eventId: 'evt_beta_hit', calendarId: 'cal_shared', summary: 'Allowed On B' }],
        { fenceToken: preTokenB },
      );
      expect(allowedB.ingestedCount).toBe(1);
      expect(allowedB.droppedFencedCount).toBe(0);

      // 3. Cache rebuild & session teardown on Bundle A have zero effect on Bundle B.
      const genA = bundleA.store.captureGeneration();
      const genB = bundleB.store.captureGeneration();
      await bundleA.env.cache.rebuild();
      expect(bundleA.store.captureGeneration()).toBe(genA + 1);
      expect(bundleB.store.captureGeneration()).toBe(genB);

      await bundleA.env.runSessionTeardown();
      expect((await bundleA.store.evictEvents(['evt_any'])).stoppedReason).toBe('teardown');

      const betaStillLive = await bundleB.store.upsertCachedEventDocuments([
        makeEventDoc({
          id: 'evt_beta_after_a_teardown',
          calendar_id: 'cal_shared',
          summary: 'Beta Still Alive',
        }),
      ]);
      expect(betaStillLive.ok).toBe(true);
      expect((await bundleB.store.readEventDetail('evt_beta_after_a_teardown'))?.summary).toBe(
        'Beta Still Alive',
      );
      expect(
        (await bundleB.search.searchCalendar('Beta Still Alive')).map((h) => h.eventId),
      ).toEqual(['evt_beta_after_a_teardown']);
    });
  });
});
