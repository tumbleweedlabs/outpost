/** @jest-environment node */
import { isAPIError, createOutpostClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import type {
  CalendarEventDocument,
  CalendarEventResource,
  CalendarResource,
} from '../../calendar-primitives/types';
import {
  createDeferred,
  createStoreCoreTestContext,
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

describe('CalendarReadThroughStore occurrences & event detail (#1714)', () => {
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

  describe('fetchOccurrencesRange chunking, calendar_name, and etag preservation', () => {
    it('chunks at 370 days (limit=1000) when calendar_occurrence_batch is advertised vs 90 days legacy, deduplicates by (id, recurrence_id, start), returns minimum latestSeq, and populates calendar_name automatically from cached Calendars', async () => {
      const { env, store, search, fgRequests, bgRequests, setCapabilities, setHandler } =
        await setup({
          capabilities: ['calendar'],
        });

      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
        data: [
          makeCalendar({ id: 'cal_work', name: 'Work Schedule' }),
          makeCalendar({ id: 'cal_home', name: 'Family Home' }),
        ],
        cachedAt: '2026-01-01T00:00:00.000Z',
      });

      const dupOcc = makeOccurrence({
        id: 'evt_dup',
        calendar_id: 'cal_work',
        summary: 'Boundary Planning',
        start: '2026-04-01T10:00:00Z',
        end: '2026-04-01T11:00:00Z',
        etag: '"dup-1"',
      });
      const homeOcc = makeOccurrence({
        id: 'evt_home',
        calendar_id: 'cal_home',
        summary: 'School Concert',
        start: '2026-06-15T18:00:00Z',
        end: '2026-06-15T19:30:00Z',
        etag: '"home-1"',
      });

      setHandler((url) => {
        if (url.pathname !== '/api/v1/calendar/occurrences') {
          throw new Error(`Unexpected path: ${url.pathname}`);
        }
        const start = url.searchParams.get('start');
        const after = url.searchParams.get('after');
        if (start === '2026-01-01' && !after) {
          return jsonResponse(
            { items: [dupOcc], next_cursor: 'p2', incomplete: false },
            { headers: { 'X-Outpost-Latest-Seq': '400' } },
          );
        }
        if (start === '2026-01-01' && after === 'p2') {
          return jsonResponse(
            { items: [dupOcc, homeOcc], next_cursor: null, incomplete: false },
            { headers: { 'X-Outpost-Latest-Seq': '350' } },
          );
        }
        return jsonResponse(
          { items: [dupOcc], next_cursor: null, incomplete: false },
          { headers: { 'X-Outpost-Latest-Seq': '450' } },
        );
      });

      // 1. Legacy 90-day chunking across 200 days -> 3 chunks (90 + 90 + 20)
      const legacy = await store.fetchOccurrencesRange({
        start: '2026-01-01',
        end: '2026-07-20',
        timezone: 'UTC',
      });
      expect(legacy.cacheCommitted).toBe(true);
      expect(legacy.cacheWriteOutcome).toBe('committed');
      expect(legacy.latestSeq).toBe('350');
      expect(legacy.data.incomplete).toBe(false);
      expect(legacy.data.items.map((e) => e.id)).toEqual(['evt_dup', 'evt_home']);

      // Legacy chunks: Jan 1 -> Apr 1 (2 pages), Apr 1 -> Jun 30, Jun 30 -> Jul 20, no limit param
      expect(fgRequests).toEqual([
        '/api/v1/calendar/occurrences?start=2026-01-01&end=2026-04-01&timezone=UTC',
        '/api/v1/calendar/occurrences?start=2026-01-01&end=2026-04-01&timezone=UTC&after=p2',
        '/api/v1/calendar/occurrences?start=2026-04-01&end=2026-06-30&timezone=UTC',
        '/api/v1/calendar/occurrences?start=2026-06-30&end=2026-07-20&timezone=UTC',
      ]);

      // Verify automatic calendar_name resolution from cached Calendars in calendar_search_items
      const concertHits = await search.searchCalendar('Concert');
      expect(concertHits).toHaveLength(1);
      expect(concertHits[0]?.calendarName).toBe('Family Home');
      const planningHits = await search.searchCalendar('Boundary Planning');
      expect(planningHits).toHaveLength(1);
      expect(planningHits[0]?.calendarName).toBe('Work Schedule');

      // 2. Batched 370-day chunking (limit=1000) via ctx capabilities + background client
      setCapabilities(['calendar', 'calendar_occurrence_batch']);
      const batched = await store.fetchOccurrencesRange({
        start: '2026-01-01',
        end: '2027-07-01',
        timezone: 'America/Denver',
        client: 'background',
      });
      expect(batched.cacheCommitted).toBe(true);
      expect(batched.latestSeq).toBe('350');
      expect(bgRequests).toEqual([
        '/api/v1/calendar/occurrences?start=2026-01-01&end=2027-01-06&timezone=America%2FDenver&limit=1000',
        '/api/v1/calendar/occurrences?start=2026-01-01&end=2027-01-06&timezone=America%2FDenver&limit=1000&after=p2',
        '/api/v1/calendar/occurrences?start=2027-01-06&end=2027-07-01&timezone=America%2FDenver&limit=1000',
      ]);

      // 3. Explicit capabilities override works even when ctx lacks calendar_occurrence_batch
      setCapabilities(['calendar']);
      fgRequests.length = 0;
      await store.fetchOccurrencesRange({
        start: '2026-01-01',
        end: '2026-12-01',
        timezone: 'UTC',
        capabilities: ['calendar_occurrence_batch'],
      });
      expect(fgRequests).toEqual([
        '/api/v1/calendar/occurrences?start=2026-01-01&end=2026-12-01&timezone=UTC&limit=1000',
        '/api/v1/calendar/occurrences?start=2026-01-01&end=2026-12-01&timezone=UTC&limit=1000&after=p2',
      ]);
    });

    it('preserves richer cached search fields on matching (etag, calendar_id) and prunes only older stale-etag sibling rows', async () => {
      const { env, store, search, setHandler } = await setup();

      // Seed rich search rows (e.g. previously indexed from full event document)
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO calendar_search_items (
            event_id, recurrence_id, calendar_id, calendar_name, summary, location, description,
            attendees_json, attendees_text, starts_at, ends_at, wall_start, wall_end, timezone,
            all_day, recurring, recurrence_json, excluded_dates_json, etag, indexed_at
          ) VALUES
            ('evt_rich', '', 'cal_work', 'Work', 'Quarterly Review', 'Boardroom B', 'Deep strategy notes',
             '["ada@example.test"]', 'ada@example.test', '2026-12-10T15:00:00Z', '2026-12-10T16:00:00Z',
             '2026-12-10T10:00:00', '2026-12-10T11:00:00', 'America/New_York',
             0, 0, NULL, '[]', '"rich-v1"', '2026-12-01T00:00:00.000Z'),
            ('evt_edited', '2026-12-10T17:00:00Z', 'cal_work', 'Work', 'Old Title', 'Old Room', 'Old Desc',
             '[]', '', '2026-12-10T17:00:00Z', '2026-12-10T18:00:00Z',
             '2026-12-10T17:00:00', '2026-12-10T18:00:00', 'UTC',
             0, 1, NULL, '[]', '"edited-v1"', '2026-12-01T00:00:00.000Z')`,
        );
      });

      setHandler(() =>
        jsonResponse({
          items: [
            // Same etag & calendar_id, slim occurrence payload without location/description/attendees
            makeOccurrence({
              id: 'evt_rich',
              calendar_id: 'cal_work',
              summary: 'Quarterly Review',
              start: '2026-12-10T15:00:00Z',
              end: '2026-12-10T16:00:00Z',
              etag: '"rich-v1"',
            }),
            // Changed etag -> stale sibling row (old recurrence_id / old fields) must be pruned
            makeOccurrence({
              id: 'evt_edited',
              recurrence_id: '2026-12-10T19:00:00Z',
              calendar_id: 'cal_work',
              summary: 'Renamed Session',
              start: '2026-12-10T19:00:00Z',
              end: '2026-12-10T20:00:00Z',
              recurring: true,
              etag: '"edited-v2"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );

      await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'UTC',
      });

      // Rich fields preserved for same-etag evt_rich
      const richHits = await search.searchCalendar('Boardroom strategy ada');
      expect(richHits).toHaveLength(1);
      expect(richHits[0]).toMatchObject({
        eventId: 'evt_rich',
        calendarName: 'Work',
        location: 'Boardroom B',
        description: 'Deep strategy notes',
        attendees: ['ada@example.test'],
        timezone: 'America/New_York',
      });

      // Old stale-etag row for evt_edited was pruned; only v2 exists
      expect(await search.searchCalendar('Old Title')).toEqual([]);
      const editedHits = await search.searchCalendar('Renamed Session');
      expect(editedHits).toHaveLength(1);
      expect(editedHits[0]).toMatchObject({
        eventId: 'evt_edited',
        recurrenceId: '2026-12-10T19:00:00Z',
        location: '',
        description: '',
      });
    });
  });

  describe('fetchOccurrencesRange sweeps, boundaries, incomplete guard & disk-full', () => {
    it('sweeps strictly inside the timezone-safe inner intersection, protecting UTC-midnight all-day and UTC±14 zoned edge events', async () => {
      const { store, setHandler } = await setup();

      // Seed events spanning Dec 9..Dec 11 across both UTC+14 (Pacific/Kiritimati) and UTC-12 (Etc/GMT+12)
      setHandler(() =>
        jsonResponse({
          items: [
            // All-day Dec 9 (UTC 09T00:00Z..10T00:00Z)
            makeOccurrence({
              id: 'evt_allday_dec9',
              summary: 'All Day Dec 9',
              start: '2026-12-09',
              end: '2026-12-10',
            }),
            // All-day Dec 10 (UTC 10T00:00Z..11T00:00Z)
            makeOccurrence({
              id: 'evt_allday_dec10',
              summary: 'All Day Dec 10',
              start: '2026-12-10',
              end: '2026-12-11',
            }),
            // All-day Dec 11 (UTC 11T00:00Z..12T00:00Z)
            makeOccurrence({
              id: 'evt_allday_dec11',
              summary: 'All Day Dec 11',
              start: '2026-12-11',
              end: '2026-12-12',
            }),
            // Dec 10 02:00Z -> Dec 10 16:00 in UTC+14 (inside BOTH UTC Dec 10 and UTC+14 Dec 10)
            makeOccurrence({
              id: 'evt_kiritimati_inner',
              summary: 'Kiritimati Inner',
              start: '2026-12-10T02:00:00Z',
              end: '2026-12-10T03:00:00Z',
            }),
            // Dec 10 15:00Z -> Dec 11 05:00 in UTC+14 (outside UTC+14 [Dec 10, Dec 11), must NOT be swept!)
            makeOccurrence({
              id: 'evt_kiritimati_nextday_edge',
              summary: 'Kiritimati Next Day Edge',
              start: '2026-12-10T15:00:00Z',
              end: '2026-12-10T16:00:00Z',
            }),
            // Dec 10 08:00Z -> Dec 9 20:00 in UTC-12 (outside UTC-12 [Dec 10, Dec 11), must NOT be swept!)
            makeOccurrence({
              id: 'evt_utc_minus12_prevday_edge',
              summary: 'UTC-12 Prev Day Edge',
              start: '2026-12-10T08:00:00Z',
              end: '2026-12-10T09:00:00Z',
            }),
            // Dec 10 16:00Z -> Dec 10 04:00 in UTC-12 (inside BOTH UTC Dec 10 and UTC-12 Dec 10)
            makeOccurrence({
              id: 'evt_utc_minus12_inner',
              summary: 'UTC-12 Inner',
              start: '2026-12-10T16:00:00Z',
              end: '2026-12-10T17:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );

      await store.fetchOccurrencesRange({
        start: '2026-12-08',
        end: '2026-12-13',
        timezone: 'UTC',
      });

      // Sweep [2026-12-10, 2026-12-11) in Pacific/Kiritimati (UTC+14) returning empty:
      // Inner intersection = [2026-12-10T00:00:00Z, 2026-12-10T10:00:00Z)
      setHandler(() => jsonResponse({ items: [], next_cursor: null, incomplete: false }));
      await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'Pacific/Kiritimati',
      });

      const afterKiritimati = await store.readOccurrencesRange({
        start: '2026-12-08',
        end: '2026-12-13',
        timezone: 'UTC',
      });
      const idsAfterKiritimati = afterKiritimati.items.map((e) => e.id).sort();
      // Swept: evt_allday_dec10, evt_kiritimati_inner, evt_utc_minus12_prevday_edge (08:00Z is in [00:00Z, 10:00Z))
      // Protected: evt_allday_dec9, evt_allday_dec11, evt_kiritimati_nextday_edge (15:00Z), evt_utc_minus12_inner (16:00Z)
      expect(idsAfterKiritimati).toEqual([
        'evt_allday_dec11',
        'evt_allday_dec9',
        'evt_kiritimati_nextday_edge',
        'evt_utc_minus12_inner',
      ]);

      // Re-seed prev-day edge and Dec 10 all-day, then sweep [2026-12-10, 2026-12-11) in Etc/GMT+12 (UTC-12):
      // Inner intersection = [2026-12-10T12:00:00Z, 2026-12-11T00:00:00Z)
      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_allday_dec10',
              summary: 'All Day Dec 10',
              start: '2026-12-10',
              end: '2026-12-11',
            }),
            makeOccurrence({
              id: 'evt_utc_minus12_prevday_edge',
              summary: 'UTC-12 Prev Day Edge',
              start: '2026-12-10T08:00:00Z',
              end: '2026-12-10T09:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'UTC',
        replaceWindow: false,
      });

      setHandler(() => jsonResponse({ items: [], next_cursor: null, incomplete: false }));
      await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'Etc/GMT+12',
      });

      const afterMinus12 = await store.readOccurrencesRange({
        start: '2026-12-08',
        end: '2026-12-13',
        timezone: 'UTC',
      });
      // Protected: evt_allday_dec9, evt_allday_dec11, evt_utc_minus12_prevday_edge (08:00Z < 12:00Z!)
      // Swept: evt_allday_dec10, evt_kiritimati_nextday_edge (15:00Z), evt_utc_minus12_inner (16:00Z)
      expect(afterMinus12.items.map((e) => e.id).sort()).toEqual([
        'evt_allday_dec11',
        'evt_allday_dec9',
        'evt_utc_minus12_prevday_edge',
      ]);
    });

    it('never evicts past or future cached events outside the replaced window', async () => {
      const { store, search, setHandler } = await setup();

      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_past_2025',
              summary: 'Past Kickoff 2025',
              start: '2025-02-15T10:00:00Z',
              end: '2025-02-15T11:00:00Z',
            }),
            makeOccurrence({
              id: 'evt_dec_stale',
              summary: 'Stale December Sync',
              start: '2026-12-12T10:00:00Z',
              end: '2026-12-12T11:00:00Z',
            }),
            makeOccurrence({
              id: 'evt_future_2027',
              summary: 'Future Summit 2027',
              start: '2027-03-10T10:00:00Z',
              end: '2027-03-10T11:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await store.fetchOccurrencesRange({
        start: '2025-01-01',
        end: '2027-06-01',
        timezone: 'UTC',
        capabilities: ['calendar_occurrence_batch'],
      });

      // Refresh ONLY December 2026 with a single fresh event
      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_dec_fresh',
              summary: 'Fresh December Review',
              start: '2026-12-20T14:00:00Z',
              end: '2026-12-20T15:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await store.fetchOccurrencesRange({
        start: '2026-12-01',
        end: '2027-01-01',
        timezone: 'UTC',
      });

      const allCached = await store.readOccurrencesRange({
        start: '2025-01-01',
        end: '2027-06-01',
        timezone: 'UTC',
      });
      expect(allCached.items.map((e) => e.id).sort()).toEqual([
        'evt_dec_fresh',
        'evt_future_2027',
        'evt_past_2025',
      ]);
      expect(await search.searchCalendar('Past Kickoff 2025')).toHaveLength(1);
      expect(await search.searchCalendar('Future Summit 2027')).toHaveLength(1);
      expect(await search.searchCalendar('Stale December Sync')).toEqual([]);
    });

    it('skips sweeping when the server responds with incomplete: true', async () => {
      const { store, setHandler } = await setup();

      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_keep_1',
              summary: 'Keep 1',
              start: '2026-12-10T10:00:00Z',
              end: '2026-12-10T11:00:00Z',
            }),
            makeOccurrence({
              id: 'evt_keep_2',
              summary: 'Keep 2',
              start: '2026-12-15T10:00:00Z',
              end: '2026-12-15T11:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await store.fetchOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });

      // Server returns partial result with incomplete: true (missing evt_keep_2)
      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_keep_1',
              summary: 'Keep 1 Updated',
              start: '2026-12-10T10:00:00Z',
              end: '2026-12-10T11:00:00Z',
              etag: '"k1-v2"',
            }),
          ],
          next_cursor: null,
          incomplete: true,
        }),
      );

      const res = await store.fetchOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });
      expect(res.data.incomplete).toBe(true);
      expect(res.cacheCommitted).toBe(true);

      const cached = await store.readOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });
      expect(cached.items.map((e) => ({ id: e.id, summary: e.summary }))).toEqual([
        { id: 'evt_keep_1', summary: 'Keep 1 Updated' },
        { id: 'evt_keep_2', summary: 'Keep 2' },
      ]);
    });

    it('preserves prior cached occurrences when SQLITE_FULL strikes mid-refresh and resumes caching once space returns', async () => {
      const { env, store, setHandler } = await setup();

      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_prior_1',
              summary: 'Prior Event 1',
              start: '2026-12-10T09:00:00Z',
              end: '2026-12-10T10:00:00Z',
            }),
            makeOccurrence({
              id: 'evt_prior_2',
              summary: 'Prior Event 2',
              start: '2026-12-12T09:00:00Z',
              end: '2026-12-12T10:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await store.fetchOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });

      // Next refresh returns 2 replacement events written with chunkSize=1:
      // chunk 1 succeeds, chunk 2 hits SQLITE_FULL -> sweep MUST NOT run!
      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_new_1',
              summary: 'New Event 1',
              start: '2026-12-14T09:00:00Z',
              end: '2026-12-14T10:00:00Z',
            }),
            makeOccurrence({
              id: 'evt_new_2',
              summary: 'New Event 2',
              start: '2026-12-16T09:00:00Z',
              end: '2026-12-16T10:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );

      const diskFullErr = Object.assign(new Error('database or disk is full (SQLITE_FULL)'), {
        code: 'SQLITE_FULL',
      });
      const currentTxCount = env.sqlite.getTransactionCount();
      // Fail on the 2nd chunk transaction
      env.sqlite.failOnTransactionNumber(currentTxCount + 2, diskFullErr);

      const failedRes = await store.fetchOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
        chunkSize: 1,
      });
      expect(failedRes.cacheCommitted).toBe(false);
      expect(failedRes.cacheWriteOutcome).toBe('skipped');
      expect(failedRes.data.items.map((e) => e.id)).toEqual(['evt_new_1', 'evt_new_2']);
      expect(env.diskFullErrors).toContain(diskFullErr);

      // Both prior events MUST still exist (not wiped by sweep!) alongside chunk 1's evt_new_1
      const afterDiskFull = await store.readOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });
      expect(afterDiskFull.items.map((e) => e.id).sort()).toEqual([
        'evt_new_1',
        'evt_prior_1',
        'evt_prior_2',
      ]);

      // Once disk space returns, a later fetch commits and sweeps cleanly (stateless recovery)
      const recoveredRes = await store.fetchOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });
      expect(recoveredRes.cacheCommitted).toBe(true);
      const afterRecovery = await store.readOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });
      expect(afterRecovery.items.map((e) => e.id).sort()).toEqual(['evt_new_1', 'evt_new_2']);
    });
  });

  describe('fetchOccurrencesRange concurrency, freshness, ghost search cleanup & fences', () => {
    it('protects a foreground range fetch interleaved mid-prefetch from being deleted by the prefetch sweep', async () => {
      const { store, search, setHandler } = await setup({
        capabilities: ['calendar', 'calendar_occurrence_batch'],
      });

      // T0: seed an old stale event that should be swept by prefetch
      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_old_stale',
              summary: 'Cancelled Stale Meeting',
              start: '2026-12-11T10:00:00Z',
              end: '2026-12-11T11:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await store.fetchOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });

      const prefetchDeferred = createDeferred<Response>();

      setHandler((_url, _init, client) => {
        if (client === 'bg') {
          return prefetchDeferred.promise;
        }
        // Foreground fetch returns a brand-new event created after prefetch began + an updated event
        return jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_fg_fresh',
              summary: 'Foreground Created Event',
              start: '2026-12-12T14:00:00Z',
              end: '2026-12-12T15:00:00Z',
              etag: '"fg-1"',
            }),
            makeOccurrence({
              id: 'evt_shared_race',
              summary: 'Updated Title From Foreground',
              start: '2026-12-13T14:00:00Z',
              end: '2026-12-13T15:00:00Z',
              etag: '"shared-v2"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        });
      });

      // T1: Start ±1y background prefetch (paused in flight)
      const prefetchPromise = store.fetchOccurrencesRange({
        start: '2026-01-01',
        end: '2027-01-01',
        timezone: 'UTC',
        client: 'background',
      });

      // T2 > T1: Foreground range fetch completes while prefetch is still in flight
      const fgRes = await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-17',
        timezone: 'UTC',
        client: 'foreground',
      });
      expect(fgRes.cacheCommitted).toBe(true);

      // Now prefetch resolves with stale pre-edit snapshot (missing evt_fg_fresh & evt_old_stale, older evt_shared_race)
      prefetchDeferred.resolve(
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_shared_race',
              summary: 'Stale Title From Prefetch',
              start: '2026-12-13T14:00:00Z',
              end: '2026-12-13T15:00:00Z',
              etag: '"shared-v1"',
            }),
            makeOccurrence({
              id: 'evt_other_month',
              summary: 'Other Month From Prefetch',
              start: '2026-05-01T10:00:00Z',
              end: '2026-05-01T11:00:00Z',
              etag: '"may-1"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );

      const bgRes = await prefetchPromise;
      expect(bgRes.cacheCommitted).toBe(true);

      // Verify: evt_old_stale was swept, evt_fg_fresh survived, evt_shared_race kept foreground v2, evt_other_month was cached!
      const decRead = await store.readOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });
      expect(decRead.items.map((e) => ({ id: e.id, summary: e.summary, etag: e.etag }))).toEqual([
        { id: 'evt_fg_fresh', summary: 'Foreground Created Event', etag: '"fg-1"' },
        { id: 'evt_shared_race', summary: 'Updated Title From Foreground', etag: '"shared-v2"' },
      ]);
      expect(await search.searchCalendar('Foreground Created Event')).toHaveLength(1);
      expect(await search.searchCalendar('Updated Title From Foreground')).toHaveLength(1);
      expect(await search.searchCalendar('Cancelled Stale Meeting')).toEqual([]);
      expect(await search.searchCalendar('Other Month From Prefetch')).toHaveLength(1);
    });

    it('prevents out-of-order response completion from overwriting or pruning newer rows (both same-key updates and rescheduled time moves)', async () => {
      const { store, search, setHandler } = await setup();

      const olderDeferred = createDeferred<Response>();
      let callCount = 0;

      setHandler(() => {
        callCount += 1;
        if (callCount === 1) {
          return olderDeferred.promise;
        }
        return jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_same_key',
              summary: 'Newer Summary',
              start: '2026-12-10T10:00:00Z',
              end: '2026-12-10T11:00:00Z',
              etag: '"same-v2"',
            }),
            makeOccurrence({
              id: 'evt_moved_time',
              summary: 'Moved Standup',
              start: '2026-12-10T16:00:00Z',
              end: '2026-12-10T17:00:00Z',
              etag: '"move-v2"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        });
      });

      // Request 1 starts first (T1) and stalls
      const olderPromise = store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'UTC',
      });

      // Request 2 starts second (T2 > T1) and finishes first
      await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'UTC',
      });

      // Request 1 finishes later with older v1 data (including old 09:00 time for evt_moved_time)
      olderDeferred.resolve(
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_same_key',
              summary: 'Older Summary',
              start: '2026-12-10T10:00:00Z',
              end: '2026-12-10T11:00:00Z',
              etag: '"same-v1"',
            }),
            makeOccurrence({
              id: 'evt_moved_time',
              summary: 'Moved Standup (Old Time)',
              start: '2026-12-10T09:00:00Z',
              end: '2026-12-10T10:00:00Z',
              etag: '"move-v1"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await olderPromise;

      const cached = await store.readOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'UTC',
      });
      expect(
        cached.items.map((e) => ({ id: e.id, summary: e.summary, start: e.start, etag: e.etag })),
      ).toEqual([
        {
          id: 'evt_same_key',
          summary: 'Newer Summary',
          start: '2026-12-10T10:00:00Z',
          etag: '"same-v2"',
        },
        {
          id: 'evt_moved_time',
          summary: 'Moved Standup',
          start: '2026-12-10T16:00:00Z',
          etag: '"move-v2"',
        },
      ]);

      expect(await search.searchCalendar('Older Summary')).toEqual([]);
      expect(await search.searchCalendar('Old Time')).toEqual([]);
      expect(await search.searchCalendar('Newer Summary')).toHaveLength(1);
      expect(await search.searchCalendar('Moved Standup')).toHaveLength(1);
    });

    it('prevents a slow older fetch from resurrecting an event swept by a newer fetch (OccurrenceSweepWatermarkTracker)', async () => {
      const { env, store, search, setHandler } = await setup();

      // Seed evt_deleted_mid_flight at T0
      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_deleted_mid_flight',
              summary: 'Soon Swept Event',
              start: '2026-12-12T10:00:00Z',
              end: '2026-12-12T11:00:00Z',
              etag: '"del-1"',
            }),
            makeOccurrence({
              id: 'evt_stays',
              summary: 'Still Alive Event',
              start: '2026-12-13T10:00:00Z',
              end: '2026-12-13T11:00:00Z',
              etag: '"stay-1"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-17',
        timezone: 'UTC',
      });

      const slowFetchADeferred = createDeferred<Response>();
      let calls = 0;
      setHandler(() => {
        calls += 1;
        if (calls === 1) {
          // Fetch A (started at T1) stalls with stale snapshot still containing evt_deleted_mid_flight
          return slowFetchADeferred.promise;
        }
        // Fetch B (started at T2 > T1) returns only evt_stays -> sweeps evt_deleted_mid_flight
        return jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_stays',
              summary: 'Still Alive Event',
              start: '2026-12-13T10:00:00Z',
              end: '2026-12-13T11:00:00Z',
              etag: '"stay-1"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        });
      });

      // Fetch A starts first (T1) across a wider range (Dec 1..Dec 31)
      const fetchAPromise = store.fetchOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });

      // Fetch B starts second (T2 > T1), finishes first, and sweeps [Dec 10, Dec 17)
      await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-17',
        timezone: 'UTC',
      });

      expect(await search.searchCalendar('Soon Swept Event')).toEqual([]);

      // Now slow Fetch A finishes with evt_deleted_mid_flight (inside B's swept window)
      // AND evt_outside_b (Dec 2, outside B's swept window)
      slowFetchADeferred.resolve(
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_deleted_mid_flight',
              summary: 'Soon Swept Event',
              start: '2026-12-12T10:00:00Z',
              end: '2026-12-12T11:00:00Z',
              etag: '"del-1"',
            }),
            makeOccurrence({
              id: 'evt_outside_b',
              summary: 'Early Dec Event Outside B',
              start: '2026-12-02T10:00:00Z',
              end: '2026-12-02T11:00:00Z',
              etag: '"early-1"',
            }),
            makeOccurrence({
              id: 'evt_stays',
              summary: 'Still Alive Event',
              start: '2026-12-13T10:00:00Z',
              end: '2026-12-13T11:00:00Z',
              etag: '"stay-1"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await fetchAPromise;

      // evt_deleted_mid_flight MUST NOT be resurrected in either table; evt_outside_b IS written!
      const readAfter = await store.readOccurrencesRange({
        start: '2026-12-01',
        end: '2026-12-31',
        timezone: 'UTC',
      });
      expect(readAfter.items.map((e) => e.id).sort()).toEqual(['evt_outside_b', 'evt_stays']);
      expect(await search.searchCalendar('Soon Swept Event')).toEqual([]);
      expect(await search.searchCalendar('Early Dec Event Outside B')).toHaveLength(1);

      const bulkDeletedRows = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly event_id: string }>(
          `SELECT event_id FROM calendar_cached_occurrences WHERE event_id = 'evt_deleted_mid_flight'`,
        ),
      );
      expect(bulkDeletedRows).toEqual([]);
    });

    it('preserves rows written by an earlier chunk of the same multi-chunk fetch when a mid-fetch edit bumps an event etag', async () => {
      const { env, store, setHandler } = await setup({ capabilities: ['calendar'] });

      setHandler((url) => {
        const start = url.searchParams.get('start');
        if (start === '2026-01-01') {
          return jsonResponse({
            items: [
              makeOccurrence({
                id: 'evt_mid_bump',
                recurrence_id: '2026-02-10T14:00:00Z',
                summary: 'Monthly Sync',
                start: '2026-02-10T14:00:00Z',
                end: '2026-02-10T15:00:00Z',
                recurring: true,
                etag: '"bump-v1"',
              }),
            ],
            next_cursor: null,
            incomplete: false,
          });
        }
        // Second 90-day chunk observes a newer etag ("bump-v2") for the same recurring series
        return jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_mid_bump',
              recurrence_id: '2026-05-10T14:00:00Z',
              summary: 'Monthly Sync',
              start: '2026-05-10T14:00:00Z',
              end: '2026-05-10T15:00:00Z',
              recurring: true,
              etag: '"bump-v2"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        });
      });

      await store.fetchOccurrencesRange({
        start: '2026-01-01',
        end: '2026-06-01',
        timezone: 'UTC',
        chunkSize: 1,
      });

      // Both Feb 10 (chunk 1) and May 10 (chunk 2) survive in both tables!
      const readAll = await store.readOccurrencesRange({
        start: '2026-01-01',
        end: '2026-06-01',
        timezone: 'UTC',
      });
      expect(readAll.items.map((e) => e.recurrence_id)).toEqual([
        '2026-02-10T14:00:00Z',
        '2026-05-10T14:00:00Z',
      ]);

      const searchRows = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly recurrence_id: string }>(
          `SELECT recurrence_id FROM calendar_search_items WHERE event_id = 'evt_mid_bump' ORDER BY recurrence_id ASC`,
        ),
      );
      expect(searchRows.map((r) => r.recurrence_id)).toEqual([
        '2026-02-10T14:00:00Z',
        '2026-05-10T14:00:00Z',
      ]);
    });

    it('removes cancelled occurrences from calendar_search_items during sweep so they never reappear on merged range reads', async () => {
      const { env, store, search, setHandler } = await setup();

      // Seed recurring series occurrences (Dec 7, Dec 14, Dec 21) + a standalone single event (Dec 15)
      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_weekly',
              recurrence_id: '2026-12-07T14:00:00Z',
              summary: 'Weekly Design Crit',
              start: '2026-12-07T14:00:00Z',
              end: '2026-12-07T15:00:00Z',
              recurring: true,
              etag: '"weekly-same"',
            }),
            makeOccurrence({
              id: 'evt_weekly',
              recurrence_id: '2026-12-14T14:00:00Z',
              summary: 'Weekly Design Crit',
              start: '2026-12-14T14:00:00Z',
              end: '2026-12-14T15:00:00Z',
              recurring: true,
              etag: '"weekly-same"',
            }),
            makeOccurrence({
              id: 'evt_weekly',
              recurrence_id: '2026-12-21T14:00:00Z',
              summary: 'Weekly Design Crit',
              start: '2026-12-21T14:00:00Z',
              end: '2026-12-21T15:00:00Z',
              recurring: true,
              etag: '"weekly-same"',
            }),
            makeOccurrence({
              id: 'evt_single_cancel',
              summary: 'Cancelled Dentist Appt',
              start: '2026-12-15T10:00:00Z',
              end: '2026-12-15T11:00:00Z',
              recurring: false,
              etag: '"dentist-1"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await store.fetchOccurrencesRange({
        start: '2026-12-07',
        end: '2026-12-28',
        timezone: 'UTC',
      });

      // Also seed the recurring master row in calendar_search_items with an older timestamp
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO calendar_search_items (
            event_id, recurrence_id, calendar_id, calendar_name, summary,
            starts_at, ends_at, wall_start, wall_end, timezone,
            all_day, recurring, etag, indexed_at
          ) VALUES (
            'evt_weekly', '', 'cal_work', 'Work', 'Weekly Design Crit',
            '2026-12-07T14:00:00Z', '2026-12-07T15:00:00Z',
            '2026-12-07T14:00:00', '2026-12-07T15:00:00', 'UTC',
            0, 1, '"weekly-same"', '2026-12-01T00:00:00.000Z'
          )`,
        );
      });

      // Server now omits Dec 14 occurrence (even with unchanged etag!) AND omits evt_single_cancel
      setHandler(() =>
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_weekly',
              recurrence_id: '2026-12-07T14:00:00Z',
              summary: 'Weekly Design Crit',
              start: '2026-12-07T14:00:00Z',
              end: '2026-12-07T15:00:00Z',
              recurring: true,
              etag: '"weekly-same"',
            }),
            makeOccurrence({
              id: 'evt_weekly',
              recurrence_id: '2026-12-21T14:00:00Z',
              summary: 'Weekly Design Crit',
              start: '2026-12-21T14:00:00Z',
              end: '2026-12-21T15:00:00Z',
              recurring: true,
              etag: '"weekly-same"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      await store.fetchOccurrencesRange({
        start: '2026-12-07',
        end: '2026-12-28',
        timezone: 'UTC',
      });

      // Merged range read MUST NOT resurface Dec 14 or Cancelled Dentist Appt from calendar_search_items
      const merged = await store.readOccurrencesRange({
        start: '2026-12-07',
        end: '2026-12-28',
        timezone: 'UTC',
      });
      expect(merged.items.map((e) => `${e.id}:${e.recurrence_id ?? ''}`)).toEqual([
        'evt_weekly:2026-12-07T14:00:00Z',
        'evt_weekly:2026-12-21T14:00:00Z',
      ]);

      // Dec 14 occurrence row and single event row are gone from calendar_search_items,
      // while the recurring master row survives because Dec 7 & Dec 21 survive.
      expect(await search.searchCalendar('Dentist')).toEqual([]);
      const remainingSearchRows = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly event_id: string; readonly recurrence_id: string }>(
          `SELECT event_id, recurrence_id FROM calendar_search_items ORDER BY event_id ASC, recurrence_id ASC`,
        ),
      );
      expect(remainingSearchRows).toEqual([
        { event_id: 'evt_weekly', recurrence_id: '' },
        { event_id: 'evt_weekly', recurrence_id: '2026-12-07T14:00:00Z' },
        { event_id: 'evt_weekly', recurrence_id: '2026-12-21T14:00:00Z' },
      ]);
    });

    it('drops rows fenced by eventId or calendarId from both SQLite and returned data, and skips writes across cache rebuild generations', async () => {
      const { env, store, setHandler } = await setup();

      const deferred = createDeferred<Response>();
      setHandler(() => deferred.promise);

      const fetchPromise = store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-12',
        timezone: 'UTC',
      });

      // Fence one event by eventId and another by its calendarId while fetch is in flight
      env.core.fences.fenceId('calendar', 'evt_fenced');
      env.core.fences.fenceId('calendar', 'cal_deleted');

      deferred.resolve(
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_fenced',
              calendar_id: 'cal_work',
              summary: 'Deleted Event',
              start: '2026-12-10T10:00:00Z',
              end: '2026-12-10T11:00:00Z',
            }),
            makeOccurrence({
              id: 'evt_in_deleted_cal',
              calendar_id: 'cal_deleted',
              summary: 'In Deleted Cal',
              start: '2026-12-10T12:00:00Z',
              end: '2026-12-10T13:00:00Z',
            }),
            makeOccurrence({
              id: 'evt_alive',
              calendar_id: 'cal_work',
              summary: 'Alive Event',
              start: '2026-12-10T14:00:00Z',
              end: '2026-12-10T15:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );

      const res = await fetchPromise;
      expect(res.cacheCommitted).toBe(true);
      expect(res.data.items.map((e) => e.id)).toEqual(['evt_alive']);

      const cached = await store.readOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-12',
        timezone: 'UTC',
      });
      expect(cached.items.map((e) => e.id)).toEqual(['evt_alive']);

      // Rebuild overtake: fetch captured before rebuild MUST NOT commit into rebuilt cache
      const rebuildDeferred = createDeferred<Response>();
      setHandler(() => rebuildDeferred.promise);
      const staleGenPromise = store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-12',
        timezone: 'UTC',
      });

      await env.cache.rebuild();
      rebuildDeferred.resolve(
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_pre_rebuild',
              summary: 'Pre Rebuild',
              start: '2026-12-10T16:00:00Z',
              end: '2026-12-10T17:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );

      const staleRes = await staleGenPromise;
      expect(staleRes.cacheCommitted).toBe(false);
      expect(staleRes.cacheWriteOutcome).toBe('skipped');
      expect(
        await store.readOccurrencesRange({
          start: '2026-12-10',
          end: '2026-12-12',
          timezone: 'UTC',
        }),
      ).toEqual({ items: [], incomplete: false });
    });
  });

  describe('fetchEventDetail, iCalendar recurrence indexing, and HTTP 404 atomic eviction', () => {
    it('keys calendar_cached_events by requested recurrenceId, indexes master + non-cancelled RECURRENCE-ID overrides (including DURATION-only empty end) into calendar_search_items with auto calendar_name, and prevents phantom EXDATE-excluded series-start events', async () => {
      const { env, store, search, fgRequests, setHandler } = await setup();

      await env.cache.setValue(CALENDAR_CACHED_CALENDARS_KEY, {
        data: [makeCalendar({ id: 'cal_work', name: 'Engineering Calendar' })],
        cachedAt: '2026-01-01T00:00:00.000Z',
      });

      const seriesIcal = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        'UID:arch-sync@example.test',
        'DTSTART:20261207T140000Z',
        'DTEND:20261207T150000Z',
        'RRULE:FREQ=WEEKLY;BYDAY=MO',
        // First occurrence (Dec 7) is excluded via EXDATE!
        'EXDATE:20261207T140000Z',
        'SUMMARY:Architecture Sync',
        'LOCATION:Room Alpha',
        'DESCRIPTION:Weekly architecture review',
        'END:VEVENT',
        // Moved override using DURATION (so parsed override has end: '')
        'BEGIN:VEVENT',
        'UID:arch-sync@example.test',
        'RECURRENCE-ID:20261214T140000Z',
        'DTSTART:20261216T160000Z',
        'DURATION:PT1H',
        'SUMMARY:Architecture Sync (Moved Wednesday)',
        'LOCATION:Room Beta',
        'END:VEVENT',
        // Cancelled override on Dec 21 -> MUST NOT be indexed as a search override
        'BEGIN:VEVENT',
        'UID:arch-sync@example.test',
        'RECURRENCE-ID:20261221T140000Z',
        'DTSTART:20261221T140000Z',
        'DTEND:20261221T150000Z',
        'STATUS:CANCELLED',
        'SUMMARY:Architecture Sync (Cancelled)',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n');

      // Server returns master row with per-occurrence participation for Dec 28,
      // omitting doc.recurrence_id (matching real Go GetEvent behavior).
      const dec28Doc = makeEventDoc({
        id: 'evt_arch',
        calendar_id: 'cal_work',
        summary: 'Architecture Sync',
        location: 'Room Alpha',
        description: 'Weekly architecture review',
        attendees: ['ada@example.test'],
        organizer: 'grace@example.test',
        start: '2026-12-07T14:00:00Z',
        end: '2026-12-07T15:00:00Z',
        wall_start: '2026-12-07T14:00:00',
        wall_end: '2026-12-07T15:00:00',
        timezone: 'UTC',
        recurring: true,
        recurrence: { frequency: 'weekly', weekdays: ['MO'] },
        participation: 'accepted',
        can_counter: true,
        icalendar: seriesIcal,
        etag: '"arch-v1"',
      });

      setHandler((url) => {
        if (url.pathname !== '/api/v1/calendar/events/evt_arch') {
          throw new Error(`Unexpected path: ${url.pathname}`);
        }
        return jsonResponse(dec28Doc, {
          headers: { 'X-Outpost-Latest-Seq': '512' },
        });
      });

      const fetched = await store.fetchEventDetail('evt_arch', {
        recurrenceId: '2026-12-28T14:00:00Z',
      });
      expect(fetched.cacheCommitted).toBe(true);
      expect(fetched.cacheWriteOutcome).toBe('committed');
      expect(fetched.latestSeq).toBe('512');
      expect(fetched.data).toEqual(dec28Doc);
      expect(fgRequests).toEqual([
        '/api/v1/calendar/events/evt_arch?recurrence_id=2026-12-28T14%3A00%3A00Z',
      ]);

      // 1. calendar_cached_events is keyed by REQUESTED recurrenceId ('2026-12-28T14:00:00Z'), NOT ''
      expect(
        await store.readEventDetail('evt_arch', { recurrenceId: '2026-12-28T14:00:00Z' }),
      ).toEqual(dec28Doc);
      expect(await store.readEventDetail('evt_arch')).toBeNull();

      // 2. calendar_search_items has master ('') + moved DURATION override ('2026-12-14T14:00:00Z'),
      //    NEVER the cancelled override ('2026-12-21T14:00:00Z'), with auto calendar_name populated
      const searchRows = await env.cache.withDatabase((db) =>
        db.getAll<{
          readonly recurrence_id: string;
          readonly calendar_name: string;
          readonly starts_at: string;
          readonly ends_at: string;
        }>(
          `SELECT recurrence_id, calendar_name, starts_at, ends_at
           FROM calendar_search_items
           WHERE event_id = 'evt_arch'
           ORDER BY recurrence_id ASC`,
        ),
      );
      expect(searchRows).toEqual([
        {
          recurrence_id: '',
          calendar_name: 'Engineering Calendar',
          starts_at: '2026-12-07T14:00:00Z',
          ends_at: '2026-12-07T15:00:00Z',
        },
        {
          recurrence_id: '2026-12-14T14:00:00Z',
          calendar_name: 'Engineering Calendar',
          starts_at: '2026-12-16T16:00:00Z',
          ends_at: '',
        },
      ]);

      // 3. EXDATE-excluded first occurrence (Dec 7) produces NO phantom series-start event on readOccurrencesRange
      const dec7Range = await store.readOccurrencesRange({
        start: '2026-12-07',
        end: '2026-12-08',
        timezone: 'UTC',
      });
      expect(dec7Range.items).toEqual([]);

      // 4. Moved DURATION-only override renders cleanly on Dec 16 (empty end handled safely!)
      const dec16Range = await store.readOccurrencesRange({
        start: '2026-12-16',
        end: '2026-12-17',
        timezone: 'UTC',
      });
      expect(dec16Range.items).toHaveLength(1);
      expect(dec16Range.items[0]).toMatchObject({
        id: 'evt_arch',
        recurrence_id: '2026-12-14T14:00:00Z',
        summary: 'Architecture Sync (Moved Wednesday)',
        start: '2026-12-16T16:00:00Z',
        end: '2026-12-16T16:00:00Z',
      });

      // 5. Offline search via stores.search.searchCalendar skips Dec 7 (EXDATE) & Dec 21 (cancelled),
      //    finds moved Dec 16 override, and expands Dec 28!
      expect(
        await search.searchCalendar('Architecture', {
          start: '2026-12-07',
          end: '2026-12-08',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      expect(
        await search.searchCalendar('Architecture', {
          start: '2026-12-21',
          end: '2026-12-22',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      const movedHit = await search.searchCalendar('Architecture', {
        start: '2026-12-16',
        end: '2026-12-17',
        timezone: 'UTC',
      });
      expect(movedHit).toHaveLength(1);
      expect(movedHit[0]).toMatchObject({
        eventId: 'evt_arch',
        recurrenceId: '2026-12-14T14:00:00Z',
        calendarName: 'Engineering Calendar',
        summary: 'Architecture Sync (Moved Wednesday)',
        location: 'Room Beta',
      });
      const dec28Hit = await search.searchCalendar('Architecture', {
        start: '2026-12-28',
        end: '2026-12-29',
        timezone: 'UTC',
      });
      expect(dec28Hit).toHaveLength(1);
      expect(dec28Hit[0]).toMatchObject({
        eventId: 'evt_arch',
        recurrenceId: '2026-12-28T14:00:00Z',
        start: '2026-12-28T14:00:00Z',
      });
    });

    it('supports relocated offline Calendar recurrence expansion via stores.search.searchCalendar over data written through stores.calendar', async () => {
      const { store, search, setHandler } = await setup();

      const docs: readonly CalendarEventDocument[] = [
        makeEventDoc({
          id: 'evt_weekly_standup',
          calendar_id: 'cal_work',
          summary: 'Engineering Standup',
          start: '2026-01-05T14:00:00Z', // Mon 09:00 America/New_York (EST)
          end: '2026-01-05T14:30:00Z',
          wall_start: '2026-01-05T09:00:00',
          wall_end: '2026-01-05T09:30:00',
          timezone: 'America/New_York',
          recurring: true,
          recurrence: { frequency: 'weekly', interval: 2, weekdays: ['MO', 'WE'] },
          etag: '"standup-1"',
        }),
        makeEventDoc({
          id: 'evt_monthly_31',
          calendar_id: 'cal_work',
          summary: 'Month-End Close',
          start: '2026-01-31',
          end: '2026-02-01',
          wall_start: '2026-01-31',
          wall_end: '2026-02-01',
          timezone: '',
          recurring: true,
          recurrence: { frequency: 'monthly', monthly_by: 'date' },
          etag: '"m31-1"',
        }),
        makeEventDoc({
          id: 'evt_monthly_weekday',
          calendar_id: 'cal_work',
          summary: 'Board Governance',
          start: '2026-01-13T15:00:00Z', // 2nd Tuesday of Jan 2026
          end: '2026-01-13T16:00:00Z',
          wall_start: '2026-01-13T15:00:00',
          wall_end: '2026-01-13T16:00:00',
          timezone: 'UTC',
          recurring: true,
          recurrence: { frequency: 'monthly', monthly_by: 'weekday' },
          etag: '"mwd-1"',
        }),
        makeEventDoc({
          id: 'evt_count_limited',
          calendar_id: 'cal_work',
          summary: 'Onboarding Sprint',
          start: '2026-03-01',
          end: '2026-03-02',
          wall_start: '2026-03-01',
          wall_end: '2026-03-02',
          timezone: '',
          recurring: true,
          recurrence: { frequency: 'daily', count: 3 },
          etag: '"cnt-1"',
        }),
        makeEventDoc({
          id: 'evt_until_limited',
          calendar_id: 'cal_personal',
          summary: 'Guitar Lesson',
          start: '2026-04-02',
          end: '2026-04-03',
          wall_start: '2026-04-02',
          wall_end: '2026-04-03',
          timezone: '',
          recurring: true,
          recurrence: { frequency: 'weekly', until: '2026-04-16' },
          etag: '"until-1"',
        }),
        makeEventDoc({
          id: 'evt_yearly_ical',
          calendar_id: 'cal_personal',
          summary: 'Founding Anniversary',
          start: '2024-02-29',
          end: '2024-03-01',
          wall_start: '2024-02-29',
          wall_end: '2024-03-01',
          timezone: '',
          recurring: true,
          icalendar:
            'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nRRULE:FREQ=YEARLY\r\nEND:VEVENT\r\nEND:VCALENDAR',
          etag: '"yearly-1"',
        }),
        makeEventDoc({
          id: 'evt_last_friday',
          calendar_id: 'cal_work',
          summary: 'Last Friday Demo',
          start: '2026-01-30',
          end: '2026-01-31',
          wall_start: '2026-01-30',
          wall_end: '2026-01-31',
          timezone: '',
          recurring: true,
          icalendar:
            'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nRRULE:FREQ=MONTHLY;BYDAY=-1FR\r\nEND:VEVENT\r\nEND:VCALENDAR',
          etag: '"lastfri-1"',
        }),
        makeEventDoc({
          id: 'evt_exdate_override',
          calendar_id: 'cal_work',
          summary: 'Weekly Operations Sync',
          start: '2026-12-07T14:00:00Z',
          end: '2026-12-07T15:00:00Z',
          wall_start: '2026-12-07T14:00:00',
          wall_end: '2026-12-07T15:00:00',
          timezone: 'UTC',
          recurring: true,
          recurrence: { frequency: 'weekly', weekdays: ['MO'] },
          icalendar: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:ops-sync@example.test',
            'DTSTART:20261207T140000Z',
            'DTEND:20261207T150000Z',
            'RRULE:FREQ=WEEKLY;BYDAY=MO',
            'EXDATE:20261214T140000Z',
            'SUMMARY:Weekly Operations Sync',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:ops-sync@example.test',
            'RECURRENCE-ID:20261221T140000Z',
            'DTSTART:20261223T160000Z',
            'DTEND:20261223T170000Z',
            'SUMMARY:Weekly Operations Sync (Moved)',
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
          etag: '"ops-1"',
        }),
      ];

      const docsById = new Map(docs.map((d) => [d.id, d]));
      setHandler((url) => {
        const id = url.pathname.split('/').pop() ?? '';
        const doc = docsById.get(id);
        if (!doc) {
          return jsonResponse({ detail: 'Not found' }, { status: 404 });
        }
        return jsonResponse(doc);
      });

      for (const doc of docs) {
        const res = await store.fetchEventDetail(doc.id);
        expect(res.cacheCommitted).toBe(true);
      }

      // Bi-weekly MO/WE standup skips week 1, hits Jan 21 (EST 14:00Z), and shifts to EDT 13:00Z on Mar 16
      expect(
        await search.searchCalendar('standup', {
          start: '2026-01-12',
          end: '2026-01-16',
          timezone: 'America/New_York',
        }),
      ).toEqual([]);
      const standupJan21 = await search.searchCalendar('standup', {
        start: '2026-01-20',
        end: '2026-01-22',
        timezone: 'America/New_York',
      });
      expect(standupJan21).toHaveLength(1);
      expect(standupJan21[0]?.start).toBe('2026-01-21T14:00:00Z');
      expect(standupJan21[0]?.recurrenceId).toBe('2026-01-21T14:00:00Z');
      expect(standupJan21[0]?.recurrenceId).not.toMatch(/\.\d+Z$/);

      const standupEdt = await search.searchCalendar('standup', {
        start: '2026-03-16',
        end: '2026-03-17',
        timezone: 'America/New_York',
      });
      expect(standupEdt).toHaveLength(1);
      expect(standupEdt[0]?.start).toBe('2026-03-16T13:00:00Z');
      expect(standupEdt[0]?.recurrenceId).toBe('2026-03-16T13:00:00Z');

      // Monthly 31st skips Feb, hits Mar 31
      expect(
        await search.searchCalendar('Month-End', {
          start: '2026-02-01',
          end: '2026-03-01',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      expect(
        (
          await search.searchCalendar('Month-End', {
            start: '2026-03-31',
            end: '2026-04-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-03-31']);

      // Monthly 2nd Tuesday hits Feb 10
      expect(
        (
          await search.searchCalendar('Governance', {
            start: '2026-02-10',
            end: '2026-02-11',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-02-10T15:00:00Z']);

      // Count-limited daily (Mar 1, 2, 3)
      expect(
        (
          await search.searchCalendar('Onboarding', {
            start: '2026-03-03',
            end: '2026-03-04',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-03-03']);
      expect(
        await search.searchCalendar('Onboarding', {
          start: '2026-03-04',
          end: '2026-03-10',
          timezone: 'UTC',
        }),
      ).toEqual([]);

      // Until-limited weekly (inclusive Apr 16, excludes Apr 23)
      expect(
        (
          await search.searchCalendar('Guitar', {
            start: '2026-04-16',
            end: '2026-04-17',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-04-16']);
      expect(
        await search.searchCalendar('Guitar', {
          start: '2026-04-23',
          end: '2026-04-24',
          timezone: 'UTC',
        }),
      ).toEqual([]);

      // Yearly Feb 29 skips 2026, hits 2028
      expect(
        await search.searchCalendar('Anniversary', {
          start: '2026-02-01',
          end: '2026-03-05',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      expect(
        (
          await search.searchCalendar('Anniversary', {
            start: '2028-02-29',
            end: '2028-03-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2028-02-29']);

      // BYDAY=-1FR hits Feb 27 & Mar 27
      expect(
        (
          await search.searchCalendar('Last Friday', {
            start: '2026-02-01',
            end: '2026-03-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-02-27']);
      expect(
        (
          await search.searchCalendar('Last Friday', {
            start: '2026-03-01',
            end: '2026-04-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-03-27']);

      // EXDATE Dec 14 excluded, overridden Dec 21 excluded on Dec 21 & found on Dec 23, normal Dec 28 expands
      expect(
        await search.searchCalendar('Operations Sync', {
          start: '2026-12-14',
          end: '2026-12-15',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      expect(
        await search.searchCalendar('Operations Sync', {
          start: '2026-12-21',
          end: '2026-12-22',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      expect(
        await search.searchCalendar('Operations Sync', {
          start: '2026-12-23',
          end: '2026-12-24',
          timezone: 'UTC',
        }),
      ).toMatchObject([
        {
          eventId: 'evt_exdate_override',
          start: '2026-12-23T16:00:00Z',
          recurrenceId: '2026-12-21T14:00:00Z',
          summary: 'Weekly Operations Sync (Moved)',
        },
      ]);
      expect(
        (
          await search.searchCalendar('Operations Sync', {
            start: '2026-12-28',
            end: '2026-12-29',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-12-28T14:00:00Z']);
    });

    it('guards fetchEventDetail against out-of-order stale responses and event/calendar fences', async () => {
      const { env, store, search, setHandler } = await setup();

      const olderDeferred = createDeferred<Response>();
      let calls = 0;

      setHandler(() => {
        calls += 1;
        if (calls === 1) {
          return olderDeferred.promise;
        }
        return jsonResponse(
          makeEventDoc({
            id: 'evt_race_detail',
            summary: 'Fresh Detail V2',
            location: 'New Room',
            etag: '"detail-v2"',
          }),
        );
      });

      const olderPromise = store.fetchEventDetail('evt_race_detail');
      await store.fetchEventDetail('evt_race_detail');

      olderDeferred.resolve(
        jsonResponse(
          makeEventDoc({
            id: 'evt_race_detail',
            summary: 'Stale Detail V1',
            location: 'Old Room',
            etag: '"detail-v1"',
          }),
        ),
      );
      await olderPromise;

      expect((await store.readEventDetail('evt_race_detail'))?.summary).toBe('Fresh Detail V2');
      expect(await search.searchCalendar('Stale Detail V1')).toEqual([]);
      expect(await search.searchCalendar('Fresh Detail V2')).toHaveLength(1);

      // Calendar fence blocks committing a detail belonging to a deleted calendar
      const fencedDeferred = createDeferred<Response>();
      setHandler(() => fencedDeferred.promise);
      const fencedPromise = store.fetchEventDetail('evt_cal_fenced');
      env.core.fences.fenceId('calendar', 'cal_gone');
      fencedDeferred.resolve(
        jsonResponse(
          makeEventDoc({
            id: 'evt_cal_fenced',
            calendar_id: 'cal_gone',
            summary: 'From Deleted Cal',
          }),
        ),
      );
      const fencedRes = await fencedPromise;
      expect(fencedRes.cacheCommitted).toBe(false);
      expect(fencedRes.cacheWriteOutcome).toBe('skipped');
      expect(await store.readEventDetail('evt_cal_fenced')).toBeNull();
      expect(await search.searchCalendar('From Deleted Cal')).toEqual([]);
    });

    it('on HTTP 404 synchronously fences the event, atomically evicts all three Calendar tables plus recent_opened_items, blocks concurrent in-flight fetches from resurrecting it, and rethrows the 404 error', async () => {
      const { env, store, search, setHandler } = await setup();

      // Seed evt_gone AND unrelated evt_keep across all 3 Calendar tables + recent_opened_items (+ non-calendar recent item with same item_id)
      setHandler((url) => {
        if (url.pathname === '/api/v1/calendar/occurrences') {
          return jsonResponse({
            items: [
              makeOccurrence({
                id: 'evt_gone',
                summary: 'Soon Deleted Event',
                start: '2026-12-10T10:00:00Z',
                end: '2026-12-10T11:00:00Z',
              }),
              makeOccurrence({
                id: 'evt_keep',
                summary: 'Surviving Event',
                start: '2026-12-10T12:00:00Z',
                end: '2026-12-10T13:00:00Z',
              }),
            ],
            next_cursor: null,
            incomplete: false,
          });
        }
        const id = url.pathname.split('/').pop() ?? '';
        return jsonResponse(
          makeEventDoc({
            id,
            summary: id === 'evt_gone' ? 'Soon Deleted Event' : 'Surviving Event',
            start: id === 'evt_gone' ? '2026-12-10T10:00:00Z' : '2026-12-10T12:00:00Z',
            end: id === 'evt_gone' ? '2026-12-10T11:00:00Z' : '2026-12-10T13:00:00Z',
            wall_start: id === 'evt_gone' ? '2026-12-10T10:00:00' : '2026-12-10T12:00:00',
            wall_end: id === 'evt_gone' ? '2026-12-10T11:00:00' : '2026-12-10T13:00:00',
            etag: `"etag-${id}"`,
          }),
        );
      });

      await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'UTC',
      });
      await store.fetchEventDetail('evt_gone');
      await store.fetchEventDetail('evt_gone', { recurrenceId: '2026-12-10T10:00:00Z' });
      await store.fetchEventDetail('evt_keep');

      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at) VALUES
            ('calendar:evt_gone', 'calendar', 'evt_gone', 'Soon Deleted Event', '2026-12-10T09:00:00.000Z'),
            ('calendar:evt_keep', 'calendar', 'evt_keep', 'Surviving Event', '2026-12-10T09:01:00.000Z'),
            ('tasks:evt_gone', 'tasks', 'evt_gone', 'Unrelated Task Same ID', '2026-12-10T09:02:00.000Z')`,
        );
      });

      // Start concurrent in-flight occurrences & detail fetches for evt_gone BEFORE 404 arrives
      const concurrentOccDeferred = createDeferred<Response>();
      const concurrentDetailDeferred = createDeferred<Response>();
      let detailCallCount = 0;

      setHandler((url) => {
        if (url.pathname === '/api/v1/calendar/occurrences') {
          return concurrentOccDeferred.promise;
        }
        if (url.pathname === '/api/v1/calendar/events/evt_gone') {
          detailCallCount += 1;
          if (detailCallCount === 1) {
            return concurrentDetailDeferred.promise;
          }
          return jsonResponse(
            { title: 'Not Found', status: 404, detail: 'Event not found' },
            { status: 404 },
          );
        }
        throw new Error(`Unexpected path: ${url.pathname}`);
      });

      const inFlightOcc = store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'UTC',
      });
      const inFlightDetail = store.fetchEventDetail('evt_gone');

      // Second fetchEventDetail hits HTTP 404 -> must fence synchronously, evict all 4 tables, and rethrow 404
      let caughtError: unknown = null;
      try {
        await store.fetchEventDetail('evt_gone', { backgroundCacheWrite: true });
      } catch (err) {
        caughtError = err;
      }

      expect(isAPIError(caughtError)).toBe(true);
      if (isAPIError(caughtError)) {
        expect(caughtError.status).toBe(404);
      }

      // Verify all 3 Calendar tables + calendar recent_opened_items for evt_gone are completely evicted,
      // while evt_keep and non-calendar recent_opened_items remain untouched!
      expect(await store.readEventDetail('evt_gone')).toBeNull();
      expect(
        await store.readEventDetail('evt_gone', {
          recurrenceId: '2026-12-10T10:00:00Z',
          allowMasterFallback: true,
          fallbackToSearchIndex: true,
        }),
      ).toBeNull();
      expect(await store.readEventDetail('evt_keep')).not.toBeNull();
      expect(await search.searchCalendar('Soon Deleted Event')).toEqual([]);
      expect(await search.searchCalendar('Surviving Event')).toHaveLength(1);

      const remainingOccIds = (
        await store.readOccurrencesRange({
          start: '2026-12-10',
          end: '2026-12-11',
          timezone: 'UTC',
        })
      ).items.map((e) => e.id);
      expect(remainingOccIds).toEqual(['evt_keep']);

      const remainingRecents = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly item_key: string }>(
          'SELECT item_key FROM recent_opened_items ORDER BY item_key ASC',
        ),
      );
      expect(remainingRecents.map((r) => r.item_key)).toEqual([
        'calendar:evt_keep',
        'tasks:evt_gone',
      ]);

      // Now let the pre-404 concurrent in-flight fetches resolve with stale copies of evt_gone:
      // the synchronous 404 tombstone fence MUST block both from resurrecting evt_gone!
      concurrentOccDeferred.resolve(
        jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_gone',
              summary: 'Zombie Occurrence',
              start: '2026-12-10T10:00:00Z',
              end: '2026-12-10T11:00:00Z',
            }),
            makeOccurrence({
              id: 'evt_keep',
              summary: 'Surviving Event',
              start: '2026-12-10T12:00:00Z',
              end: '2026-12-10T13:00:00Z',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        }),
      );
      concurrentDetailDeferred.resolve(
        jsonResponse(
          makeEventDoc({
            id: 'evt_gone',
            summary: 'Zombie Detail',
          }),
        ),
      );

      const occRes = await inFlightOcc;
      const detailRes = await inFlightDetail;
      expect(occRes.data.items.map((e) => e.id)).toEqual(['evt_keep']);
      expect(detailRes.cacheCommitted).toBe(false);
      expect(detailRes.cacheWriteOutcome).toBe('skipped');

      // Confirm evt_gone stayed evicted across all 3 Calendar tables!
      expect(await store.readEventDetail('evt_gone', { fallbackToSearchIndex: true })).toBeNull();
      expect(await search.searchCalendar('Zombie')).toEqual([]);
      expect(
        (
          await store.readOccurrencesRange({
            start: '2026-12-10',
            end: '2026-12-11',
            timezone: 'UTC',
          })
        ).items.map((e) => e.id),
      ).toEqual(['evt_keep']);
    });

    it('supports backgroundCacheWrite scheduling, stale-etag pruning on fetchEventDetail, and preserves EXDATE-excluded recurring masters across empty single-day sweeps', async () => {
      const { env, store, search, setHandler } = await setup();

      const exFirstIcal = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        'UID:ex-first@example.test',
        'DTSTART:20261207T140000Z',
        'DTEND:20261207T150000Z',
        'RRULE:FREQ=WEEKLY;BYDAY=MO',
        'EXDATE:20261207T140000Z',
        'SUMMARY:ExFirst Series',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:ex-first@example.test',
        'RECURRENCE-ID:20261214T140000Z',
        'DTSTART:20261215T160000Z',
        'DTEND:20261215T170000Z',
        'SUMMARY:ExFirst Moved Override',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n');

      setHandler((url) => {
        if (url.pathname === '/api/v1/calendar/events/evt_exfirst') {
          return jsonResponse(
            makeEventDoc({
              id: 'evt_exfirst',
              summary: 'ExFirst Series',
              start: '2026-12-07T14:00:00Z',
              end: '2026-12-07T15:00:00Z',
              wall_start: '2026-12-07T14:00:00',
              wall_end: '2026-12-07T15:00:00',
              recurring: true,
              recurrence: { frequency: 'weekly', weekdays: ['MO'] },
              icalendar: exFirstIcal,
              etag: '"ex-v1"',
            }),
          );
        }
        return jsonResponse({ items: [], next_cursor: null, incomplete: false });
      });

      const bgDetail = await store.fetchEventDetail('evt_exfirst', {
        recurrenceId: '2026-12-14T14:00:00Z',
        backgroundCacheWrite: true,
      });
      expect(bgDetail.cacheCommitted).toBe(false);
      expect(bgDetail.cacheWriteOutcome).toBe('scheduled');
      await env.core.queue.drain();

      expect(
        await store.readEventDetail('evt_exfirst', { recurrenceId: '2026-12-14T14:00:00Z' }),
      ).not.toBeNull();
      expect(await search.searchCalendar('ExFirst Moved Override')).toHaveLength(1);

      // Sweeping ONLY the EXDATE-excluded first day (Dec 7) with empty server results
      // MUST NOT delete the recurring master row (so Dec 21 still expands in offline search!)
      await store.fetchOccurrencesRange({
        start: '2026-12-07',
        end: '2026-12-08',
        timezone: 'UTC',
      });
      expect(
        await store.readOccurrencesRange({
          start: '2026-12-07',
          end: '2026-12-08',
          timezone: 'UTC',
        }),
      ).toEqual({ items: [], incomplete: false });
      expect(
        (
          await search.searchCalendar('ExFirst Series', {
            start: '2026-12-21',
            end: '2026-12-22',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-12-21T14:00:00Z']);

      // Fetching an updated etag ("ex-v2") with the moved override removed prunes stale v1 rows
      setHandler(() =>
        jsonResponse(
          makeEventDoc({
            id: 'evt_exfirst',
            summary: 'ExFirst Series V2',
            start: '2026-12-07T14:00:00Z',
            end: '2026-12-07T15:00:00Z',
            wall_start: '2026-12-07T14:00:00',
            wall_end: '2026-12-07T15:00:00',
            recurring: true,
            recurrence: { frequency: 'weekly', weekdays: ['MO'] },
            icalendar:
              'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nRRULE:FREQ=WEEKLY;BYDAY=MO\r\nEXDATE:20261207T140000Z\r\nEND:VEVENT\r\nEND:VCALENDAR',
            etag: '"ex-v2"',
          }),
        ),
      );
      await store.fetchEventDetail('evt_exfirst');

      expect(
        await store.readEventDetail('evt_exfirst', { recurrenceId: '2026-12-14T14:00:00Z' }),
      ).toBeNull();
      expect((await store.readEventDetail('evt_exfirst'))?.summary).toBe('ExFirst Series V2');
      expect(await search.searchCalendar('ExFirst Moved Override')).toEqual([]);
      expect(await search.searchCalendar('ExFirst Series V2')).toHaveLength(1);
    });

    it('skips unresolved Windows/Outlook TZID RECURRENCE-ID overrides when master start is a zoned instant so no duplicate local-time row is created alongside the UTC occurrence', async () => {
      const { env, store, setHandler } = await setup();

      const windowsIcal = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        'UID:outlook-series@example.test',
        'DTSTART;TZID="Eastern Standard Time":20261207T090000',
        'DTEND;TZID="Eastern Standard Time":20261207T100000',
        'RRULE:FREQ=WEEKLY;BYDAY=MO',
        'SUMMARY:Outlook Weekly Sync',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:outlook-series@example.test',
        'RECURRENCE-ID;TZID="Eastern Standard Time":20261214T090000',
        'DTSTART;TZID="Eastern Standard Time":20261215T110000',
        'DTEND;TZID="Eastern Standard Time":20261215T120000',
        'SUMMARY:Outlook Weekly Sync (Moved)',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n');

      setHandler((url) => {
        if (url.pathname === '/api/v1/calendar/occurrences') {
          return jsonResponse({
            items: [
              makeOccurrence({
                id: 'evt_outlook',
                recurrence_id: '2026-12-14T14:00:00Z',
                summary: 'Outlook Weekly Sync (Moved)',
                start: '2026-12-15T16:00:00Z',
                end: '2026-12-15T17:00:00Z',
                recurring: true,
                etag: '"outlook-v1"',
              }),
            ],
            next_cursor: null,
            incomplete: false,
          });
        }
        return jsonResponse(
          makeEventDoc({
            id: 'evt_outlook',
            summary: 'Outlook Weekly Sync',
            start: '2026-12-07T14:00:00Z',
            end: '2026-12-07T15:00:00Z',
            wall_start: '2026-12-07T09:00:00',
            wall_end: '2026-12-07T10:00:00',
            timezone: 'America/New_York',
            recurring: true,
            recurrence: { frequency: 'weekly', weekdays: ['MO'] },
            icalendar: windowsIcal,
            etag: '"outlook-v1"',
          }),
        );
      });

      // Server occurrences feed supplies canonical UTC-keyed row '2026-12-14T14:00:00Z'
      await store.fetchOccurrencesRange({
        start: '2026-12-14',
        end: '2026-12-17',
        timezone: 'UTC',
      });
      // Detail fetch contains non-IANA Windows TZID "Eastern Standard Time" override
      await store.fetchEventDetail('evt_outlook');

      const searchRows = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly recurrence_id: string }>(
          `SELECT recurrence_id FROM calendar_search_items WHERE event_id = 'evt_outlook' ORDER BY recurrence_id ASC`,
        ),
      );
      // Only master ('') and canonical UTC occurrence ('2026-12-14T14:00:00Z') exist —
      // NO duplicate local-time '2026-12-14T09:00:00' row!
      expect(searchRows.map((r) => r.recurrence_id)).toEqual(['', '2026-12-14T14:00:00Z']);
    });

    it('enriches rich search fields when a detail fetch finishes after a newer same-etag occurrences fetch while preserving the newer indexed_at', async () => {
      const { env, store, search, setHandler } = await setup();

      const detailDeferred = createDeferred<Response>();

      setHandler((url) => {
        if (url.pathname === '/api/v1/calendar/events/evt_enrich') {
          return detailDeferred.promise;
        }
        return jsonResponse({
          items: [
            // Bare occurrence row (no location, description, or attendees) with same etag
            makeOccurrence({
              id: 'evt_enrich',
              calendar_id: 'cal_work',
              summary: 'Product Kickoff',
              start: '2026-12-10T15:00:00Z',
              end: '2026-12-10T16:00:00Z',
              etag: '"enrich-v1"',
            }),
          ],
          next_cursor: null,
          incomplete: false,
        });
      });

      // T1: Detail fetch starts first and stalls
      const detailPromise = store.fetchEventDetail('evt_enrich');

      // T2 > T1: Occurrences fetch starts second and commits bare search row first
      await store.fetchOccurrencesRange({
        start: '2026-12-10',
        end: '2026-12-11',
        timezone: 'UTC',
      });

      const indexedAtFromOcc = (
        await env.cache.withDatabase((db) =>
          db.getFirst<{ readonly indexed_at: string }>(
            `SELECT indexed_at FROM calendar_search_items WHERE event_id = 'evt_enrich' AND recurrence_id = ''`,
          ),
        )
      )?.indexed_at;
      expect(indexedAtFromOcc).toBeTruthy();
      expect(await search.searchCalendar('Summit Hall roadmap ada')).toEqual([]);

      // Now detail fetch (T1) resolves with the SAME etag carrying rich location, description, and attendees
      detailDeferred.resolve(
        jsonResponse(
          makeEventDoc({
            id: 'evt_enrich',
            calendar_id: 'cal_work',
            summary: 'Product Kickoff',
            location: 'Summit Hall',
            description: 'Annual roadmap planning',
            attendees: ['ada@example.test'],
            start: '2026-12-10T15:00:00Z',
            end: '2026-12-10T16:00:00Z',
            wall_start: '2026-12-10T10:00:00',
            wall_end: '2026-12-10T11:00:00',
            timezone: 'America/New_York',
            etag: '"enrich-v1"',
          }),
        ),
      );
      const detailRes = await detailPromise;
      expect(detailRes.cacheCommitted).toBe(true);

      // Rich fields are now indexed and searchable via offline search
      const enrichedHits = await search.searchCalendar('Summit Hall roadmap ada');
      expect(enrichedHits).toHaveLength(1);
      expect(enrichedHits[0]).toMatchObject({
        eventId: 'evt_enrich',
        location: 'Summit Hall',
        description: 'Annual roadmap planning',
        attendees: ['ada@example.test'],
        timezone: 'America/New_York',
      });

      // And the newer indexed_at watermark from the occurrences fetch was preserved!
      const indexedAtAfterDetail = (
        await env.cache.withDatabase((db) =>
          db.getFirst<{ readonly indexed_at: string }>(
            `SELECT indexed_at FROM calendar_search_items WHERE event_id = 'evt_enrich' AND recurrence_id = ''`,
          ),
        )
      )?.indexed_at;
      expect(indexedAtAfterDetail).toBe(indexedAtFromOcc);
    });
  });
});
