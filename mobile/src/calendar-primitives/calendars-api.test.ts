/** @jest-environment node */
import { LATEST_SEQ_HEADER, type OutpostApiClient } from '@outpost/api-client';

import { compareCalendars, fetchCalendarsPages } from './calendars-api';
import type { CalendarResource } from './types';

function makeCalendar(overrides: Partial<CalendarResource> = {}): CalendarResource {
  return {
    id: 'cal_personal',
    name: 'Personal',
    slug: 'personal',
    color: '#3b82f6',
    hidden: false,
    dav_exposed: true,
    read_only: false,
    order: 0,
    etag: '"cal-1"',
    ...overrides,
  };
}

function makeResponse(status: number, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
  } as unknown as Response;
}

describe('calendar-primitives/calendars-api', () => {
  it('sorts Calendars by display order, then name, then id', () => {
    const items = [
      makeCalendar({ id: 'cal_z', name: 'Work', order: 1 }),
      makeCalendar({ id: 'cal_a', name: 'Work', order: 1 }),
      makeCalendar({ id: 'cal_b', name: 'Alpha', order: 1 }),
      makeCalendar({ id: 'cal_first', name: 'Zeta', order: 0 }),
    ];

    expect([...items].sort(compareCalendars).map((c) => c.id)).toEqual([
      'cal_first',
      'cal_b',
      'cal_a',
      'cal_z',
    ]);
  });

  it('paginates /api/v1/calendars, forwards AbortSignal, sorts items, and tracks minimum latestSeq', async () => {
    const controller = new AbortController();
    const getMock = jest
      .fn()
      .mockResolvedValueOnce({
        data: {
          items: [
            makeCalendar({ id: 'cal_late', name: 'Zeta', order: 3 }),
            makeCalendar({ id: 'cal_tie_b', name: 'Shared', order: 1 }),
          ],
          next_cursor: 'cur-2',
        },
        response: makeResponse(200, { [LATEST_SEQ_HEADER]: '42' }),
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            makeCalendar({ id: 'cal_tie_a', name: 'Shared', order: 1 }),
            makeCalendar({ id: 'cal_early', name: 'Home', order: 0 }),
          ],
          next_cursor: null,
        },
        response: makeResponse(200, { [LATEST_SEQ_HEADER]: '39' }),
      });

    const apiClient = { GET: getMock } as unknown as OutpostApiClient;
    const result = await fetchCalendarsPages(apiClient, { signal: controller.signal });

    expect(getMock).toHaveBeenCalledTimes(2);
    expect(getMock).toHaveBeenNthCalledWith(1, '/api/v1/calendars', {
      signal: controller.signal,
      params: { query: { after: undefined } },
    });
    expect(getMock).toHaveBeenNthCalledWith(2, '/api/v1/calendars', {
      signal: controller.signal,
      params: { query: { after: 'cur-2' } },
    });
    expect(result.items.map((c) => c.id)).toEqual([
      'cal_early',
      'cal_tie_a',
      'cal_tie_b',
      'cal_late',
    ]);
    expect(result.latestSeq).toBe('39');
  });

  it('returns latestSeq null when response headers omit X-Outpost-Latest-Seq and throws on API errors', async () => {
    const okClient = {
      GET: jest.fn().mockResolvedValueOnce({
        data: { items: [], next_cursor: null },
        response: makeResponse(200),
      }),
    } as unknown as OutpostApiClient;

    await expect(fetchCalendarsPages(okClient)).resolves.toEqual({
      items: [],
      latestSeq: null,
    });

    const errClient = {
      GET: jest.fn().mockResolvedValueOnce({
        data: undefined,
        error: { status: 500, title: 'Internal Server Error' },
        response: makeResponse(500),
      }),
    } as unknown as OutpostApiClient;

    await expect(fetchCalendarsPages(errClient)).rejects.toThrow();
  });
});
