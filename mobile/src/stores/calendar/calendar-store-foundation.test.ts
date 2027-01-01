/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import { CALENDAR_COLOR_PALETTE } from '../../calendar-primitives/projection';
import type {
  BirthdayOccurrence,
  CalendarEventDocument,
  CalendarEventResource,
  CalendarResource,
} from '../../calendar-primitives/types';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createOfflineSearchStore } from '../search';
import {
  CALENDAR_CACHED_BIRTHDAYS_KEY,
  CALENDAR_CACHED_CALENDARS_KEY,
  createCalendarReadThroughStore,
  createMonotonicWatermarkClock,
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

interface CalendarStoreHarness {
  readonly env: StoreCoreTestContext;
  readonly store: CalendarReadThroughStore;
  readonly search: ReturnType<typeof createOfflineSearchStore>;
  readonly fgRequests: string[];
  readonly bgRequests: string[];
  readonly backgroundErrors: unknown[];
  setCapabilities(next: CapabilitySource): void;
  setHandler(
    fn: (
      url: URL,
      init: RequestInit | undefined,
      client: 'fg' | 'bg',
    ) => Promise<Response> | Response,
  ): void;
}

async function createCalendarStoreHarness(options?: {
  readonly capabilities?: CapabilitySource;
  readonly nowMs?: () => number;
}): Promise<CalendarStoreHarness> {
  const fgRequests: string[] = [];
  const bgRequests: string[] = [];
  const backgroundErrors: unknown[] = [];
  let capabilities: CapabilitySource = options?.capabilities ?? ['calendar'];
  let handler: (
    url: URL,
    init: RequestInit | undefined,
    client: 'fg' | 'bg',
  ) => Promise<Response> | Response = (url) => {
    throw new Error(`Unhandled test HTTP request: ${url.toString()}`);
  };

  const makeFetch = (client: 'fg' | 'bg'): typeof fetch => {
    return async (input, init) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      (client === 'fg' ? fgRequests : bgRequests).push(`${parsed.pathname}${parsed.search}`);
      return handler(parsed, init, client);
    };
  };

  const env = await createStoreCoreTestContext({
    fetchImpl: makeFetch('fg'),
    capabilities,
    coreBundleOptions: {
      onBackgroundError: (error) => {
        backgroundErrors.push(error);
      },
    },
  });
  const apiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
    fetch: makeFetch('fg'),
  });
  const backgroundApiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'bg-token' },
    fetch: makeFetch('bg'),
  });

  const store = createCalendarReadThroughStore({
    core: env.core,
    apiClient,
    backgroundApiClient,
    getCapabilities: () => capabilities,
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
    fgRequests,
    bgRequests,
    backgroundErrors,
    setCapabilities: (next) => {
      capabilities = next;
    },
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('CalendarReadThroughStore foundation (#1713)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(options?: {
    readonly capabilities?: CapabilitySource;
    readonly nowMs?: () => number;
  }): Promise<CalendarStoreHarness> {
    const h = await createCalendarStoreHarness(options);
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  describe('store surface & monotonic watermark clock', () => {
    it('freezes the store instance and generates strictly ordered ISO timestamps across same-millisecond and backward-clock calls', async () => {
      const { store } = await setup();
      expect(Object.isFrozen(store)).toBe(true);

      let fakeNow = Date.parse('2026-12-20T10:00:00.000Z');
      const clock = createMonotonicWatermarkClock(() => fakeNow);

      const t1 = clock.next();
      const t2 = clock.next();
      const t3 = clock.next();

      expect(t1).toBe('2026-12-20T10:00:00.000Z');
      expect(t2 > t1).toBe(true);
      expect(t3 > t2).toBe(true);

      // Clock jumps backward by 5 seconds -> watermark still advances strictly
      fakeNow -= 5_000;
      const t4 = clock.next();
      expect(t4 > t3).toBe(true);

      // Clock advances forward by 10 seconds -> watermark adopts the newer wall clock
      fakeNow += 10_000;
      const t5 = clock.next();
      expect(t5).toBe('2026-12-20T10:00:05.000Z');
      expect(t5 > t4).toBe(true);

      // Explicit override canonicalizes to 24-char UTC ISO without regressing future ticks
      const explicitPast = clock.next('2026-12-20T09:00:00Z');
      expect(explicitPast).toBe('2026-12-20T09:00:00.000Z');
      expect(explicitPast < '2026-12-20T09:00:00.500Z').toBe(true);

      const explicitOffset = clock.next('2026-12-20T11:00:00+02:00');
      expect(explicitOffset).toBe('2026-12-20T09:00:00.000Z');

      // Invalid override string falls back cleanly to a strictly monotonic generated tick
      const fromInvalid = clock.next('not-a-timestamp');
      expect(fromInvalid > t5).toBe(true);
      expect(fromInvalid).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

      const t6 = clock.next();
      expect(t6 > fromInvalid).toBe(true);
    });
  });

  describe('readCalendars', () => {
    it('reads canonical cache_values envelope, legacy { calendars } envelope, legacy raw array, and falls back to distinct calendar_search_items with palette colors', async () => {
      const { env, store, search } = await setup();

      expect(await store.readCalendars()).toEqual([]);

      // 1. Search-index fallback when cache_values is empty (shares distinct-calendar query with stores.search)
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO calendar_search_items (
            event_id, recurrence_id, calendar_id, calendar_name, summary,
            starts_at, ends_at, wall_start, wall_end, timezone, all_day, recurring, indexed_at
          ) VALUES
            ('e1', '', 'cal_work', 'Old Work', 'Standup', '2026-12-10T09:00:00Z', '2026-12-10T09:30:00Z', '2026-12-10T09:00:00', '2026-12-10T09:30:00', 'UTC', 0, 0, '2026-12-10T00:00:00.000Z'),
            ('e2', '', 'cal_work', 'Work', 'Retro', '2026-12-11T09:00:00Z', '2026-12-11T09:30:00Z', '2026-12-11T09:00:00', '2026-12-11T09:30:00', 'UTC', 0, 0, '2026-12-15T00:00:00.000Z'),
            ('e3', '', 'cal_work', '', 'Blank name newer', '2026-12-12T09:00:00Z', '2026-12-12T09:30:00Z', '2026-12-12T09:00:00', '2026-12-12T09:30:00', 'UTC', 0, 0, '2026-12-20T00:00:00.000Z'),
            ('e4', '', 'cal_unnamed', '', 'Unnamed cal', '2026-12-13T09:00:00Z', '2026-12-13T09:30:00Z', '2026-12-13T09:00:00', '2026-12-13T09:30:00', 'UTC', 0, 0, '2026-12-13T00:00:00.000Z')`,
        );
      });

      const fromSearchFallback = await store.readCalendars();
      expect(fromSearchFallback).toEqual([
        {
          id: 'cal_unnamed',
          name: 'Calendar',
          slug: 'cal_unnamed',
          color: CALENDAR_COLOR_PALETTE[0]!.color,
          order: 0,
          hidden: false,
          read_only: false,
          dav_exposed: false,
          etag: '',
        },
        {
          id: 'cal_work',
          name: 'Work',
          slug: 'cal_work',
          color: CALENDAR_COLOR_PALETTE[1]!.color,
          order: 1,
          hidden: false,
          read_only: false,
          dav_exposed: false,
          etag: '',
        },
      ]);

      // Confirm stores.search.listCachedCalendars sees the same distinct calendars (with its own fallback label/color)
      const searchCals = await search.listCachedCalendars();
      expect(searchCals.map((c) => ({ id: c.id, name: c.name, color: c.color }))).toEqual([
        { id: 'cal_unnamed', name: 'cal_unnamed', color: '' },
        { id: 'cal_work', name: 'Work', color: '' },
      ]);

      // 2. Legacy raw array in cache_values takes precedence over search fallback
      const legacyArrCal = makeCalendar({
        id: 'cal_arr',
        name: 'Legacy Array',
        color: '#dc2626',
        read_only: true,
      });
      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, [legacyArrCal]);
      expect(await store.readCalendars()).toEqual([legacyArrCal]);

      // 3. Legacy { calendars, cachedAt } object envelope takes precedence
      const legacyObjCal = makeCalendar({
        id: 'cal_obj',
        name: 'Legacy Obj',
        color: '#16a34a',
        hidden: true,
      });
      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
        calendars: [legacyObjCal],
        cachedAt: '2026-12-19T00:00:00.000Z',
      });
      expect(await store.readCalendars()).toEqual([legacyObjCal]);

      // 4. Canonical { data, cachedAt } envelope takes precedence
      const canonicalCal = makeCalendar({
        id: 'cal_canon',
        name: 'Canonical',
        color: '#0d9488',
        dav_exposed: true,
      });
      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
        data: [canonicalCal],
        cachedAt: '2026-12-20T00:00:00.000Z',
      });
      expect(await store.readCalendars()).toEqual([canonicalCal]);

      // 5. Explicit empty cached array does not fall back to stale search rows
      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
        data: [],
        cachedAt: '2026-12-21T00:00:00.000Z',
      });
      expect(await store.readCalendars()).toEqual([]);

      // 6. Malformed entry inside cached array is filtered out without discarding valid entries
      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
        data: [canonicalCal, { broken: true }, null],
        cachedAt: '2026-12-22T00:00:00.000Z',
      });
      expect(await store.readCalendars()).toEqual([canonicalCal]);
    });
  });

  describe('readOccurrencesRange', () => {
    it('merges bulk occurrences and search items (bulk wins), applies viewer timezone boundaries, and attaches start_zone only for floating starts', async () => {
      const { env, store } = await setup();

      // Invalid/empty ranges short-circuit cleanly
      expect(
        await store.readOccurrencesRange({
          start: '2026-12-10',
          end: '2026-12-10',
          timezone: 'UTC',
        }),
      ).toEqual({ items: [], incomplete: false });
      expect(
        await store.readOccurrencesRange({
          start: 'not-a-date',
          end: '2026-12-11',
          timezone: 'UTC',
        }),
      ).toEqual({ items: [], incomplete: false });

      const bulkOverlap: CalendarEventResource = {
        id: 'evt_shared',
        calendar_id: 'cal_work',
        summary: 'Shared Event (Rich Bulk)',
        start: '2026-12-10T15:00:00Z',
        end: '2026-12-10T16:00:00Z',
        editable_start: true,
        recurring: false,
        participation: 'accepted',
        etag: '"bulk-1"',
      };

      // Event at 2026-12-11T02:00:00Z is still 2026-12-10 19:00 in America/Denver (UTC-7)
      const tzEdgeBulk: CalendarEventResource = {
        id: 'evt_tz_edge',
        calendar_id: 'cal_work',
        summary: 'Denver Evening',
        start: '2026-12-11T02:00:00Z',
        end: '2026-12-11T03:00:00Z',
        editable_start: true,
        recurring: false,
        etag: '"tz-1"',
      };

      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO calendar_cached_occurrences (
            occurrence_key, event_id, recurrence_id, calendar_id,
            start_iso, end_iso, start_ms, end_ms, all_day,
            payload_json, etag, sync_generation, cached_at
          ) VALUES
            ('cal_work|evt_shared||2026-12-10T15:00:00Z', 'evt_shared', '', 'cal_work',
             '2026-12-10T15:00:00Z', '2026-12-10T16:00:00Z', ?, ?, 0, ?, '"bulk-1"', 'g1', '2026-12-10T00:00:00.000Z'),
            ('cal_work|evt_tz_edge||2026-12-11T02:00:00Z', 'evt_tz_edge', '', 'cal_work',
             '2026-12-11T02:00:00Z', '2026-12-11T03:00:00Z', ?, ?, 0, ?, '"tz-1"', 'g1', '2026-12-10T00:00:00.000Z')`,
          [
            Date.parse('2026-12-10T15:00:00Z'),
            Date.parse('2026-12-10T16:00:00Z'),
            JSON.stringify(bulkOverlap),
            Date.parse('2026-12-11T02:00:00Z'),
            Date.parse('2026-12-11T03:00:00Z'),
            JSON.stringify(tzEdgeBulk),
          ],
        );

        await tx.run(
          `INSERT INTO calendar_search_items (
            event_id, recurrence_id, calendar_id, calendar_name, summary, location,
            starts_at, ends_at, wall_start, wall_end, timezone, all_day, recurring, etag, indexed_at
          ) VALUES
            ('evt_shared', '', 'cal_work', 'Work', 'Shared Event (Search)', 'Room A',
             '2026-12-10T15:00:00Z', '2026-12-10T16:00:00Z', '2026-12-10T15:00:00', '2026-12-10T16:00:00', 'UTC', 0, 0, '"search-1"', '2026-12-10T00:00:00.000Z'),
            ('evt_zoned_search', '', 'cal_work', 'Work', 'Zoned Search Only', 'Room B',
             '2026-12-10T18:00:00Z', '2026-12-10T19:00:00Z', '2026-12-10T11:00:00', '2026-12-10T12:00:00', 'America/Denver', 0, 0, '"z1"', '2026-12-10T00:00:00.000Z'),
            ('evt_floating_search', '', 'cal_work', 'Work', 'Floating Local Time', '',
             '2026-12-10T09:00:00', '2026-12-10T10:00:00', '2026-12-10T09:00:00', '2026-12-10T10:00:00', 'America/Denver', 0, 0, '"f1"', '2026-12-10T00:00:00.000Z'),
            ('evt_allday_search', '', 'cal_work', 'Work', 'Multi-day Conf', '',
             '2026-12-06', '2026-12-12', '2026-12-06', '2026-12-12', 'America/Denver', 1, 0, '"ad1"', '2026-12-10T00:00:00.000Z')`,
        );
      });

      const denverRes = await store.readOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'America/Denver',
      });
      expect(denverRes.incomplete).toBe(false);
      expect(denverRes.items.map((e) => e.id).sort()).toEqual([
        'evt_allday_search',
        'evt_floating_search',
        'evt_shared',
        'evt_tz_edge',
        'evt_zoned_search',
      ]);

      // Bulk row won over search row (retaining participation & bulk summary)
      const shared = denverRes.items.find((e) => e.id === 'evt_shared');
      expect(shared?.summary).toBe('Shared Event (Rich Bulk)');
      expect(shared?.participation).toBe('accepted');

      // start_zone attached ONLY for floating/unresolved starts, NOT zoned UTC instants or all-day events
      const zoned = denverRes.items.find((e) => e.id === 'evt_zoned_search');
      expect(zoned?.start_zone).toBeUndefined();
      expect(zoned?.occurrence_details?.location).toBe('Room B');

      const floating = denverRes.items.find((e) => e.id === 'evt_floating_search');
      expect(floating?.start_zone).toBe('America/Denver');

      const allday = denverRes.items.find((e) => e.id === 'evt_allday_search');
      expect(allday?.start_zone).toBeUndefined();

      // In UTC, 2026-12-11T02:00:00Z is NOT in [2026-12-10, 2026-12-11)
      const utcRes = await store.readOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'UTC',
      });
      expect(utcRes.items.some((e) => e.id === 'evt_tz_edge')).toBe(false);
    });

    it('suppresses recurring master rows globally when any concrete instance exists in either table (even outside ±2 days) or when master start is in excluded_dates_json', async () => {
      const { env, store } = await setup();

      const farBulkInstance: CalendarEventResource = {
        id: 'evt_rec_bulk_far',
        recurrence_id: '2026-12-28T09:00:00Z',
        calendar_id: 'cal_work',
        summary: 'Weekly Bulk Far',
        start: '2026-12-28T09:00:00Z',
        end: '2026-12-28T10:00:00Z',
        editable_start: true,
        recurring: true,
        etag: '"rb1"',
      };

      await env.cache.withTransaction(async (tx) => {
        // Concrete instance weeks away in calendar_cached_occurrences for evt_rec_bulk_far
        await tx.run(
          `INSERT INTO calendar_cached_occurrences (
            occurrence_key, event_id, recurrence_id, calendar_id,
            start_iso, end_iso, start_ms, end_ms, all_day,
            payload_json, etag, sync_generation, cached_at
          ) VALUES (
            'cal_work|evt_rec_bulk_far|2026-12-28T09:00:00Z|2026-12-28T09:00:00Z',
            'evt_rec_bulk_far', '2026-12-28T09:00:00Z', 'cal_work',
            '2026-12-28T09:00:00Z', '2026-12-28T10:00:00Z', ?, ?, 0, ?, '"rb1"', 'g1', '2026-12-10T00:00:00.000Z'
          )`,
          [
            Date.parse('2026-12-28T09:00:00Z'),
            Date.parse('2026-12-28T10:00:00Z'),
            JSON.stringify(farBulkInstance),
          ],
        );

        await tx.run(
          `INSERT INTO calendar_search_items (
            event_id, recurrence_id, calendar_id, calendar_name, summary,
            starts_at, ends_at, wall_start, wall_end, timezone, all_day, recurring, excluded_dates_json, indexed_at
          ) VALUES
            -- Master whose only concrete instance is 3 weeks away in calendar_cached_occurrences -> MUST be suppressed
            ('evt_rec_bulk_far', '', 'cal_work', 'Work', 'Weekly Bulk Far',
             '2026-12-07T09:00:00Z', '2026-12-07T10:00:00Z', '2026-12-07T09:00:00', '2026-12-07T10:00:00', 'UTC', 0, 1, '[]', '2026-12-07T00:00:00.000Z'),

            -- Master whose only concrete instance is 3 weeks away in calendar_search_items -> MUST be suppressed
            ('evt_rec_search_far', '', 'cal_work', 'Work', 'Weekly Search Far',
             '2026-12-07T10:00:00Z', '2026-12-07T11:00:00Z', '2026-12-07T10:00:00', '2026-12-07T11:00:00', 'UTC', 0, 1, '[]', '2026-12-07T00:00:00.000Z'),
            ('evt_rec_search_far', '2026-12-28T10:00:00Z', 'cal_work', 'Work', 'Weekly Search Far Override',
             '2026-12-28T10:00:00Z', '2026-12-28T11:00:00Z', '2026-12-28T10:00:00', '2026-12-28T11:00:00', 'UTC', 0, 1, '[]', '2026-12-07T00:00:00.000Z'),

            -- Master whose start date is excluded via civil-date EXDATE -> MUST be suppressed
            ('evt_rec_exdate_date', '', 'cal_work', 'Work', 'Excluded First Day',
             '2026-12-07T11:00:00Z', '2026-12-07T12:00:00Z', '2026-12-07T11:00:00', '2026-12-07T12:00:00', 'UTC', 0, 1, '["2026-12-07"]', '2026-12-07T00:00:00.000Z'),

            -- Master whose start instant is excluded via RFC3339 EXDATE -> MUST be suppressed
            ('evt_rec_exdate_iso', '', 'cal_work', 'Work', 'Excluded First Instant',
             '2026-12-07T12:00:00Z', '2026-12-07T13:00:00Z', '2026-12-07T12:00:00', '2026-12-07T13:00:00', 'UTC', 0, 1, '["2026-12-07T12:00:00.000Z"]', '2026-12-07T00:00:00.000Z'),

            -- Master with NO concrete instances and only a FUTURE date excluded -> MUST still render on Dec 7
            ('evt_rec_master_valid', '', 'cal_work', 'Work', 'Valid Master Fallback',
             '2026-12-07T13:00:00Z', '2026-12-07T14:00:00Z', '2026-12-07T13:00:00', '2026-12-07T14:00:00', 'UTC', 0, 1, '["2026-12-14"]', '2026-12-07T00:00:00.000Z')`,
        );
      });

      const res = await store.readOccurrencesRange({
        start: '2026-12-07',
        end: '2026-12-08',
        timezone: 'UTC',
      });
      expect(res.items.map((e) => e.id)).toEqual(['evt_rec_master_valid']);
    });

    it('uses event local civil date (not UTC date) when matching date-only EXDATE on timed recurring masters', async () => {
      const { env, store } = await setup();

      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO calendar_search_items (
            event_id, recurrence_id, calendar_id, calendar_name, summary,
            starts_at, ends_at, wall_start, wall_end, timezone, all_day, recurring, excluded_dates_json, indexed_at
          ) VALUES
            -- Starts 2026-03-10 20:00 America/New_York (= 2026-03-11T00:00:00Z); date-only EXDATE is 2026-03-11 -> MUST NOT suppress
            ('evt_ny_wall', '', 'cal_work', 'Work', 'NY Evening (wall_start)',
             '2026-03-11T00:00:00Z', '2026-03-11T01:00:00Z', '2026-03-10T20:00:00', '2026-03-10T21:00:00', 'America/New_York', 0, 1, '["2026-03-11"]', '2026-03-10T00:00:00.000Z'),

            -- Same NY evening event without wall_start -> projected via timezone to 2026-03-10 -> date-only EXDATE 2026-03-11 MUST NOT suppress
            ('evt_ny_tz_only', '', 'cal_work', 'Work', 'NY Evening (tz projection)',
             '2026-03-11T00:00:00Z', '2026-03-11T01:00:00Z', '', '', 'America/New_York', 0, 1, '["2026-03-11"]', '2026-03-10T00:00:00.000Z'),

            -- Same NY evening event with date-only EXDATE 2026-03-10 (actual NY civil date) -> MUST suppress
            ('evt_ny_excluded_local', '', 'cal_work', 'Work', 'NY Evening (excluded Mar 10)',
             '2026-03-11T00:00:00Z', '2026-03-11T01:00:00Z', '2026-03-10T20:00:00', '2026-03-10T21:00:00', 'America/New_York', 0, 1, '["2026-03-10"]', '2026-03-10T00:00:00.000Z')`,
        );
      });

      const res = await store.readOccurrencesRange({
        start: '2026-03-10',
        end: '2026-03-11',
        timezone: 'America/New_York',
      });
      expect(res.items.map((e) => e.id).sort()).toEqual(['evt_ny_tz_only', 'evt_ny_wall']);
    });
  });

  describe('readBirthdaysRange', () => {
    it('reads canonical envelope, legacy { items } envelope, and legacy raw array filtered inclusively to [from, to]', async () => {
      const { env, store } = await setup();

      const b1: BirthdayOccurrence = { contact_id: 'c1', summary: 'Ada', date: '2026-12-01' };
      const b2: BirthdayOccurrence = {
        contact_id: 'c2',
        summary: 'Grace',
        date: '2026-12-15',
      };
      const b3: BirthdayOccurrence = {
        contact_id: 'c3',
        summary: 'Linus',
        date: '2026-12-31',
      };

      expect(await store.readBirthdaysRange({ from: '2026-12-01', to: '2026-12-31' })).toEqual([]);
      expect(await store.readBirthdaysRange({ from: '2026-12-31', to: '2026-12-01' })).toEqual([]);

      // Legacy raw array
      await env.cache.setValue(CALENDAR_CACHED_BIRTHDAYS_KEY, [b1, b2, b3]);
      expect(await store.readBirthdaysRange({ from: '2026-12-01', to: '2026-12-15' })).toEqual([
        b1,
        b2,
      ]);

      // Legacy { items, cachedAt } object envelope
      await env.cache.setValue(CALENDAR_CACHED_BIRTHDAYS_KEY, {
        items: [b1, b2, b3],
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      expect(await store.readBirthdaysRange({ from: '2026-12-15', to: '2026-12-31' })).toEqual([
        b2,
        b3,
      ]);

      // Canonical { data, cachedAt } envelope
      await env.cache.setValue(CALENDAR_CACHED_BIRTHDAYS_KEY, {
        data: [b1, b2, b3],
        cachedAt: '2026-12-02T00:00:00.000Z',
      });
      expect(await store.readBirthdaysRange({ from: '2026-12-15', to: '2026-12-15' })).toEqual([
        b2,
      ]);

      // One malformed entry in cached birthdays does not discard valid entries
      await env.cache.setValue(CALENDAR_CACHED_BIRTHDAYS_KEY, {
        data: [b1, { corrupted: true }, null, b3],
        cachedAt: '2026-12-03T00:00:00.000Z',
      });
      expect(await store.readBirthdaysRange({ from: '2026-12-01', to: '2026-12-31' })).toEqual([
        b1,
        b3,
      ]);
    });
  });

  describe('readEventDetail', () => {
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
        recurring: true,
        etag: '"doc-1"',
        icalendar: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR',
        alarm_offsets: null,
        other_alarms: 0,
        attendees: ['ada@example.test'],
        can_counter: true,
        participation: 'needs_action',
        attendee_statuses: [{ email: 'ada@example.test', status: 'accepted' }],
        ...overrides,
      };
    }

    it('matches exact (eventId, recurrenceId), gates master fallback on allowMasterFallback and strips interactive participation fields on master fallback', async () => {
      const { env, store } = await setup();

      const masterDoc = makeEventDoc({
        id: 'evt_invite',
        summary: 'Weekly Sync (Master)',
        description: 'Series agenda',
        location: 'Room 1',
      });
      const occDoc = makeEventDoc({
        id: 'evt_invite',
        recurrence_id: '2026-12-17T15:00:00Z',
        summary: 'Weekly Sync (Dec 17)',
        participation: 'accepted',
        can_counter: false,
      });

      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO calendar_cached_events (event_id, recurrence_id, calendar_id, payload_json, etag, cached_at)
           VALUES
             ('evt_invite', '', 'cal_work', ?, '"doc-1"', '2026-12-10T00:00:00.000Z'),
             ('evt_invite', '2026-12-17T15:00:00Z', 'cal_work', ?, '"doc-1"', '2026-12-10T00:00:00.000Z')`,
          [JSON.stringify(masterDoc), JSON.stringify(occDoc)],
        );
      });

      // Blank id -> null
      expect(await store.readEventDetail('   ')).toBeNull();

      // Exact master match retains interactive participation fields
      expect(await store.readEventDetail('evt_invite')).toEqual(masterDoc);

      // Exact occurrence match retains occurrence participation fields
      expect(
        await store.readEventDetail('evt_invite', { recurrenceId: '2026-12-17T15:00:00Z' }),
      ).toEqual(occDoc);

      // Missing occurrence without allowMasterFallback returns null (no master RSVP bleed online)
      expect(
        await store.readEventDetail('evt_invite', { recurrenceId: '2026-12-24T15:00:00Z' }),
      ).toBeNull();
      expect(
        await store.readEventDetail('evt_invite', {
          recurrenceId: '2026-12-24T15:00:00Z',
          allowMasterFallback: false,
        }),
      ).toBeNull();

      // Missing occurrence WITH allowMasterFallback returns master with participation/attendee_statuses stripped & can_counter=false
      const fallback = await store.readEventDetail('evt_invite', {
        recurrenceId: '2026-12-24T15:00:00Z',
        allowMasterFallback: true,
      });
      expect(fallback).not.toBeNull();
      expect(fallback?.summary).toBe('Weekly Sync (Master)');
      expect(fallback?.description).toBe('Series agenda');
      expect(fallback?.location).toBe('Room 1');
      expect(fallback?.attendees).toEqual(['ada@example.test']);
      expect(fallback?.participation).toBeUndefined();
      expect(fallback?.attendee_statuses).toBeUndefined();
      expect(fallback?.can_counter).toBe(false);
    });

    it('falls back strictly to calendar_search_items only when fallbackToSearchIndex is true (exact -> master if allowed, never arbitrary other occurrence)', async () => {
      const { env, store } = await setup();

      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO calendar_search_items (
            event_id, recurrence_id, calendar_id, calendar_name, summary, location, description,
            attendees_json, starts_at, ends_at, wall_start, wall_end, timezone,
            all_day, recurring, recurrence_json, etag, indexed_at
          ) VALUES
            ('evt_search_series', '', 'cal_work', 'Work', 'Search Master', 'HQ', 'Master notes',
             '["ada@example.test"]', '2026-12-10T09:00:00', '2026-12-10T10:00:00',
             '2026-12-10T09:00:00', '2026-12-10T10:00:00', 'America/Denver',
             0, 1, '{"frequency":"weekly","interval":1}', '"s-master"', '2026-12-10T00:00:00.000Z'),
            ('evt_search_series', '2026-12-17T09:00:00Z', 'cal_work', 'Work', 'Search Dec 17', 'Room 2', 'Override notes',
             '["grace@example.test"]', '2026-12-17T09:00:00Z', '2026-12-17T10:00:00Z',
             '2026-12-17T09:00:00', '2026-12-17T10:00:00', 'UTC',
             0, 1, NULL, '"s-occ"', '2026-12-10T00:00:00.000Z'),
            ('evt_only_other_occ', '2026-12-14T10:00:00Z', 'cal_work', 'Work', 'Dec 14 Only', '', '',
             '[]', '2026-12-14T10:00:00Z', '2026-12-14T11:00:00Z',
             '2026-12-14T10:00:00', '2026-12-14T11:00:00', 'UTC',
             0, 1, NULL, '"s-other"', '2026-12-10T00:00:00.000Z')`,
        );
      });

      // Disabled by default
      expect(await store.readEventDetail('evt_search_series')).toBeNull();

      // Exact occurrence match in search index (zoned UTC -> no start_zone; read-only participation omitted)
      const exactOcc = await store.readEventDetail('evt_search_series', {
        recurrenceId: '2026-12-17T09:00:00Z',
        fallbackToSearchIndex: true,
      });
      expect(exactOcc).toMatchObject({
        id: 'evt_search_series',
        recurrence_id: '2026-12-17T09:00:00Z',
        calendar_id: 'cal_work',
        summary: 'Search Dec 17',
        location: 'Room 2',
        description: 'Override notes',
        attendees: ['grace@example.test'],
        can_counter: false,
      });
      expect(exactOcc?.participation).toBeUndefined();
      expect(exactOcc?.attendee_statuses).toBeUndefined();
      expect(exactOcc?.start_zone).toBeUndefined();

      // Missing occurrence in search index without allowMasterFallback -> null
      expect(
        await store.readEventDetail('evt_search_series', {
          recurrenceId: '2026-12-24T09:00:00Z',
          fallbackToSearchIndex: true,
          allowMasterFallback: false,
        }),
      ).toBeNull();

      // Missing occurrence in search index WITH allowMasterFallback -> synthesizes master (floating start attaches start_zone)
      const masterFallback = await store.readEventDetail('evt_search_series', {
        recurrenceId: '2026-12-24T09:00:00Z',
        fallbackToSearchIndex: true,
        allowMasterFallback: true,
      });
      expect(masterFallback).toMatchObject({
        id: 'evt_search_series',
        summary: 'Search Master',
        location: 'HQ',
        description: 'Master notes',
        timezone: 'America/Denver',
        start_zone: 'America/Denver',
        recurrence: { frequency: 'weekly', interval: 1 },
        can_counter: false,
      });
      expect(masterFallback?.participation).toBeUndefined();
      expect(masterFallback?.attendee_statuses).toBeUndefined();

      // NEVER falls back to an arbitrary other occurrence (neither when requesting another recurrenceId nor when requesting master)
      expect(
        await store.readEventDetail('evt_only_other_occ', {
          recurrenceId: '2026-12-21T10:00:00Z',
          fallbackToSearchIndex: true,
          allowMasterFallback: true,
        }),
      ).toBeNull();
      expect(
        await store.readEventDetail('evt_only_other_occ', {
          fallbackToSearchIndex: true,
          allowMasterFallback: true,
        }),
      ).toBeNull();
    });
  });

  describe('fetchCalendars', () => {
    it('paginates /api/v1/calendars, sorts via compareCalendars, returns minimum latestSeq, supports client mode & backgroundCacheWrite, and persists canonical cache_values envelope', async () => {
      const { env, store, fgRequests, bgRequests, setHandler } = await setup();

      const calWork = makeCalendar({ id: 'cal_b', name: 'Work', order: 1, color: '#16a34a' });
      const calAlpha = makeCalendar({ id: 'cal_a', name: 'Alpha', order: 1, color: '#3b82f6' });
      const calPersonal = makeCalendar({
        id: 'cal_p',
        name: 'Personal',
        order: 0,
        color: '#ea580c',
      });

      setHandler((url) => {
        if (url.pathname !== '/api/v1/calendars') {
          throw new Error(`Unexpected path: ${url.pathname}`);
        }
        const after = url.searchParams.get('after');
        if (!after) {
          return jsonResponse(
            { items: [calWork, calAlpha], next_cursor: 'page_2' },
            { headers: { 'X-Outpost-Latest-Seq': '250' } },
          );
        }
        expect(after).toBe('page_2');
        return jsonResponse(
          { items: [calPersonal], next_cursor: null },
          { headers: { 'X-Outpost-Latest-Seq': '240' } },
        );
      });

      const res = await store.fetchCalendars();
      expect(res).toEqual({
        data: [calPersonal, calAlpha, calWork],
        latestSeq: '240',
        cacheCommitted: true,
        cacheWriteOutcome: 'committed',
      });
      expect(fgRequests).toEqual(['/api/v1/calendars', '/api/v1/calendars?after=page_2']);
      expect(bgRequests).toEqual([]);
      expect(await store.readCalendars()).toEqual([calPersonal, calAlpha, calWork]);

      // Stored using canonical cache_values envelope { data, cachedAt }
      const rawStored = await env.cache.getValue<{ data?: unknown; cachedAt?: string }>(
        CALENDAR_CACHED_CALENDARS_KEY,
      );
      expect(rawStored?.data).toEqual([calPersonal, calAlpha, calWork]);
      expect(typeof rawStored?.cachedAt).toBe('string');

      // Background client + backgroundCacheWrite schedules write cleanly
      const bgRes = await store.fetchCalendars({
        client: 'background',
        backgroundCacheWrite: true,
      });
      expect(bgRes.cacheCommitted).toBe(false);
      expect(bgRes.cacheWriteOutcome).toBe('scheduled');
      expect(bgRequests).toEqual(['/api/v1/calendars', '/api/v1/calendars?after=page_2']);
      await env.core.queue.drain();
      expect(await store.readCalendars()).toEqual([calPersonal, calAlpha, calWork]);
    });

    it('drops fenced deleted calendar IDs at commit time and preserves fresher out-of-order responses', async () => {
      const { env, store, setHandler } = await setup();

      const calKeep = makeCalendar({ id: 'cal_keep', name: 'Keep', order: 0 });
      const calDeleted = makeCalendar({ id: 'cal_deleted', name: 'Deleted', order: 1 });
      const req1Gate = createDeferred<void>();

      let callCount = 0;
      setHandler(async () => {
        callCount += 1;
        if (callCount === 1) {
          await req1Gate.promise;
          return jsonResponse({ items: [calKeep, calDeleted] });
        }
        return jsonResponse({ items: [calKeep, calDeleted] });
      });

      // Start fetch #1 before calendar deletion fence is recorded
      const fetch1 = store.fetchCalendars();
      await flushMicrotasks();

      // Concurrent calendar delete fences ONLY ('calendar', 'cal_deleted')
      env.core.fences.fenceId('calendar', 'cal_deleted');

      req1Gate.resolve();
      const res1 = await fetch1;
      expect(res1.cacheCommitted).toBe(true);
      // Both returned data and persisted cache drop cal_deleted while keeping cal_keep
      expect(res1.data).toEqual([calKeep]);
      expect(await store.readCalendars()).toEqual([calKeep]);

      // Now verify out-of-order freshness: older slow request does NOT overwrite newer committed fetch
      const slowGate = createDeferred<void>();
      const calOld = makeCalendar({ id: 'cal_old', name: 'Old Snapshot', order: 0 });
      const calNew = makeCalendar({ id: 'cal_new', name: 'New Snapshot', order: 0 });
      let reqIdx = 0;
      setHandler(async () => {
        reqIdx += 1;
        if (reqIdx === 1) {
          await slowGate.promise;
          return jsonResponse({ items: [calOld] });
        }
        return jsonResponse({ items: [calNew] });
      });

      const slowReq = store.fetchCalendars();
      await flushMicrotasks();
      const fastReq = await store.fetchCalendars();
      expect(fastReq.cacheCommitted).toBe(true);
      expect(await store.readCalendars()).toEqual([calNew]);

      slowGate.resolve();
      const slowRes = await slowReq;
      expect(slowRes.cacheCommitted).toBe(false);
      expect(slowRes.cacheWriteOutcome).toBe('skipped');
      expect(await store.readCalendars()).toEqual([calNew]);
    });

    it('discards stale writes across cache rebuild generation changes and contains disk-full errors cleanly', async () => {
      const { env, store, setHandler } = await setup();

      const calBeforeRebuild = makeCalendar({ id: 'cal_pre', name: 'Pre Rebuild', order: 0 });
      const gate = createDeferred<void>();
      setHandler(async () => {
        await gate.promise;
        return jsonResponse({ items: [calBeforeRebuild] });
      });

      const pendingFetch = store.fetchCalendars();
      await flushMicrotasks();

      // Simulate 410 / corruption rebuild advancing cache rebuild generation mid-fetch
      await env.cache.rebuild();
      gate.resolve();

      const staleRes = await pendingFetch;
      expect(staleRes.data).toEqual([calBeforeRebuild]);
      expect(staleRes.cacheCommitted).toBe(false);
      expect(staleRes.cacheWriteOutcome).toBe('skipped');
      expect(await store.readCalendars()).toEqual([]);

      // Disk-full containment: stateless write catches SQLITE_FULL, notifies onDiskFull, and recovers on next write
      const calAfter = makeCalendar({ id: 'cal_after', name: 'Recovered', order: 0 });
      setHandler(() => jsonResponse({ items: [calAfter] }));

      env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
      const fullRes = await store.fetchCalendars();
      expect(fullRes.data).toEqual([calAfter]);
      expect(fullRes.cacheCommitted).toBe(false);
      expect(fullRes.cacheWriteOutcome).toBe('skipped');
      expect(env.diskFullErrors).toHaveLength(1);
      expect(await store.readCalendars()).toEqual([]);

      // Subsequent write succeeds without sticky session latch
      const recoveredRes = await store.fetchCalendars();
      expect(recoveredRes.cacheCommitted).toBe(true);
      expect(recoveredRes.cacheWriteOutcome).toBe('committed');
      expect(await store.readCalendars()).toEqual([calAfter]);

      // Per-run DiskFullGuard latches only that run
      const runGuard = env.ctx.createDiskFullGuard();
      env.sqlite.failNextTransaction(new Error('ENOSPC: no space left on device'));
      const guardedFail = await store.fetchCalendars({ diskFullGuard: runGuard });
      expect(guardedFail.cacheCommitted).toBe(false);
      expect(guardedFail.cacheWriteOutcome).toBe('skipped');
      expect(runGuard.isDiskFull()).toBe(true);

      // Non-disk-full SQLite error is contained (live data still returned, onBackgroundError notified)
      const {
        store: errStore,
        env: errEnv,
        backgroundErrors,
        setHandler: setErrHandler,
      } = await setup();
      setErrHandler(() => jsonResponse({ items: [calAfter] }));
      errEnv.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
      const busyRes = await errStore.fetchCalendars();
      expect(busyRes).toEqual({
        data: [calAfter],
        latestSeq: null,
        cacheCommitted: false,
        cacheWriteOutcome: 'failed',
      });
      expect(backgroundErrors).toHaveLength(1);
    });
  });

  describe('fetchBirthdaysRange', () => {
    it('chunks at 369 days (limit=200) when calendar_occurrence_batch is advertised (via ctx or override) vs 60 days legacy, and follows next_cursor even on empty pages', async () => {
      const { store, fgRequests, setCapabilities, setHandler } = await setup({
        capabilities: ['calendar'],
      });

      // Invalid range short-circuits without network calls
      const invalid = await store.fetchBirthdaysRange({ from: '2026-12-31', to: '2026-12-01' });
      expect(invalid).toEqual({
        data: [],
        latestSeq: null,
        cacheCommitted: false,
        cacheWriteOutcome: 'skipped',
      });
      expect(fgRequests).toEqual([]);

      // 1. Legacy mode (no calendar_occurrence_batch): 100-day range splits into 61-day (from..from+60) + remainder, NO limit param
      const b1: BirthdayOccurrence = { contact_id: 'c1', summary: 'Ada', date: '2026-01-15' };
      const b2: BirthdayOccurrence = {
        contact_id: 'c2',
        summary: 'Grace',
        date: '2026-03-20',
      };
      setHandler((url) => {
        expect(url.pathname).toBe('/api/v1/calendar/birthdays');
        expect(url.searchParams.get('limit')).toBeNull();
        const from = url.searchParams.get('from');
        const after = url.searchParams.get('after');
        if (from === '2026-01-01' && !after) {
          // Empty page with non-empty next_cursor MUST still follow next_cursor!
          return jsonResponse(
            { items: [], next_cursor: 'empty_page_cursor' },
            { headers: { 'X-Outpost-Latest-Seq': '500' } },
          );
        }
        if (from === '2026-01-01' && after === 'empty_page_cursor') {
          return jsonResponse(
            { items: [b1], next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '490' } },
          );
        }
        return jsonResponse(
          { items: [b2, b1], next_cursor: null },
          { headers: { 'X-Outpost-Latest-Seq': '495' } },
        );
      });

      const legacyRes = await store.fetchBirthdaysRange({
        from: '2026-01-01',
        to: '2026-04-10',
      });
      expect(legacyRes).toEqual({
        data: [b1, b2],
        latestSeq: '490',
        cacheCommitted: true,
        cacheWriteOutcome: 'committed',
      });
      expect(fgRequests).toEqual([
        '/api/v1/calendar/birthdays?from=2026-01-01&to=2026-03-02',
        '/api/v1/calendar/birthdays?from=2026-01-01&to=2026-03-02&after=empty_page_cursor',
        '/api/v1/calendar/birthdays?from=2026-03-03&to=2026-04-10',
      ]);

      // 2. Batched mode via ctx.getCapabilities(): 400-day range splits at 369-day span with limit=200
      fgRequests.length = 0;
      setCapabilities(['calendar', 'calendar_occurrence_batch']);
      setHandler((url) => {
        expect(url.searchParams.get('limit')).toBe('200');
        return jsonResponse({ items: [], next_cursor: null });
      });

      const batchedRes = await store.fetchBirthdaysRange({
        from: '2026-01-01',
        to: '2027-02-05',
      });
      expect(batchedRes.cacheCommitted).toBe(true);
      expect(fgRequests).toEqual([
        '/api/v1/calendar/birthdays?from=2026-01-01&to=2027-01-05&limit=200',
        '/api/v1/calendar/birthdays?from=2027-01-06&to=2027-02-05&limit=200',
      ]);

      // 3. Explicit capabilities override can disable batching even when ctx advertises it
      fgRequests.length = 0;
      setHandler((url) => {
        expect(url.searchParams.get('limit')).toBeNull();
        return jsonResponse({ items: [], next_cursor: null });
      });
      await store.fetchBirthdaysRange({
        from: '2026-01-01',
        to: '2026-03-10',
        capabilities: ['calendar'],
      });
      expect(fgRequests).toEqual([
        '/api/v1/calendar/birthdays?from=2026-01-01&to=2026-03-02',
        '/api/v1/calendar/birthdays?from=2026-03-03&to=2026-03-10',
      ]);
    });

    it('merges [from, to] into calendar:cached:birthdays while retaining dates outside [from, to], and respects rebuild generation and disk-full containment', async () => {
      const { env, store, setHandler } = await setup({
        capabilities: ['calendar', 'calendar_occurrence_batch'],
      });

      const janBday: BirthdayOccurrence = {
        contact_id: 'c_jan',
        summary: 'Jan Person',
        date: '2026-01-10',
      };
      const oldJunBday: BirthdayOccurrence = {
        contact_id: 'c_jun_old',
        summary: 'Old June',
        date: '2026-06-15',
      };
      const decBday: BirthdayOccurrence = {
        contact_id: 'c_dec',
        summary: 'Dec Person',
        date: '2026-12-25',
      };
      const newJunBday: BirthdayOccurrence = {
        contact_id: 'c_jun_new',
        summary: 'New June',
        date: '2026-06-20',
      };

      // Pre-seed legacy { items, cachedAt } envelope spanning Jan, Jun, Dec (plus one malformed entry)
      await env.cache.setValue(CALENDAR_CACHED_BIRTHDAYS_KEY, {
        items: [janBday, { malformed: true }, oldJunBday, decBday],
        cachedAt: '2026-01-01T00:00:00.000Z',
      });

      // Fetch only June [2026-06-01, 2026-06-30]: replaces oldJunBday with newJunBday, keeps Jan & Dec intact!
      setHandler(() => jsonResponse({ items: [newJunBday], next_cursor: null }));
      const mergeRes = await store.fetchBirthdaysRange({
        from: '2026-06-01',
        to: '2026-06-30',
      });
      expect(mergeRes.cacheCommitted).toBe(true);

      expect(await store.readBirthdaysRange({ from: '2026-01-01', to: '2026-12-31' })).toEqual([
        janBday,
        newJunBday,
        decBday,
      ]);

      // Empty server response for June clears June while preserving Jan & Dec, and supports background client + scheduled write
      setHandler(() => jsonResponse({ items: [], next_cursor: null }));
      const clearJunRes = await store.fetchBirthdaysRange({
        from: '2026-06-01',
        to: '2026-06-30',
        client: 'background',
        backgroundCacheWrite: true,
      });
      expect(clearJunRes.cacheCommitted).toBe(false);
      expect(clearJunRes.cacheWriteOutcome).toBe('scheduled');
      await env.core.queue.drain();
      expect(await store.readBirthdaysRange({ from: '2026-01-01', to: '2026-12-31' })).toEqual([
        janBday,
        decBday,
      ]);

      // Rebuild-generation safety: rebuild mid-fetch discards stale write
      const gate = createDeferred<void>();
      setHandler(async () => {
        await gate.promise;
        return jsonResponse({ items: [janBday], next_cursor: null });
      });
      const inFlight = store.fetchBirthdaysRange({ from: '2026-01-01', to: '2026-01-31' });
      await flushMicrotasks();
      await env.cache.rebuild();
      gate.resolve();

      const staleRes = await inFlight;
      expect(staleRes.cacheCommitted).toBe(false);
      expect(staleRes.cacheWriteOutcome).toBe('skipped');
      expect(await store.readBirthdaysRange({ from: '2026-01-01', to: '2026-12-31' })).toEqual([]);

      // Disk-full containment + recovery
      setHandler(() => jsonResponse({ items: [decBday], next_cursor: null }));
      env.sqlite.failNextTransaction(new Error('SQLITE_FULL: disk full'));
      const fullRes = await store.fetchBirthdaysRange({ from: '2026-12-01', to: '2026-12-31' });
      expect(fullRes.data).toEqual([decBday]);
      expect(fullRes.cacheCommitted).toBe(false);
      expect(fullRes.cacheWriteOutcome).toBe('skipped');
      expect(env.diskFullErrors).toHaveLength(1);

      const okRes = await store.fetchBirthdaysRange({ from: '2026-12-01', to: '2026-12-31' });
      expect(okRes.cacheCommitted).toBe(true);
      expect(await store.readBirthdaysRange({ from: '2026-12-01', to: '2026-12-31' })).toEqual([
        decBday,
      ]);
    });

    it('prevents out-of-order overlapping fetchBirthdaysRange responses from overwriting newer dates while still committing non-overlapping dates', async () => {
      const { env, store, setHandler } = await setup({
        capabilities: ['calendar', 'calendar_occurrence_batch'],
      });

      const oldJun5: BirthdayOccurrence = {
        contact_id: 'c_jun5',
        summary: 'June 5 (older wide fetch)',
        date: '2026-06-05',
      };
      const oldJun20: BirthdayOccurrence = {
        contact_id: 'c_jun20',
        summary: 'June 20 (STALE)',
        date: '2026-06-20',
      };
      const oldJul1: BirthdayOccurrence = {
        contact_id: 'c_jul1_deleted',
        summary: 'July 1 (DELETED in newer fetch)',
        date: '2026-07-01',
      };
      const oldJul25: BirthdayOccurrence = {
        contact_id: 'c_jul25',
        summary: 'July 25 (older wide fetch)',
        date: '2026-07-25',
      };
      const freshJun20: BirthdayOccurrence = {
        contact_id: 'c_jun20',
        summary: 'June 20 (FRESH)',
        date: '2026-06-20',
      };

      const wideGate = createDeferred<void>();
      setHandler(async (url) => {
        const from = url.searchParams.get('from');
        if (from === '2026-06-01') {
          await wideGate.promise;
          return jsonResponse({
            items: [oldJun5, oldJun20, oldJul1, oldJul25],
            next_cursor: null,
          });
        }
        // Newer narrower request [2026-06-15, 2026-07-15]: updated Jun 20 & removed Jul 1
        return jsonResponse({ items: [freshJun20], next_cursor: null });
      });

      // Start older wide request [2026-06-01, 2026-07-31] first
      const wideReq = store.fetchBirthdaysRange({ from: '2026-06-01', to: '2026-07-31' });
      await flushMicrotasks();

      // Start and finish newer overlapping request [2026-06-15, 2026-07-15] first
      const narrowRes = await store.fetchBirthdaysRange({ from: '2026-06-15', to: '2026-07-15' });
      expect(narrowRes.cacheCommitted).toBe(true);
      const afterNarrow = await env.cache.getValue<{ cachedAt?: string }>(
        CALENDAR_CACHED_BIRTHDAYS_KEY,
      );
      const narrowCachedAt = afterNarrow?.cachedAt ?? '';
      expect(narrowCachedAt).not.toBe('');

      // Now let the older wide request resolve and commit
      wideGate.resolve();
      const wideRes = await wideReq;
      expect(wideRes.cacheCommitted).toBe(true);

      // Overlap [2026-06-15, 2026-07-15] keeps freshJun20 and does NOT resurrect oldJul1,
      // while non-overlapping dates (Jun 5 and Jul 25) committed cleanly!
      expect(await store.readBirthdaysRange({ from: '2026-06-01', to: '2026-07-31' })).toEqual([
        oldJun5,
        freshJun20,
        oldJul25,
      ]);

      // Envelope cachedAt stays monotonic (>= narrowCachedAt)
      const afterWide = await env.cache.getValue<{ cachedAt?: string }>(
        CALENDAR_CACHED_BIRTHDAYS_KEY,
      );
      expect((afterWide?.cachedAt ?? '') >= narrowCachedAt).toBe(true);

      // A completely covered older request skips committing cleanly
      const fullyCoveredGate = createDeferred<void>();
      setHandler(async (url) => {
        if (url.searchParams.get('from') === '2026-08-01') {
          await fullyCoveredGate.promise;
          return jsonResponse({
            items: [{ contact_id: 'c_aug_stale', summary: 'Stale Aug', date: '2026-08-10' }],
            next_cursor: null,
          });
        }
        return jsonResponse({
          items: [{ contact_id: 'c_aug_fresh', summary: 'Fresh Aug', date: '2026-08-10' }],
          next_cursor: null,
        });
      });

      const staleAugReq = store.fetchBirthdaysRange({ from: '2026-08-01', to: '2026-08-31' });
      await flushMicrotasks();
      const freshAugRes = await store.fetchBirthdaysRange({
        from: '2026-07-20',
        to: '2026-09-10',
      });
      expect(freshAugRes.cacheCommitted).toBe(true);

      fullyCoveredGate.resolve();
      const staleAugRes = await staleAugReq;
      expect(staleAugRes.cacheCommitted).toBe(false);
      expect(staleAugRes.cacheWriteOutcome).toBe('skipped');
      expect(await store.readBirthdaysRange({ from: '2026-08-01', to: '2026-08-31' })).toEqual([
        { contact_id: 'c_aug_fresh', summary: 'Fresh Aug', date: '2026-08-10' },
      ]);
    });
  });
});
