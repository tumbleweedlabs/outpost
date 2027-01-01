/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import { getDeviceTimeZone } from '../../calendar-primitives/timezone';
import type {
  BirthdayOccurrence,
  CalendarEventDocument,
  CalendarEventResource,
  CalendarResource,
} from '../../calendar-primitives/types';
import type { AppTooOldDetails } from '../../core/contracts';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import { createDiskFullGuard } from '../../storage/disk-full';
import {
  createDeferred,
  createStoreCoreTestContext,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createOfflineSearchStore } from '../search';
import {
  createCalendarReadThroughStore,
  isValidCalendarEventTargetId,
  isValidCalendarPushReference,
  parseCalendarPushUrl,
  resolveCalendarPushTarget,
  type CalendarPrefetchStepEvent,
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
    start: '2026-12-24T15:00:00Z',
    end: '2026-12-24T16:00:00Z',
    wall_start: '2026-12-24T15:00:00',
    wall_end: '2026-12-24T16:00:00',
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

interface PrefetchHarness {
  readonly env: StoreCoreTestContext;
  readonly store: CalendarReadThroughStore;
  readonly search: ReturnType<typeof createOfflineSearchStore>;
  readonly fgRequests: string[];
  readonly bgRequests: string[];
  setCapabilities(next: CapabilitySource): void;
  setHandler(
    fn: (
      url: URL,
      init: RequestInit | undefined,
      client: 'fg' | 'bg',
    ) => Promise<Response> | Response,
  ): void;
}

async function createPrefetchHarness(options?: {
  readonly capabilities?: CapabilitySource;
  readonly preferences?: Partial<AppPreferencesSnapshot>;
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
  readonly nowMs?: () => number;
}): Promise<PrefetchHarness> {
  const fgRequests: string[] = [];
  const bgRequests: string[] = [];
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
    preferences: options?.preferences,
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
    getPreferences: options?.getPreferences ?? env.ctx.getPreferences,
    nowMs: options?.nowMs,
  });
  const search = createOfflineSearchStore({ cache: env.cache });

  return {
    env,
    store,
    search,
    fgRequests,
    bgRequests,
    setCapabilities: (next) => {
      capabilities = next;
    },
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

const FIXED_NOW_MS = Date.parse('2026-12-20T12:00:00.000Z');

describe('calendar-push-target pure parser (#1716)', () => {
  it('resolves structured Calendar fields, query routes, canonical paths, item links, and deep links while rejecting non-calendar or malformed targets', () => {
    expect(
      resolveCalendarPushTarget({
        target_kind: 'calendar_event',
        target_id: 'evt_standup',
        occurrence: '2026-12-24T17:00:00Z',
        date: '2026-12-24',
      }),
    ).toEqual({
      kind: 'calendar-event',
      id: 'evt_standup',
      occurrence: '2026-12-24T17:00:00Z',
      date: '2026-12-24',
    });
    expect(
      resolveCalendarPushTarget({
        targetKind: 'CALENDAR',
        targetId: 'evt_42',
        recurrenceId: '2026-12-25T09:00:00Z',
      }),
    ).toEqual({
      kind: 'calendar-event',
      id: 'evt_42',
      occurrence: '2026-12-25T09:00:00Z',
    });
    expect(
      resolveCalendarPushTarget({
        target_kind: 'calendar_event',
        target_id: 'evt_merge',
        url: '/calendar?view=agenda&event=evt_merge&occurrence=2026-12-26T10%3A00%3A00Z&calendar_id=cal_work&uid=uid_1&date=2026-12-26',
      }),
    ).toEqual({
      kind: 'calendar-event',
      id: 'evt_merge',
      calendarId: 'cal_work',
      uid: 'uid_1',
      occurrence: '2026-12-26T10:00:00Z',
      date: '2026-12-26',
    });

    expect(
      parseCalendarPushUrl(
        '/calendar?view=agenda&event=evt_q1&occurrence=2026-12-24T17%3A00%3A00Z',
      ),
    ).toEqual({
      kind: 'calendar-event',
      id: 'evt_q1',
      occurrence: '2026-12-24T17:00:00Z',
    });
    expect(
      parseCalendarPushUrl(
        '/calendar/events/evt%5F99?occ=2026-12-28T08%3A00%3A00Z&date=2026-12-28',
      ),
    ).toEqual({
      kind: 'calendar-event',
      id: 'evt_99',
      occurrence: '2026-12-28T08:00:00Z',
      date: '2026-12-28',
    });
    expect(parseCalendarPushUrl('/calendar/event/evt_single?recurrence_id=2026-12-29')).toEqual({
      kind: 'calendar-event',
      id: 'evt_single',
      occurrence: '2026-12-29',
    });

    expect(
      parseCalendarPushUrl(
        'outpost-item://event/evt_item?occ=2026-12-30T12%3A00%3A00Z&calendar_id=cal_home&uid=u9',
      ),
    ).toEqual({
      kind: 'calendar-event',
      id: 'evt_item',
      calendarId: 'cal_home',
      uid: 'u9',
      occurrence: '2026-12-30T12:00:00Z',
    });
    expect(
      parseCalendarPushUrl('outpost-item://calendar_event/evt_ce?recurrence_id=2026-12-31'),
    ).toEqual({
      kind: 'calendar-event',
      id: 'evt_ce',
      occurrence: '2026-12-31',
    });
    expect(parseCalendarPushUrl('outpost-item://calendar-event/evt_dash')).toEqual({
      kind: 'calendar-event',
      id: 'evt_dash',
    });

    expect(
      resolveCalendarPushTarget({
        url: 'com.tumbleweedlabs.outpost://open?path=%2Fcalendar%2Fevents%2Fevt_dl%3Focc%3D2027-01-02&instance=https%3A%2F%2Foutpost.example.test',
      }),
    ).toEqual({
      kind: 'calendar-event',
      id: 'evt_dl',
      occurrence: '2027-01-02',
    });
    expect(
      resolveCalendarPushTarget({
        url: 'com.tumbleweedlabs.outpost.dev://open?path=%2Fcalendar%3Fevent%3Devt_dev',
        occurrence: '2027-01-03T15:00:00Z',
      }),
    ).toEqual({
      kind: 'calendar-event',
      id: 'evt_dev',
      occurrence: '2027-01-03T15:00:00Z',
    });

    expect(
      resolveCalendarPushTarget({
        target_kind: 'task',
        target_id: 'tsk_1',
        url: '/calendar/events/evt_1',
      }),
    ).toBeNull();
    expect(
      resolveCalendarPushTarget({
        target_kind: 'mail_message',
        target_id: 'msg_1',
        url: '/calendar?event=evt_1',
      }),
    ).toBeNull();
    expect(
      resolveCalendarPushTarget({
        target_kind: 'mail_followup',
        url: '/calendar/events/evt_1',
      }),
    ).toBeNull();

    expect(parseCalendarPushUrl('/tasks/T-42')).toBeNull();
    expect(parseCalendarPushUrl('/calendar')).toBeNull();
    expect(parseCalendarPushUrl('/calendar/other/evt_1')).toBeNull();
    expect(parseCalendarPushUrl('outpost-item://task/T-1')).toBeNull();
    expect(parseCalendarPushUrl('mailto:alice@example.test')).toBeNull();
    expect(
      parseCalendarPushUrl(
        'com.tumbleweedlabs.outpost://open?path=%2Fcalendar%2Fevents%2Fevt_1&instance=https%3A%2F%2Fuser%3Apass%40evil.test',
      ),
    ).toBeNull();
    expect(
      parseCalendarPushUrl(
        'com.tumbleweedlabs.outpost://open?path=%2Fcalendar%2Fevents%2Fevt_1&instance=javascript:alert(1)',
      ),
    ).toBeNull();
    expect(parseCalendarPushUrl('/calendar/events/bad id')).toBeNull();
    expect(parseCalendarPushUrl('/calendar/events/bad#frag')).toBeNull();

    expect(isValidCalendarEventTargetId('evt_1')).toBe(true);
    expect(isValidCalendarEventTargetId('')).toBe(false);
    expect(isValidCalendarEventTargetId('evt 1')).toBe(false);
    expect(isValidCalendarEventTargetId('evt#1')).toBe(false);

    expect(isValidCalendarPushReference('prf_cal_001')).toBe(true);
    expect(isValidCalendarPushReference('')).toBe(false);
    expect(isValidCalendarPushReference('   ')).toBe(false);
    expect(isValidCalendarPushReference('prf/slash')).toBe(false);
    expect(isValidCalendarPushReference('prf?query')).toBe(false);
    expect(isValidCalendarPushReference('prf#hash')).toBe(false);
    expect(isValidCalendarPushReference('prf space')).toBe(false);
  });
});

describe('CalendarReadThroughStore — prefetchBackground (#1716)', () => {
  const contexts: StoreCoreTestContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  it('prefetchBackground runs full (±365d) batched 370d chunks + batched Birthdays on backgroundApiClient, resolves timezone from preferences/override/device, and emits incremental onStep', async () => {
    const harness = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
      preferences: { calendar_timezone: 'America/New_York' },
    });
    contexts.push(harness.env);

    const calWork = makeCalendar({ id: 'cal_work', name: 'Work' });
    const occ1 = makeOccurrence({
      id: 'evt_2026',
      calendar_id: 'cal_work',
      summary: 'Year-End Review',
      start: '2026-12-20T15:00:00Z',
      end: '2026-12-20T16:00:00Z',
    });
    const occ2 = makeOccurrence({
      id: 'evt_2027',
      calendar_id: 'cal_work',
      summary: 'Summit 2027',
      start: '2027-06-15T14:00:00Z',
      end: '2027-06-15T15:00:00Z',
    });
    const bday: BirthdayOccurrence = {
      contact_id: 'cnt_ada',
      summary: 'Ada Lovelace',
      date: '2026-12-25',
    };

    const occChunks: {
      readonly start: string;
      readonly end: string;
      readonly limit: string | null;
    }[] = [];
    const bdayChunks: {
      readonly from: string;
      readonly to: string;
      readonly limit: string | null;
    }[] = [];

    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [calWork] }, { headers: { 'X-Outpost-Latest-Seq': '101' } });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        const start = url.searchParams.get('start') ?? '';
        const end = url.searchParams.get('end') ?? '';
        occChunks.push({ start, end, limit: url.searchParams.get('limit') });
        if (start === '2025-12-20') {
          return jsonResponse(
            { items: [occ1], incomplete: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '102' } },
          );
        }
        return jsonResponse(
          { items: [occ2], incomplete: false, next_cursor: null },
          { headers: { 'X-Outpost-Latest-Seq': '103' } },
        );
      }
      if (url.pathname === '/api/v1/calendar/birthdays') {
        const from = url.searchParams.get('from') ?? '';
        const to = url.searchParams.get('to') ?? '';
        bdayChunks.push({ from, to, limit: url.searchParams.get('limit') });
        return jsonResponse(
          { items: from <= '2026-12-25' && to >= '2026-12-25' ? [bday] : [], next_cursor: null },
          { headers: { 'X-Outpost-Latest-Seq': '104' } },
        );
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });

    const observedSteps: {
      readonly kind: CalendarPrefetchStepEvent['kind'];
      readonly summary: string;
      readonly cachedReady: boolean;
    }[] = [];

    const result = await harness.store.prefetchBackground({
      now: () => FIXED_NOW_MS,
      onStep: async (step) => {
        if (step.kind === 'calendars') {
          const cached = await harness.store.readCalendars();
          observedSteps.push({
            kind: 'calendars',
            summary: `${step.calendars.length}:${step.latestSeq}`,
            cachedReady: cached.length === 1 && cached[0]?.name === 'Work',
          });
        } else if (step.kind === 'occurrences') {
          const cached = await harness.store.readOccurrencesRange({
            start: '2025-12-20',
            end: '2027-12-21',
            timezone: step.timezone,
          });
          observedSteps.push({
            kind: 'occurrences',
            summary: `${step.rangeStart}..${step.rangeEnd}:${step.timezone}:inc=${String(step.incomplete)}:${step.items.length}:${step.latestSeq}`,
            cachedReady: cached.items.length === 2,
          });
        } else if (step.kind === 'birthdays') {
          const cached = await harness.store.readBirthdaysRange({
            from: step.from,
            to: step.to,
          });
          observedSteps.push({
            kind: 'birthdays',
            summary: `${step.from}..${step.to}:${step.items.length}:${step.latestSeq}`,
            cachedReady: cached.length === 1 && cached[0]?.contact_id === 'cnt_ada',
          });
        }
      },
    });

    expect(result).toEqual({
      status: 'completed',
      timezone: 'America/New_York',
      calendarsCount: 1,
      occurrencesCached: 2,
      eventsHydrated: 0,
      birthdaysCount: 1,
      rangeStart: '2025-12-20',
      rangeEnd: '2027-12-21',
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    });

    // Strictly uses backgroundApiClient (zero foreground calls)
    expect(harness.fgRequests).toEqual([]);
    // Batched 370-day occurrence chunks (2 requests for ±365d)
    expect(occChunks).toEqual([
      { start: '2025-12-20', end: '2026-12-25', limit: '1000' },
      { start: '2026-12-25', end: '2027-12-21', limit: '1000' },
    ]);
    // Batched Birthdays across full range in 2 requests
    expect(bdayChunks).toEqual([
      { from: '2025-12-20', to: '2026-12-24', limit: '200' },
      { from: '2026-12-25', to: '2027-12-20', limit: '200' },
    ]);
    // Incremental onStep emitted in order after SQLite commits
    expect(observedSteps).toEqual([
      { kind: 'calendars', summary: '1:101', cachedReady: true },
      {
        kind: 'occurrences',
        summary: '2025-12-20..2027-12-21:America/New_York:inc=false:2:102',
        cachedReady: true,
      },
      { kind: 'birthdays', summary: '2025-12-20..2027-12-20:1:104', cachedReady: true },
    ]);

    // Calendar names flowed into FTS5 offline search rows
    const hits = await harness.search.searchCalendar('Summit');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ eventId: 'evt_2027', calendarName: 'Work' });

    // Explicit timezone override takes precedence over preferences and normalizes aliases
    const overrideRes = await harness.store.prefetchBackground({
      timezone: 'US/Pacific',
      budget: 'short',
      now: () => FIXED_NOW_MS,
    });
    expect(overrideRes.timezone).toBe('America/Los_Angeles');
    expect(overrideRes.rangeStart).toBe('2026-11-05');
    expect(overrideRes.rangeEnd).toBe('2027-02-04');

    // Preferences error falls back cleanly to device timezone
    const fallbackHarness = await createPrefetchHarness({
      capabilities: ['calendar'],
      getPreferences: async () => {
        throw new Error('prefs offline');
      },
    });
    contexts.push(fallbackHarness.env);
    fallbackHarness.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const fallbackRes = await fallbackHarness.store.prefetchBackground({
      budget: 'short',
      now: () => FIXED_NOW_MS,
    });
    expect(fallbackRes.status).toBe('completed');
    expect(fallbackRes.timezone).toBe(getDeviceTimeZone());
    expect(fallbackRes.birthdaysCount).toBe(0);
  });

  it('prefetchBackground uses 90-day legacy chunks without calendar_occurrence_batch (skipping Birthdays), forwards true incomplete on onStep without sweeping, and runs foreground-safe sweep when complete', async () => {
    const harness = await createPrefetchHarness({
      capabilities: ['calendar'],
    });
    contexts.push(harness.env);

    // Seed:
    // 1. Historical past event outside ±1y (must NEVER be evicted)
    // 2. Stale event inside short window written BEFORE prefetch (must be swept from BOTH bulk & FTS5)
    // 3. Fresher foreground event written AFTER prefetch start (must NEVER be evicted by sweep)
    await harness.store.upsertCachedOccurrences(
      [
        makeOccurrence({
          id: 'evt_past_2024',
          summary: 'Historical 2024',
          start: '2024-06-10T10:00:00Z',
          end: '2024-06-10T11:00:00Z',
        }),
        makeOccurrence({
          id: 'evt_stale_cancelled',
          summary: 'Cancelled Old Meeting',
          start: '2026-12-22T10:00:00Z',
          end: '2026-12-22T11:00:00Z',
        }),
      ],
      { timezone: 'UTC', now: '2026-12-19T00:00:00.000Z' },
    );

    const legacyChunks: {
      readonly start: string;
      readonly end: string;
      readonly limit: string | null;
    }[] = [];
    let returnIncomplete = true;

    harness.setHandler(async (url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_work', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        const start = url.searchParams.get('start') ?? '';
        const end = url.searchParams.get('end') ?? '';
        legacyChunks.push({ start, end, limit: url.searchParams.get('limit') });
        if (!returnIncomplete && start === '2026-11-05') {
          // Simulate a fresher foreground write landing mid-prefetch!
          await harness.store.upsertCachedOccurrences(
            [
              makeOccurrence({
                id: 'evt_fresh_fg',
                summary: 'Fresh Foreground Event',
                start: '2026-12-23T12:00:00Z',
                end: '2026-12-23T13:00:00Z',
              }),
            ],
            { timezone: 'UTC', now: '2026-12-20T12:05:00.000Z' },
          );
        }
        return jsonResponse({
          items:
            start === '2026-11-05'
              ? [
                  makeOccurrence({
                    id: 'evt_live',
                    summary: 'Live Event',
                    start: '2026-12-21T09:00:00Z',
                    end: '2026-12-21T10:00:00Z',
                  }),
                ]
              : [],
          incomplete: returnIncomplete && start === '2026-11-05',
          next_cursor: null,
        });
      }
      throw new Error(
        `Unexpected request (Birthdays must NOT run without batch capability): ${url.pathname}`,
      );
    });

    // Pass 1: incomplete=true -> onStep carries REAL incomplete: true, and stale row is NOT swept!
    const incompleteSteps: CalendarPrefetchStepEvent[] = [];
    const res1 = await harness.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      onStep: (step) => {
        incompleteSteps.push(step);
      },
    });
    expect(res1.status).toBe('completed');
    expect(legacyChunks).toEqual([
      { start: '2026-11-05', end: '2027-02-03', limit: null },
      { start: '2027-02-03', end: '2027-02-04', limit: null },
    ]);
    const occStep1 = incompleteSteps.find((s) => s.kind === 'occurrences');
    expect(occStep1).toMatchObject({
      kind: 'occurrences',
      rangeStart: '2026-11-05',
      rangeEnd: '2027-02-04',
      timezone: 'UTC',
      incomplete: true,
    });
    // Because incomplete=true, stale row was NOT swept
    expect(
      (
        await harness.store.readOccurrencesRange({
          start: '2026-12-20',
          end: '2026-12-25',
          timezone: 'UTC',
        })
      ).items.map((e) => e.id),
    ).toEqual(['evt_live', 'evt_stale_cancelled']);

    // Pass 2: incomplete=false -> sweeps stale row from BOTH bulk & FTS5 while keeping past 2024 & fresher fg row!
    returnIncomplete = false;
    const completeSteps: CalendarPrefetchStepEvent[] = [];
    const res2 = await harness.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      onStep: (step) => {
        completeSteps.push(step);
      },
    });
    expect(res2.status).toBe('completed');
    expect(completeSteps.find((s) => s.kind === 'occurrences')).toMatchObject({
      kind: 'occurrences',
      incomplete: false,
    });

    const afterSweep = await harness.store.readOccurrencesRange({
      start: '2026-12-20',
      end: '2026-12-25',
      timezone: 'UTC',
    });
    expect(afterSweep.items.map((e) => e.id)).toEqual(['evt_live', 'evt_fresh_fg']);
    // Stale search row was also cleaned in the same sweep transaction
    expect(await harness.search.searchCalendar('Cancelled Old Meeting')).toEqual([]);
    // Past 2024 event was never evicted
    expect(
      (
        await harness.store.readOccurrencesRange({
          start: '2024-06-01',
          end: '2024-07-01',
          timezone: 'UTC',
        })
      ).items.map((e) => e.id),
    ).toEqual(['evt_past_2024']);
  });

  it('prefetchBackground widens short->full for >10 unique targetEventIds (capping detail fetches at 10) and for changed recurring series', async () => {
    // 1. >10 unique targetEventIds widens 'short' -> 'full' immediately & caps detail fetches at 10.
    const hMany = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
    });
    contexts.push(hMany.env);

    const detailIdsFetched: string[] = [];
    const occRangesMany: { readonly start: string; readonly end: string }[] = [];
    hMany.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_work', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        occRangesMany.push({
          start: url.searchParams.get('start') ?? '',
          end: url.searchParams.get('end') ?? '',
        });
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      if (url.pathname.startsWith('/api/v1/calendar/events/')) {
        const id = url.pathname.split('/').pop() ?? '';
        detailIdsFetched.push(id);
        return jsonResponse(makeEventDoc({ id, summary: `Event ${id}` }));
      }
      if (url.pathname === '/api/v1/calendar/birthdays') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });

    const targetIdsWithDupes = [
      'evt_01',
      ' evt_01 ',
      'evt_02',
      'evt_03',
      'evt_04',
      'evt_05',
      'evt_06',
      'evt_07',
      'evt_08',
      'evt_09',
      'evt_10',
      'evt_11',
      'evt_12',
    ];
    const manySteps: CalendarPrefetchStepEvent[] = [];
    const manyRes = await hMany.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      targetEventIds: targetIdsWithDupes,
      onStep: (step) => {
        manySteps.push(step);
      },
    });
    expect(manyRes.status).toBe('completed');
    expect(manyRes.rangeStart).toBe('2025-12-20');
    expect(manyRes.rangeEnd).toBe('2027-12-21');
    expect(manyRes.eventsHydrated).toBe(10);
    expect(detailIdsFetched).toEqual([
      'evt_01',
      'evt_02',
      'evt_03',
      'evt_04',
      'evt_05',
      'evt_06',
      'evt_07',
      'evt_08',
      'evt_09',
      'evt_10',
    ]);
    expect(occRangesMany).toEqual([
      { start: '2025-12-20', end: '2026-12-25' },
      { start: '2026-12-25', end: '2027-12-21' },
    ]);
    expect(manySteps.filter((s) => s.kind === 'eventDetail')).toHaveLength(10);

    // 2. Recurring series changed during 'short' widens to 'full' ±1y and warms Birthdays across full range.
    const hRec = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
    });
    contexts.push(hRec.env);

    const recOccRanges: { readonly start: string; readonly end: string }[] = [];
    const recBdayRanges: { readonly from: string; readonly to: string }[] = [];
    hRec.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_work', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        recOccRanges.push({
          start: url.searchParams.get('start') ?? '',
          end: url.searchParams.get('end') ?? '',
        });
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_series') {
        return jsonResponse(
          makeEventDoc({
            id: 'evt_series',
            summary: 'Weekly Standup',
            start: '2024-01-01T09:00:00Z',
            end: '2024-01-01T09:30:00Z',
            recurring: true,
            recurrence: { frequency: 'weekly', interval: 1 },
          }),
        );
      }
      if (url.pathname === '/api/v1/calendar/birthdays') {
        recBdayRanges.push({
          from: url.searchParams.get('from') ?? '',
          to: url.searchParams.get('to') ?? '',
        });
        return jsonResponse({ items: [], next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });

    const recSteps: CalendarPrefetchStepEvent[] = [];
    const recRes = await hRec.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      targetEventIds: ['evt_series'],
      onStep: (step) => {
        recSteps.push(step);
      },
    });
    expect(recRes.status).toBe('completed');
    expect(recRes.rangeStart).toBe('2025-12-20');
    expect(recRes.rangeEnd).toBe('2027-12-21');
    expect(recRes.eventsHydrated).toBe(1);
    // First short window (1 batched chunk), then widened full window (2 batched chunks).
    expect(recOccRanges).toEqual([
      { start: '2026-11-05', end: '2027-02-04' },
      { start: '2025-12-20', end: '2026-12-25' },
      { start: '2026-12-25', end: '2027-12-21' },
    ]);
    expect(recBdayRanges).toEqual([
      { from: '2025-12-20', to: '2026-12-24' },
      { from: '2026-12-25', to: '2027-12-20' },
    ]);
    expect(recSteps.map((s) => s.kind)).toEqual([
      'calendars',
      'occurrences',
      'eventDetail',
      'occurrences',
      'birthdays',
    ]);
  });

  it('prefetchBackground fetches 15-day-padded extra occurrence chunks for out-of-short-window single events inside ±1y, skips beyond-±1y events, and handles 404 delta evictions', async () => {
    const harness = await createPrefetchHarness({
      capabilities: ['calendar'],
    });
    contexts.push(harness.env);

    // Seed a stale event in June 2027 (inside the extra chunk) and a deleted event that will 404.
    await harness.store.upsertCachedOccurrences(
      [
        makeOccurrence({
          id: 'evt_stale_june',
          summary: 'Stale June Meeting',
          start: '2027-06-15T10:00:00Z',
          end: '2027-06-15T11:00:00Z',
        }),
        makeOccurrence({
          id: 'evt_deleted_404',
          summary: 'Deleted Remotely',
          start: '2026-12-24T10:00:00Z',
          end: '2026-12-24T11:00:00Z',
        }),
      ],
      { timezone: 'UTC', now: '2026-12-19T00:00:00.000Z' },
    );

    const requestedOccRanges: { readonly start: string; readonly end: string }[] = [];
    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_work', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        const start = url.searchParams.get('start') ?? '';
        const end = url.searchParams.get('end') ?? '';
        requestedOccRanges.push({ start, end });
        if (start === '2027-05-31') {
          return jsonResponse({
            items: [
              makeOccurrence({
                id: 'evt_june_single',
                summary: 'June Conference',
                start: '2027-06-15T14:00:00Z',
                end: '2027-06-15T15:00:00Z',
              }),
            ],
            incomplete: false,
            next_cursor: null,
          });
        }
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_june_single') {
        return jsonResponse(
          makeEventDoc({
            id: 'evt_june_single',
            summary: 'June Conference',
            start: '2027-06-15T14:00:00Z',
            end: '2027-06-15T15:00:00Z',
          }),
        );
      }
      if (url.pathname === '/api/v1/calendar/events/evt_far_2029') {
        return jsonResponse(
          makeEventDoc({
            id: 'evt_far_2029',
            summary: 'Far Future 2029',
            start: '2029-03-10T10:00:00Z',
            end: '2029-03-10T11:00:00Z',
          }),
        );
      }
      if (url.pathname === '/api/v1/calendar/events/evt_deleted_404') {
        return jsonResponse({ code: 'not_found' }, { status: 404 });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });

    const steps: CalendarPrefetchStepEvent[] = [];
    const res = await harness.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      targetEventIds: ['evt_june_single', 'evt_far_2029', 'evt_deleted_404'],
      onStep: (step) => {
        steps.push(step);
      },
    });

    expect(res.status).toBe('completed');
    expect(res.rangeStart).toBe('2026-11-05');
    expect(res.rangeEnd).toBe('2027-02-04');
    expect(res.eventsHydrated).toBe(2);
    expect(res.occurrencesCached).toBe(1);
    expect(res.failedSteps).toEqual([]);

    // Short window (90d + 1d) + ONE 15-day-padded extra chunk (2027-05-31 .. 2027-08-29); NO chunk for 2029.
    expect(requestedOccRanges).toEqual([
      { start: '2026-11-05', end: '2027-02-03' },
      { start: '2027-02-03', end: '2027-02-04' },
      { start: '2027-05-31', end: '2027-08-29' },
    ]);

    // Extra chunk replaced stale June row and kept the new June conference.
    const june = await harness.store.readOccurrencesRange({
      start: '2027-06-01',
      end: '2027-07-01',
      timezone: 'UTC',
    });
    expect(june.items.map((e) => e.id)).toEqual(['evt_june_single']);
    expect(await harness.search.searchCalendar('Stale June Meeting')).toEqual([]);

    // Far-future event detail was still hydrated into calendar_cached_events.
    expect((await harness.store.readEventDetail('evt_far_2029'))?.summary).toBe('Far Future 2029');
    // 404 delta event was atomically evicted without marking failedSteps.
    expect(await harness.store.readEventDetail('evt_deleted_404')).toBeNull();
    expect(
      steps.filter((s) => s.kind === 'occurrences').map((s) => `${s.rangeStart}..${s.rangeEnd}`),
    ).toEqual(['2026-11-05..2027-02-04', '2027-05-31..2027-08-29']);
  });

  it('prefetchBackground handles abort, post-commit abort vs teardown, foreground deferral, 426, 401, disk-full, stale rebuild generation, SQLITE_BUSY, and slow getPreferences abort', async () => {
    // 1. Mid-run abort after calendars stops occurrences and returns partial progress.
    const hAbort = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
    });
    contexts.push(hAbort.env);
    hAbort.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_1', name: 'Work' })] });
      }
      throw new Error(`Should not fetch after abort: ${url.pathname}`);
    });
    const abortCtrl = new AbortController();
    const abortRes = await hAbort.store.prefetchBackground({
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
      signal: abortCtrl.signal,
      onStep: (step) => {
        if (step.kind === 'calendars') {
          abortCtrl.abort();
        }
      },
    });
    expect(abortRes).toMatchObject({
      status: 'aborted',
      calendarsCount: 1,
      occurrencesCached: 0,
      aborted: true,
      stoppedOnDiskFull: false,
      failedSteps: [],
    });

    // 2. Post-commit shouldAbort preserves step count & onStep, while teardownSignal suppresses onStep.
    const hPostCommit = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hPostCommit.env);
    hPostCommit.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_1', name: 'Work' })] });
      }
      throw new Error(`Should not fetch after post-commit abort: ${url.pathname}`);
    });
    let flipAbort = false;
    const origWithTx = hPostCommit.env.cache.withTransaction.bind(hPostCommit.env.cache);
    (
      hPostCommit.env.cache as { withTransaction: typeof hPostCommit.env.cache.withTransaction }
    ).withTransaction = async (fn, opts) => {
      const res = await origWithTx(fn, opts);
      flipAbort = true;
      return res;
    };
    const postSteps: string[] = [];
    const postRes = await hPostCommit.store.prefetchBackground({
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
      shouldAbort: () => flipAbort,
      onStep: (s) => {
        postSteps.push(s.kind);
      },
    });
    expect(postRes.status).toBe('aborted');
    expect(postRes.calendarsCount).toBe(1);
    expect(postSteps).toEqual(['calendars']);

    // Teardown firing right as calendars commits suppresses onStep completely.
    const hTeardown = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hTeardown.env);
    hTeardown.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_1', name: 'Work' })] });
      }
      throw new Error(`Should not fetch after teardown: ${url.pathname}`);
    });
    const origTeardownTx = hTeardown.env.cache.withTransaction.bind(hTeardown.env.cache);
    (
      hTeardown.env.cache as { withTransaction: typeof hTeardown.env.cache.withTransaction }
    ).withTransaction = async (fn, opts) => {
      const res = await origTeardownTx(fn, opts);
      hTeardown.env.teardownAbortController.abort();
      return res;
    };
    const teardownSteps: string[] = [];
    const teardownRes = await hTeardown.store.prefetchBackground({
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
      onStep: (s) => {
        teardownSteps.push(s.kind);
      },
    });
    expect(teardownRes.status).toBe('aborted');
    expect(teardownRes.calendarsCount).toBe(0);
    expect(teardownSteps).toEqual([]);

    // 3. Foreground deferral (both `shouldDeferForForeground` before entry and `isForeground` mid-run).
    const hFg = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hFg.env);
    hFg.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_1', name: 'Work' })] });
      }
      throw new Error(`Should not fetch after foreground deferral: ${url.pathname}`);
    });
    const immediateFg = await hFg.store.prefetchBackground({
      timezone: 'UTC',
      shouldDeferForForeground: () => true,
    });
    expect(immediateFg.status).toBe('deferred_foreground');
    expect(hFg.bgRequests).toEqual([]);

    let movedToFg = false;
    const midFg = await hFg.store.prefetchBackground({
      timezone: 'UTC',
      isForeground: () => movedToFg,
      onStep: (s) => {
        if (s.kind === 'calendars') {
          movedToFg = true;
        }
      },
    });
    expect(midFg.status).toBe('deferred_foreground');
    expect(midFg.calendarsCount).toBe(1);
    expect(hFg.bgRequests).toHaveLength(1);

    // 4. HTTP 426 app_too_old & 401 unauthorized stop immediately.
    const h426 = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(h426.env);
    const tooOldCalls: AppTooOldDetails[] = [];
    h426.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_1', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse(
          { code: 'app_too_old', min_mobile_protocol_revision: 7 },
          { status: 426 },
        );
      }
      throw new Error(`Should not fetch after 426: ${url.pathname}`);
    });
    const res426 = await h426.store.prefetchBackground({
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
      onAppTooOld: (d) => tooOldCalls.push(d),
    });
    expect(res426.status).toBe('app_too_old');
    expect(res426.calendarsCount).toBe(1);
    expect(tooOldCalls).toEqual([{ minMobileProtocolRevision: 7 }]);

    const h401 = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(h401.env);
    h401.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ code: 'unauthorized' }, { status: 401 });
      }
      throw new Error(`Should not fetch after 401: ${url.pathname}`);
    });
    const res401 = await h401.store.prefetchBackground({ timezone: 'UTC' });
    expect(res401.status).toBe('unauthorized');

    // 5. Disk-full (SQLITE_FULL mid-run & ENOSPC in onStep) halts cleanly without latching session.
    const hDisk = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
    });
    contexts.push(hDisk.env);
    hDisk.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_1', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_df',
              start: '2026-12-22T10:00:00Z',
              end: '2026-12-22T11:00:00Z',
            }),
          ],
          incomplete: false,
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/calendar/birthdays') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    hDisk.env.sqlite.resetCounts();
    // Tx #1 = calendars, Tx #2 = occurrences chunk 1 -> fail Tx #2 with SQLITE_FULL!
    hDisk.env.sqlite.failOnTransactionNumber(
      2,
      Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 }),
    );
    const diskRes = await hDisk.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
    });
    expect(diskRes).toMatchObject({
      status: 'disk_full',
      calendarsCount: 1,
      occurrencesCached: 0,
      stoppedOnDiskFull: true,
      failedSteps: [],
    });
    expect(hDisk.env.diskFullErrors).toHaveLength(1);

    // Subsequent run succeeds once space frees up (session not permanently latched).
    const recoveredRes = await hDisk.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
    });
    expect(recoveredRes.status).toBe('completed');
    expect(recoveredRes.occurrencesCached).toBe(1);

    // ENOSPC thrown inside onStep also stops cleanly and trips caller-provided per-run guard.
    const perRunGuard = createDiskFullGuard();
    const onStepDiskRes = await hDisk.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      diskFullGuard: perRunGuard,
      onStep: (step) => {
        if (step.kind === 'calendars') {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
      },
    });
    expect(onStepDiskRes.status).toBe('disk_full');
    expect(onStepDiskRes.stoppedOnDiskFull).toBe(true);
    expect(perRunGuard.isDiskFull()).toBe(true);

    // 6. Stale rebuild generation discards pre-rebuild writes & halts cleanly.
    const hRebuild = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
    });
    contexts.push(hRebuild.env);
    const occEntered = createDeferred<void>();
    const releaseOcc = createDeferred<void>();
    hRebuild.setHandler(async (url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_stale', name: 'Stale' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        occEntered.resolve();
        await releaseOcc.promise;
        return jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_pre_rebuild',
              calendar_id: 'cal_stale',
              summary: 'Pre-rebuild event',
              start: '2026-12-22T10:00:00Z',
              end: '2026-12-22T11:00:00Z',
            }),
          ],
          incomplete: false,
          next_cursor: null,
        });
      }
      throw new Error(`Should not fetch after rebuild: ${url.pathname}`);
    });
    const rebuildSteps: string[] = [];
    const rebuildPromise = hRebuild.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      onStep: (s) => {
        rebuildSteps.push(s.kind);
      },
    });
    await occEntered.promise;
    await hRebuild.env.cache.rebuild();
    releaseOcc.resolve();

    const rebuildRes = await rebuildPromise;
    expect(rebuildRes.status).toBe('stale_generation');
    expect(rebuildRes.occurrencesCached).toBe(0);
    expect(rebuildSteps).toEqual(['calendars']);
    expect(await hRebuild.store.readCalendars()).toEqual([]);
    expect(
      (
        await hRebuild.store.readOccurrencesRange({
          start: '2026-12-01',
          end: '2027-01-01',
          timezone: 'UTC',
        })
      ).items,
    ).toEqual([]);

    // 7. SQLITE_BUSY on calendars write marks failedSteps without emitting bogus onStep;
    //    slow getPreferences() aborts immediately when signal fires.
    const hBusy = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hBusy.env);
    hBusy.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_busy', name: 'Busy' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    hBusy.env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
    const busySteps: string[] = [];
    const busyRes = await hBusy.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      onStep: (s) => {
        busySteps.push(s.kind);
      },
    });
    expect(busyRes.status).toBe('failed');
    expect(busyRes.calendarsCount).toBe(0);
    expect(busyRes.failedSteps).toEqual(['calendars']);
    expect(busySteps).toEqual(['occurrences']);

    const slowPrefs = createDeferred<AppPreferencesSnapshot>();
    const hSlowPrefs = await createPrefetchHarness({
      getPreferences: () => slowPrefs.promise,
    });
    contexts.push(hSlowPrefs.env);
    const prefsAbort = new AbortController();
    const slowPromise = hSlowPrefs.store.prefetchBackground({ signal: prefsAbort.signal });
    prefsAbort.abort();
    const slowRes = await slowPromise;
    expect(slowRes.status).toBe('aborted');
    expect(slowRes.aborted).toBe(true);
    expect(hSlowPrefs.bgRequests).toEqual([]);

    // 8. Partial chunk HTTP 500 records failedSteps, skips sweep (preserving cached rows), and still commits other chunks.
    const hPartial500 = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hPartial500.env);
    await hPartial500.store.upsertCachedOccurrences(
      [
        makeOccurrence({
          id: 'evt_preserved_during_500',
          summary: 'Must survive partial failure',
          start: '2026-12-22T10:00:00Z',
          end: '2026-12-22T11:00:00Z',
        }),
      ],
      { timezone: 'UTC', now: '2026-12-19T00:00:00.000Z' },
    );
    hPartial500.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_work', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        const start = url.searchParams.get('start') ?? '';
        if (start === '2026-11-05') {
          return jsonResponse({
            items: [
              makeOccurrence({
                id: 'evt_chunk1_ok',
                start: '2026-12-21T09:00:00Z',
                end: '2026-12-21T10:00:00Z',
              }),
            ],
            incomplete: false,
            next_cursor: null,
          });
        }
        return jsonResponse({ code: 'internal_error' }, { status: 500 });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    const partial500Steps: string[] = [];
    const partial500Res = await hPartial500.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      onStep: (s) => {
        partial500Steps.push(s.kind);
      },
    });
    expect(partial500Res.status).toBe('failed');
    expect(partial500Res.occurrencesCached).toBe(1);
    expect(partial500Res.failedSteps).toEqual(['occurrences:2027-02-03:2027-02-04']);
    expect(partial500Steps).toEqual(['calendars']);
    // Both chunk 1's new event AND prior cached event survive because sweep was skipped!
    expect(
      (
        await hPartial500.store.readOccurrencesRange({
          start: '2026-12-20',
          end: '2026-12-25',
          timezone: 'UTC',
        })
      ).items.map((e) => e.id),
    ).toEqual(['evt_chunk1_ok', 'evt_preserved_during_500']);
  });

  it('prefetchBackground contains non-disk-full onStep errors on occurrences & eventDetail without rejecting or skipping widening/Birthdays', async () => {
    const harness = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
    });
    contexts.push(harness.env);

    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_work', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_rec_1',
              start: '2026-12-22T10:00:00Z',
              end: '2026-12-22T11:00:00Z',
              recurring: true,
            }),
          ],
          incomplete: false,
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_rec_1') {
        return jsonResponse(
          makeEventDoc({
            id: 'evt_rec_1',
            summary: 'Recurring Series',
            recurring: true,
            recurrence: { frequency: 'weekly', interval: 1 },
          }),
        );
      }
      if (url.pathname === '/api/v1/calendar/birthdays') {
        return jsonResponse({
          items: [{ contact_id: 'cnt_1', summary: 'Ada', date: '2026-12-25' }],
          next_cursor: null,
        });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });

    const seenKinds: string[] = [];
    let occStepCount = 0;
    const res = await harness.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      targetEventIds: ['evt_rec_1'],
      onStep: (step) => {
        seenKinds.push(step.kind);
        if (step.kind === 'occurrences') {
          occStepCount += 1;
          if (occStepCount === 1) {
            throw new Error('SQLITE_BUSY: snapshot write failed on occurrences');
          }
        }
        if (step.kind === 'eventDetail') {
          throw new Error('SQLITE_BUSY: snapshot write failed on eventDetail');
        }
      },
    });

    expect(res.status).toBe('failed');
    expect(res.stoppedOnDiskFull).toBe(false);
    expect(res.calendarsCount).toBe(1);
    expect(res.eventsHydrated).toBe(1);
    expect(res.birthdaysCount).toBe(1);
    // Widening to full ±1y and Birthdays still executed despite earlier onStep errors!
    expect(res.rangeStart).toBe('2025-12-20');
    expect(res.rangeEnd).toBe('2027-12-21');
    expect(res.failedSteps).toEqual(['onStep:occurrences', 'onStep:eventDetail']);
    expect(seenKinds).toEqual([
      'calendars',
      'occurrences',
      'eventDetail',
      'occurrences',
      'birthdays',
    ]);
  });

  it('prefetchBackground still widens short->full for a recurring targeted event even when its local detail write is skipped (fresher cached row) or fails (SQLITE_BUSY)', async () => {
    // 1. Skipped write (strictly fresher detail already cached) -> still widens, no failedSteps.
    const hSkipped = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
    });
    contexts.push(hSkipped.env);

    await hSkipped.store.upsertCachedEventDocuments(
      [
        makeEventDoc({
          id: 'evt_fresher_rec',
          summary: 'Fresher Cached Series',
          etag: '"etag-newer"',
          recurring: true,
          recurrence: { frequency: 'weekly', interval: 1 },
        }),
      ],
      { now: '2026-12-20T13:00:00.000Z' },
    );

    const skippedOccRanges: { readonly start: string; readonly end: string }[] = [];
    hSkipped.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_work', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        skippedOccRanges.push({
          start: url.searchParams.get('start') ?? '',
          end: url.searchParams.get('end') ?? '',
        });
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_fresher_rec') {
        return jsonResponse(
          makeEventDoc({
            id: 'evt_fresher_rec',
            summary: 'Older Series Snapshot',
            etag: '"etag-older"',
            recurring: true,
            recurrence: { frequency: 'weekly', interval: 1 },
          }),
        );
      }
      if (url.pathname === '/api/v1/calendar/birthdays') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });

    const skippedSteps: string[] = [];
    const skippedRes = await hSkipped.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      targetEventIds: ['evt_fresher_rec'],
      onStep: (step) => {
        skippedSteps.push(step.kind);
      },
    });
    expect(skippedRes.status).toBe('completed');
    expect(skippedRes.eventsHydrated).toBe(0);
    expect(skippedRes.failedSteps).toEqual([]);
    expect(skippedRes.rangeStart).toBe('2025-12-20');
    expect(skippedRes.rangeEnd).toBe('2027-12-21');
    expect(skippedOccRanges).toEqual([
      { start: '2026-11-05', end: '2027-02-04' },
      { start: '2025-12-20', end: '2026-12-25' },
      { start: '2026-12-25', end: '2027-12-21' },
    ]);
    // Stale detail write did not overwrite fresher cached doc or emit a stale eventDetail step.
    expect(skippedSteps).not.toContain('eventDetail');
    expect((await hSkipped.store.readEventDetail('evt_fresher_rec'))?.etag).toBe('"etag-newer"');

    // 2. Failed write (SQLITE_BUSY on targeted detail) -> records failedSteps AND still widens.
    const hBusyDetail = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
    });
    contexts.push(hBusyDetail.env);
    hBusyDetail.setHandler((url) => {
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_work', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_busy_rec') {
        return jsonResponse(
          makeEventDoc({
            id: 'evt_busy_rec',
            recurring: true,
            recurrence: { frequency: 'weekly', interval: 1 },
          }),
        );
      }
      if (url.pathname === '/api/v1/calendar/birthdays') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    // Tx #1 = calendars, Tx #2 = initial short sweep, Tx #3 = evt_busy_rec detail -> fail Tx #3!
    hBusyDetail.env.sqlite.resetCounts();
    hBusyDetail.env.sqlite.failOnTransactionNumber(3, new Error('SQLITE_BUSY: database is locked'));
    const busyDetailRes = await hBusyDetail.store.prefetchBackground({
      timezone: 'UTC',
      budget: 'short',
      now: () => FIXED_NOW_MS,
      targetEventIds: ['evt_busy_rec'],
    });
    expect(busyDetailRes.status).toBe('failed');
    expect(busyDetailRes.eventsHydrated).toBe(0);
    expect(busyDetailRes.failedSteps).toEqual(['calendar:event:evt_busy_rec']);
    expect(busyDetailRes.rangeStart).toBe('2025-12-20');
    expect(busyDetailRes.rangeEnd).toBe('2027-12-21');
  });
});

describe('CalendarReadThroughStore — warmReminderPush (#1716)', () => {
  const contexts: StoreCoreTestContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  it('warmReminderPush warms the referenced event + specific occurrence detail FIRST before short near-window prefetch without widening recurring series to ±1y, emitting incremental onStep', async () => {
    const harness = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
      preferences: { calendar_timezone: 'Europe/London' },
    });
    contexts.push(harness.env);

    const occurrenceId = '2026-12-24T17:00:00Z';
    const occDoc = makeEventDoc({
      id: 'evt_standup',
      calendar_id: 'cal_work',
      summary: 'Weekly Standup (Dec 24)',
      start: '2026-12-24T17:00:00Z',
      end: '2026-12-24T17:30:00Z',
      recurring: true,
      recurrence: { frequency: 'weekly', interval: 1 },
      recurrence_id: occurrenceId,
      etag: '"occ-standup-1"',
    });
    const shortOcc = makeOccurrence({
      id: 'evt_standup',
      calendar_id: 'cal_work',
      summary: 'Weekly Standup (Dec 24)',
      start: '2026-12-24T17:00:00Z',
      end: '2026-12-24T17:30:00Z',
      recurring: true,
      recurrence_id: occurrenceId,
    });
    const bday: BirthdayOccurrence = {
      contact_id: 'cnt_grace',
      summary: 'Grace Hopper',
      date: '2026-12-09',
    };

    const occRanges: { readonly start: string; readonly end: string }[] = [];
    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_cal_001') {
        expect(url.searchParams.get('type')).toBe('calendar_reminder');
        return jsonResponse({
          type: 'calendar_reminder',
          event_type: 'calendar_reminder',
          id: 'evt_standup',
          reference: 'prf_cal_001',
          target_kind: 'calendar_event',
          target_id: 'evt_standup',
          occurrence: occurrenceId,
          title: 'Weekly Standup',
          body: 'Calendar reminder',
          url: `/calendar?view=agenda&event=evt_standup&occurrence=${encodeURIComponent(occurrenceId)}`,
          tag: `outpost-calendar-evt_standup-${occurrenceId}`,
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_standup') {
        expect(url.searchParams.get('recurrence_id')).toBe(occurrenceId);
        return jsonResponse(occDoc, { headers: { 'X-Outpost-Latest-Seq': '201' } });
      }
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse(
          { items: [makeCalendar({ id: 'cal_work', name: 'Work' })] },
          { headers: { 'X-Outpost-Latest-Seq': '202' } },
        );
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        occRanges.push({
          start: url.searchParams.get('start') ?? '',
          end: url.searchParams.get('end') ?? '',
        });
        return jsonResponse(
          { items: [shortOcc], incomplete: false, next_cursor: null },
          { headers: { 'X-Outpost-Latest-Seq': '203' } },
        );
      }
      if (url.pathname === '/api/v1/calendar/birthdays') {
        return jsonResponse(
          { items: [bday], next_cursor: null },
          { headers: { 'X-Outpost-Latest-Seq': '204' } },
        );
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });

    const stepOrder: string[] = [];
    let detailReadableOnStep = false;
    const res = await harness.store.warmReminderPush({
      reference: 'prf_cal_001',
      now: () => FIXED_NOW_MS,
      onStep: async (step) => {
        if (step.kind === 'eventDetail') {
          stepOrder.push(
            `eventDetail:${step.eventId}:${step.requestedRecurrenceId}:${step.latestSeq}`,
          );
          const cached = await harness.store.readEventDetail('evt_standup', {
            recurrenceId: occurrenceId,
          });
          detailReadableOnStep = cached?.summary === 'Weekly Standup (Dec 24)';
        } else if (step.kind === 'occurrences') {
          stepOrder.push(
            `occurrences:${step.rangeStart}..${step.rangeEnd}:inc=${String(step.incomplete)}:${step.latestSeq}`,
          );
        } else if (step.kind === 'birthdays') {
          stepOrder.push(`birthdays:${step.from}..${step.to}:${step.latestSeq}`);
        } else {
          stepOrder.push(`calendars:${step.latestSeq}`);
        }
      },
    });

    expect(res).toEqual({
      status: 'completed',
      timezone: 'Europe/London',
      reference: 'prf_cal_001',
      resolvedEventId: 'evt_standup',
      resolvedOccurrence: occurrenceId,
      notificationResolved: false,
      eventCached: true,
      calendarsCount: 1,
      occurrencesCached: 1,
      eventsHydrated: 1,
      birthdaysCount: 1,
      rangeStart: '2026-11-05',
      rangeEnd: '2027-02-04',
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    });
    expect(detailReadableOnStep).toBe(true);

    // Exact request order: push ref -> specific occurrence detail FIRST -> calendars -> short occurrences -> short birthdays
    expect(harness.fgRequests).toEqual([]);
    expect(harness.bgRequests).toEqual([
      '/api/v1/push/notifications/prf_cal_001?type=calendar_reminder',
      `/api/v1/calendar/events/evt_standup?recurrence_id=${encodeURIComponent(occurrenceId)}`,
      '/api/v1/calendars',
      '/api/v1/calendar/occurrences?start=2026-11-05&end=2027-02-04&timezone=Europe%2FLondon&limit=1000',
      '/api/v1/calendar/birthdays?from=2026-11-05&to=2027-02-03&limit=200',
    ]);
    // Strictly stayed inside short ±45d window despite `recurrence: { frequency: 'weekly' }`!
    expect(occRanges).toEqual([{ start: '2026-11-05', end: '2027-02-04' }]);
    expect(stepOrder).toEqual([
      `eventDetail:evt_standup:${occurrenceId}:201`,
      'calendars:202',
      'occurrences:2026-11-05..2027-02-04:inc=false:203',
      'birthdays:2026-11-05..2027-02-03:204',
    ]);

    expect(
      (await harness.store.readEventDetail('evt_standup', { recurrenceId: occurrenceId }))?.etag,
    ).toBe('"occ-standup-1"');
  });

  it('warmReminderPush handles invalid ref, 404/410 -> not_found, resolved notifications, detail 404 eviction, and legacy detail.id fallback', async () => {
    const harness = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(harness.env);

    // 1. Invalid reference returns not_found with zero HTTP requests.
    const invalidRes = await harness.store.warmReminderPush({ reference: 'bad/ref' });
    expect(invalidRes.status).toBe('not_found');
    expect(harness.bgRequests).toEqual([]);

    // 2. 404 & 410 on push reference still warms short window, then returns 'not_found'.
    for (const status of [404, 410] as const) {
      harness.bgRequests.length = 0;
      harness.setHandler((url) => {
        if (url.pathname.startsWith('/api/v1/push/notifications/')) {
          return jsonResponse({ code: 'not_found' }, { status });
        }
        if (url.pathname === '/api/v1/calendars') {
          return jsonResponse({ items: [makeCalendar({ id: 'cal_1', name: 'Work' })] });
        }
        if (url.pathname === '/api/v1/calendar/occurrences') {
          return jsonResponse({ items: [], incomplete: false, next_cursor: null });
        }
        return jsonResponse({ code: 'not_found' }, { status: 404 });
      });
      const res = await harness.store.warmReminderPush({
        reference: `prf_${status}`,
        timezone: 'UTC',
        now: () => FIXED_NOW_MS,
      });
      expect(res.status).toBe('not_found');
      expect(res.eventCached).toBe(false);
      expect(res.calendarsCount).toBe(1);
      expect(harness.bgRequests[0]).toBe(
        `/api/v1/push/notifications/prf_${status}?type=calendar_reminder`,
      );
      expect(harness.bgRequests[1]).toBe('/api/v1/calendars');
    }

    // 3. Resolved notification skips event detail fetch and warms short window cleanly.
    harness.bgRequests.length = 0;
    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_resolved') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'evt_done',
          target_kind: 'calendar_event',
          target_id: 'evt_done',
          occurrence: '2026-12-20T10:00:00Z',
          url: '/calendar/events/evt_done',
          resolved: true,
        });
      }
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      throw new Error(`Unexpected request for resolved push: ${url.pathname}`);
    });
    const resolvedRes = await harness.store.warmReminderPush({
      reference: 'prf_resolved',
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
    });
    expect(resolvedRes.status).toBe('completed');
    expect(resolvedRes.notificationResolved).toBe(true);
    expect(resolvedRes.resolvedEventId).toBe('evt_done');
    expect(resolvedRes.resolvedOccurrence).toBe('2026-12-20T10:00:00Z');
    expect(resolvedRes.eventCached).toBe(false);

    // 4. Event detail 404 atomically evicts cached event without marking failedSteps.
    await harness.store.upsertCachedEventDocuments([
      makeEventDoc({ id: 'evt_gone', summary: 'Deleted Event' }),
    ]);
    expect(await harness.store.readEventDetail('evt_gone')).not.toBeNull();
    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_gone') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: '',
          target_id: '',
          url: '/calendar/events/evt_gone',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_gone') {
        return jsonResponse({ code: 'not_found' }, { status: 404 });
      }
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    const goneRes = await harness.store.warmReminderPush({
      reference: 'prf_gone',
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
    });
    expect(goneRes.status).toBe('completed');
    expect(goneRes.resolvedEventId).toBe('evt_gone');
    expect(goneRes.eventCached).toBe(false);
    expect(goneRes.failedSteps).toEqual([]);
    expect(await harness.store.readEventDetail('evt_gone')).toBeNull();

    // 5. Legacy detail.id fallback (no url/target_kind) warms detail, while explicit non-calendar target_kind does NOT fall back.
    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_legacy') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'evt_legacy',
          occurrence: '2026-12-21T09:00:00Z',
          url: '',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_legacy') {
        return jsonResponse(
          makeEventDoc({ id: 'evt_legacy', recurrence_id: '2026-12-21T09:00:00Z' }),
        );
      }
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    const legacyRes = await harness.store.warmReminderPush({
      reference: 'prf_legacy',
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
    });
    expect(legacyRes.status).toBe('completed');
    expect(legacyRes.resolvedEventId).toBe('evt_legacy');
    expect(legacyRes.resolvedOccurrence).toBe('2026-12-21T09:00:00Z');
    expect(legacyRes.eventCached).toBe(true);

    // 6. Explicit non-calendar target_kind ('task') must NOT fall back to detail.id.
    harness.bgRequests.length = 0;
    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_non_cal') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'tsk_wrong_app',
          target_kind: 'task',
          target_id: 'tsk_wrong_app',
          url: '/calendar/events/evt_should_ignore',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      throw new Error(`Unexpected request for non-calendar target_kind: ${url.pathname}`);
    });
    const nonCalRes = await harness.store.warmReminderPush({
      reference: 'prf_non_cal',
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
    });
    expect(nonCalRes.status).toBe('completed');
    expect(nonCalRes.resolvedEventId).toBeNull();
    expect(nonCalRes.eventCached).toBe(false);
  });

  it('warmReminderPush handles 426 app_too_old, 401 unauthorized, foreground deferral, abort, disk-full, stale rebuild generation, and SQLITE_BUSY', async () => {
    // 1. 426 app_too_old on push reference & on a later step
    const h426 = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(h426.env);
    const tooOldEvents: AppTooOldDetails[] = [];
    h426.setHandler(() =>
      jsonResponse({ code: 'app_too_old', min_mobile_protocol_revision: 4 }, { status: 426 }),
    );
    const res426 = await h426.store.warmReminderPush({
      reference: 'prf_426',
      timezone: 'UTC',
      onAppTooOld: (d) => tooOldEvents.push(d),
    });
    expect(res426.status).toBe('app_too_old');
    expect(tooOldEvents).toEqual([{ minMobileProtocolRevision: 4 }]);

    const hLate426 = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hLate426.env);
    const lateTooOld: AppTooOldDetails[] = [];
    hLate426.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_late_426') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'evt_late',
          target_kind: 'calendar_event',
          target_id: 'evt_late',
          url: '/calendar/events/evt_late',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_late') {
        return jsonResponse(makeEventDoc({ id: 'evt_late' }));
      }
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse(
          { code: 'app_too_old', min_mobile_protocol_revision: 9 },
          { status: 426 },
        );
      }
      throw new Error(`Should not fetch after late 426: ${url.pathname}`);
    });
    const late426Res = await hLate426.store.warmReminderPush({
      reference: 'prf_late_426',
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
      onAppTooOld: (d) => lateTooOld.push(d),
    });
    expect(late426Res.status).toBe('app_too_old');
    expect(late426Res.eventCached).toBe(true);
    expect(lateTooOld).toEqual([{ minMobileProtocolRevision: 9 }]);

    // 2. 401 unauthorized on push reference
    const h401 = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(h401.env);
    h401.setHandler(() => jsonResponse({ code: 'unauthorized' }, { status: 401 }));
    const res401 = await h401.store.warmReminderPush({ reference: 'prf_401', timezone: 'UTC' });
    expect(res401.status).toBe('unauthorized');

    // 3. Foreground deferral before entry (0 HTTP) and mid-run right after event detail
    const hFg = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hFg.env);
    const resFgImmediate = await hFg.store.warmReminderPush({
      reference: 'prf_fg',
      shouldDeferForForeground: () => true,
    });
    expect(resFgImmediate.status).toBe('deferred_foreground');
    expect(hFg.bgRequests).toEqual([]);

    let fgActive = false;
    hFg.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_fg_mid') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'evt_fg',
          target_kind: 'calendar_event',
          target_id: 'evt_fg',
          url: '/calendar/events/evt_fg',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_fg') {
        return jsonResponse(makeEventDoc({ id: 'evt_fg', summary: 'Foreground Hot' }));
      }
      throw new Error(`Should not fetch after mid-run foreground deferral: ${url.pathname}`);
    });
    const resFgMid = await hFg.store.warmReminderPush({
      reference: 'prf_fg_mid',
      timezone: 'UTC',
      isForeground: () => fgActive,
      onStep: (s) => {
        if (s.kind === 'eventDetail') {
          fgActive = true;
        }
      },
    });
    expect(resFgMid.status).toBe('deferred_foreground');
    expect(resFgMid.eventCached).toBe(true);
    expect(resFgMid.calendarsCount).toBe(0);

    // 4. Mid-run abort right after event detail preserves eventCached=true and skips short prefetch
    const hAbort = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hAbort.env);
    const abortCtrl = new AbortController();
    hAbort.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_abort') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'evt_hot',
          target_kind: 'calendar_event',
          target_id: 'evt_hot',
          url: '/calendar/events/evt_hot',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_hot') {
        return jsonResponse(makeEventDoc({ id: 'evt_hot', summary: 'Hot Event' }));
      }
      throw new Error(`Should not fetch after abort: ${url.pathname}`);
    });
    const resAbort = await hAbort.store.warmReminderPush({
      reference: 'prf_abort',
      timezone: 'UTC',
      signal: abortCtrl.signal,
      onStep: (s) => {
        if (s.kind === 'eventDetail') {
          abortCtrl.abort();
        }
      },
    });
    expect(resAbort.status).toBe('aborted');
    expect(resAbort.aborted).toBe(true);
    expect(resAbort.eventCached).toBe(true);
    expect(resAbort.calendarsCount).toBe(0);
    expect((await hAbort.store.readEventDetail('evt_hot'))?.summary).toBe('Hot Event');

    // 5. Disk-full during reminded event detail write halts immediately
    const hDisk = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hDisk.env);
    const perRunGuard = createDiskFullGuard();
    hDisk.env.sqlite.failNextTransaction(
      Object.assign(new Error('SQLITE_FULL: database or disk is full'), { code: 'SQLITE_FULL' }),
    );
    hDisk.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_full') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'evt_full',
          target_kind: 'calendar_event',
          target_id: 'evt_full',
          url: '/calendar/events/evt_full',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_full') {
        return jsonResponse(makeEventDoc({ id: 'evt_full' }));
      }
      throw new Error(`Should not fetch after disk_full: ${url.pathname}`);
    });
    const resDisk = await hDisk.store.warmReminderPush({
      reference: 'prf_full',
      timezone: 'UTC',
      diskFullGuard: perRunGuard,
    });
    expect(resDisk.status).toBe('disk_full');
    expect(resDisk.stoppedOnDiskFull).toBe(true);
    expect(resDisk.eventCached).toBe(false);
    expect(perRunGuard.isDiskFull()).toBe(true);

    // 6. Stale rebuild generation during event detail fetch discards pre-rebuild write
    const hRebuild = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hRebuild.env);
    const detailEntered = createDeferred<void>();
    const releaseDetail = createDeferred<void>();
    hRebuild.setHandler(async (url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_rebuild') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'evt_rebuild',
          target_kind: 'calendar_event',
          target_id: 'evt_rebuild',
          url: '/calendar/events/evt_rebuild',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_rebuild') {
        detailEntered.resolve();
        await releaseDetail.promise;
        return jsonResponse(makeEventDoc({ id: 'evt_rebuild', summary: 'Pre-rebuild' }));
      }
      throw new Error(`Should not fetch after rebuild: ${url.pathname}`);
    });
    const rebuildSteps: string[] = [];
    const rebuildPromise = hRebuild.store.warmReminderPush({
      reference: 'prf_rebuild',
      timezone: 'UTC',
      onStep: (s) => {
        rebuildSteps.push(s.kind);
      },
    });
    await detailEntered.promise;
    await hRebuild.env.cache.rebuild();
    releaseDetail.resolve();
    const resRebuild = await rebuildPromise;
    expect(resRebuild.status).toBe('stale_generation');
    expect(resRebuild.eventCached).toBe(false);
    expect(rebuildSteps).toEqual([]);
    expect(await hRebuild.store.readEventDetail('evt_rebuild')).toBeNull();

    // 7. SQLITE_BUSY on event detail write marks failedSteps without emitting bogus eventDetail onStep
    const hBusy = await createPrefetchHarness({ capabilities: ['calendar'] });
    contexts.push(hBusy.env);
    hBusy.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_busy') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'evt_busy',
          target_kind: 'calendar_event',
          target_id: 'evt_busy',
          url: '/calendar/events/evt_busy',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_busy') {
        return jsonResponse(makeEventDoc({ id: 'evt_busy' }));
      }
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_1', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({ items: [], incomplete: false, next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    hBusy.env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
    const busySteps: string[] = [];
    const resBusy = await hBusy.store.warmReminderPush({
      reference: 'prf_busy',
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
      onStep: (s) => {
        busySteps.push(s.kind);
      },
    });
    expect(resBusy.status).toBe('failed');
    expect(resBusy.eventCached).toBe(false);
    expect(resBusy.calendarsCount).toBe(1);
    expect(resBusy.failedSteps).toEqual(['calendar:event:evt_busy']);
    expect(busySteps).toEqual(['calendars', 'occurrences']);

    // 8. Non-disk-full error thrown by onStep on eventDetail & occurrences does not reject
    //    warmReminderPush and still finishes short near-window prefetch & Birthdays.
    const hStepErr = await createPrefetchHarness({
      capabilities: ['calendar', 'calendar_occurrence_batch'],
    });
    contexts.push(hStepErr.env);
    hStepErr.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_step_err') {
        return jsonResponse({
          type: 'calendar_reminder',
          id: 'evt_step_err',
          target_kind: 'calendar_event',
          target_id: 'evt_step_err',
          url: '/calendar/events/evt_step_err',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/calendar/events/evt_step_err') {
        return jsonResponse(makeEventDoc({ id: 'evt_step_err', summary: 'Step Error Event' }));
      }
      if (url.pathname === '/api/v1/calendars') {
        return jsonResponse({ items: [makeCalendar({ id: 'cal_work', name: 'Work' })] });
      }
      if (url.pathname === '/api/v1/calendar/occurrences') {
        return jsonResponse({
          items: [
            makeOccurrence({
              id: 'evt_step_err',
              start: '2026-12-22T10:00:00Z',
              end: '2026-12-22T11:00:00Z',
            }),
          ],
          incomplete: false,
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/calendar/birthdays') {
        return jsonResponse({
          items: [{ contact_id: 'cnt_b', summary: 'Grace', date: '2026-12-24' }],
          next_cursor: null,
        });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    const pushStepErrKinds: string[] = [];
    const resStepErr = await hStepErr.store.warmReminderPush({
      reference: 'prf_step_err',
      timezone: 'UTC',
      now: () => FIXED_NOW_MS,
      onStep: (step) => {
        pushStepErrKinds.push(step.kind);
        if (step.kind === 'eventDetail' || step.kind === 'occurrences') {
          throw new Error(`SQLITE_BUSY: snapshot write failed on ${step.kind}`);
        }
      },
    });
    expect(resStepErr.status).toBe('failed');
    expect(resStepErr.stoppedOnDiskFull).toBe(false);
    expect(resStepErr.eventCached).toBe(true);
    expect(resStepErr.calendarsCount).toBe(1);
    expect(resStepErr.occurrencesCached).toBe(1);
    expect(resStepErr.birthdaysCount).toBe(1);
    expect(resStepErr.failedSteps).toEqual(['onStep:eventDetail', 'onStep:occurrences']);
    expect(pushStepErrKinds).toEqual(['eventDetail', 'calendars', 'occurrences', 'birthdays']);
  });
});
