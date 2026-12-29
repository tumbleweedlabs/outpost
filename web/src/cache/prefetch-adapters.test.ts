import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import {
  calendarOccurrenceOverlapsRange,
  findCoveringCalendarBirthdays,
  findCoveringCalendarOccurrences,
  findCoveringCalendarTasks,
} from './calendar-range';
import { createUserCacheStore } from './idb-store';
import {
  CALENDAR_OCCURRENCE_BATCH_CAPABILITY,
  CALENDAR_OCCURRENCE_BATCH_LIMIT,
  calendarBirthdaysQueryKey,
  calendarOccurrencesQueryKey,
  calendarsListQueryKey,
  calendarTasksQueryKey,
  computeCalendarWarmWindow,
  createCalendarWarmupTasks,
} from './prefetch-calendar';
import {
  contactCardQueryKey,
  contactsBooksQueryKey,
  contactsGroupsQueryKey,
  contactsIndexQueryKey,
  contactsWindowQueryKey,
  createContactsWarmupTasks,
} from './prefetch-contacts';
import {
  createDriveWarmupTasks,
  DRIVE_PREWARM_THUMBNAIL_LIMIT,
  DRIVE_RECURSIVE_CAPABILITY,
  driveFolderTreeBranchQueryKey,
  driveRecentListingQueryKey,
  driveRootListingQueryKey,
  driveStarredListingQueryKey,
  driveTagsCountQueryKey,
  driveThumbnailQueryKey,
} from './prefetch-drive';
import {
  createMailWarmupTasks,
  MAIL_HTML_INLINE_CID_CAPABILITY,
  MAIL_PREWARM_CONVERSATIONS_LIMIT,
  mailAccountsQueryKey,
  mailConversationDetailQueryKey,
  mailConversationsQueryKey,
  mailFoldersQueryKey,
  mailMessageDetailQueryKey,
  mailMessageHTMLQueryKey,
  mailViewConversationsQueryKey,
  mailViewsListQueryKey,
  prefetchAdjacentMailRows,
} from './prefetch-mail';
import {
  createNotesWarmupTasks,
  NOTES_BATCH_CAPABILITY,
  NOTES_PREWARM_BODY_LIMIT,
  notesDocumentQueryKey,
  notesFoldersQueryKey,
  notesScratchpadQueryKey,
  notesSubfoldersQueryKey,
  notesTagsCountQueryKey,
} from './prefetch-notes';
import {
  createTasksWarmupTasks,
  tasksArchivePagedQueryKey,
  tasksColumnsQueryKey,
  tasksCountsQueryKey,
  tasksDetailQueryKey,
  tasksListQueryKey,
  tasksTagsQueryKey,
} from './prefetch-tasks';
import { createFakeIndexedDB } from './test-idb';
import type { UserCacheStore } from './types';
import {
  createWarmupScheduler,
  type CapabilitiesData,
  type CoreWarmupApp,
  type IdleWindowLike,
  type PreferencesData,
  type WarmupTask,
} from './warmup';

function jsonOK<T>(data: T, headers?: Record<string, string>) {
  return {
    data,
    error: undefined,
    response: new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
    }),
  };
}

function createImmediateWindow(): IdleWindowLike {
  return {
    requestAnimationFrame(cb) {
      queueMicrotask(() => cb(16));
      return 1;
    },
    cancelAnimationFrame() {},
    requestIdleCallback(cb) {
      queueMicrotask(() => cb({ didTimeout: false, timeRemaining: () => 50 }));
      return 1;
    },
    cancelIdleCallback() {},
    setTimeout(cb: () => void) {
      queueMicrotask(cb);
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout() {},
  };
}

async function runTasksToCompletion(options: {
  readonly userID: string;
  readonly queryClient: QueryClient;
  readonly store: UserCacheStore;
  readonly activeApp: CoreWarmupApp;
  readonly tasks: readonly WarmupTask[];
  readonly capabilities?: readonly string[];
  readonly preferences?: Partial<PreferencesData>;
  readonly saveData?: boolean;
}) {
  const caps = {
    features: { mail: true, calendar: true, contacts: true, drive: true },
    capabilities: [...(options.capabilities ?? [])],
  } as unknown as CapabilitiesData;
  const prefs = {
    calendar_timezone: 'UTC',
    calendar_birthdays_enabled: true,
    calendar_birthdays_visible: true,
    mail_conversation_grouping: true,
    show_hidden_files: false,
    notes_sort: 'modified',
    ...(options.preferences ?? {}),
  } as PreferencesData;

  const scheduler = createWarmupScheduler({
    userID: options.userID,
    queryClient: options.queryClient,
    activeApp: options.activeApp,
    getStore: () => options.store,
    getCapabilities: () => caps,
    getPreferences: () => prefs,
    window: createImmediateWindow(),
    navigator: { connection: { saveData: options.saveData ?? false, effectiveType: '4g' } },
    initialTasks: options.tasks,
  });
  scheduler.start();
  await scheduler.whenIdle();
  scheduler.stop();
}

describe('Zero-Wait prefetch adapters across all 6 Apps', () => {
  let getSpy: ReturnType<typeof vi.spyOn>;
  let postSpy: ReturnType<typeof vi.spyOn>;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  const stores: UserCacheStore[] = [];

  async function openStore(userID: string): Promise<UserCacheStore> {
    const store = createUserCacheStore({ userID, indexedDB: createFakeIndexedDB().factory });
    await store.open();
    stores.push(store);
    return store;
  }

  beforeEach(() => {
    getSpy = vi.spyOn(apiClient, 'GET');
    postSpy = vi.spyOn(apiClient, 'POST');
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    getSpy.mockRestore();
    postSpy.mockRestore();
    fetchSpy.mockRestore();
    while (stores.length > 0) stores.pop()?.close();
  });

  it('Email: warms visible Mail Views, primary folders p1, top 50 recent/unread conversations + safe HTML with inline_cid=true, and adjacent j/k rows', async () => {
    const userID = 'usr_mail';
    const qc = new QueryClient();
    const store = await openStore(userID);

    const htmlCalls: Array<{ id: string; query: Record<string, unknown> }> = [];
    const convCalls: string[] = [];

    // 60 conversations total: 5 unread (older) + 55 read (newer) -> unread must be prioritized within top 50!
    const allInboxesConvs = Array.from({ length: 60 }, (_, idx) => ({
      id: `thr_${String(idx).padStart(3, '0')}`,
      subject: `Subject ${idx}`,
      snippet: `Snippet ${idx}`,
      participants: [{ name: `Sender ${idx}`, address: `sender${idx}@example.com` }],
      unread_count: idx >= 55 ? 1 : 0,
      latest_at: new Date(Date.UTC(2026, 11, 24, 12, 0, 0) - idx * 60_000).toISOString(),
    }));

    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> } },
    ) => {
      if (path === '/api/v1/mail/accounts') {
        return jsonOK({
          items: [{ id: 'acc_1', name: 'Work', email: 'me@example.com' }],
          next_cursor: null,
        });
      }
      if (path === '/api/v1/mail/folders') {
        return jsonOK({
          items: [
            {
              id: 'fld_inbox',
              account_id: 'acc_1',
              name: 'Inbox',
              role: 'inbox',
              selectable: true,
            },
            { id: 'fld_sent', account_id: 'acc_1', name: 'Sent', role: 'sent', selectable: true },
            {
              id: 'fld_archive',
              account_id: 'acc_1',
              name: 'Archive',
              role: 'archive',
              selectable: true,
            },
            { id: 'fld_custom', account_id: 'acc_1', name: 'Custom', role: '', selectable: true },
          ],
        });
      }
      if (path === '/api/v1/mail/views') {
        return jsonOK({
          items: [
            { id: 'vip', kind: 'builtin', name: 'VIP', hidden: false },
            { id: 'newsletters', kind: 'builtin', name: 'Newsletters', hidden: false },
            { id: 'purchases', kind: 'builtin', name: 'Purchases', hidden: true },
          ],
        });
      }
      if (path === '/api/v1/mail/vips') {
        return jsonOK({ items: [] });
      }
      if (path === '/api/v1/mail/views/{id}/conversations') {
        return jsonOK({ items: [], next_cursor: null });
      }
      if (path === '/api/v1/mail/conversations') {
        const view = init?.params?.query?.view;
        return jsonOK({ items: view === 'all_inboxes' ? allInboxesConvs : [], next_cursor: null });
      }
      if (path === '/api/v1/mail/conversations/{id}') {
        const id = init?.params?.path?.id ?? '';
        convCalls.push(id);
        return jsonOK({
          id,
          subject: `Subject ${id}`,
          messages: [{ id: `msg_${id}`, has_html: true, is_read: false, text_body: 'Hello' }],
        });
      }
      if (path === '/api/v1/mail/messages/{id}') {
        const id = init?.params?.path?.id ?? '';
        return jsonOK({
          id,
          subject: `Subject ${id}`,
          has_html: true,
          is_read: false,
          text_body: 'Hello',
        });
      }
      if (path === '/api/v1/mail/messages/{id}/html') {
        const id = init?.params?.path?.id ?? '';
        htmlCalls.push({ id, query: (init?.params?.query ?? {}) as Record<string, unknown> });
        return jsonOK({
          id,
          html: '<p>Safe HTML</p>',
          inline_images: [],
          remote_content_blocked: true,
          remote_images_loaded: false,
          remote_image_count: 0,
          content_security_policy: "default-src 'none'",
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    await runTasksToCompletion({
      userID,
      queryClient: qc,
      store,
      activeApp: 'mail',
      tasks: createMailWarmupTasks(),
      capabilities: [MAIL_HTML_INLINE_CID_CAPABILITY],
    });

    expect(qc.getQueryData(mailAccountsQueryKey(userID))).toHaveLength(1);
    expect(qc.getQueryData(mailFoldersQueryKey(userID))).toHaveLength(4);
    expect(qc.getQueryData(mailViewsListQueryKey(userID))).toHaveLength(3);
    // Visible views warmed; hidden view ('purchases') skipped.
    expect(qc.getQueryData(mailViewConversationsQueryKey(userID, 'vip'))).toBeDefined();
    expect(qc.getQueryData(mailViewConversationsQueryKey(userID, 'newsletters'))).toBeDefined();
    expect(qc.getQueryData(mailViewConversationsQueryKey(userID, 'purchases'))).toBeUndefined();
    // Primary folders warmed; custom non-primary folder skipped.
    expect(qc.getQueryData(mailConversationsQueryKey(userID, '', 'all_inboxes'))).toBeDefined();
    expect(qc.getQueryData(mailConversationsQueryKey(userID, 'fld_inbox', ''))).toBeDefined();
    expect(qc.getQueryData(mailConversationsQueryKey(userID, 'fld_sent', ''))).toBeDefined();
    expect(qc.getQueryData(mailConversationsQueryKey(userID, 'fld_archive', ''))).toBeDefined();
    expect(qc.getQueryData(mailConversationsQueryKey(userID, 'fld_custom', ''))).toBeUndefined();

    // Strictly top 50 conversations warmed: top 25 most-recent reserved (thr_000..thr_024)
    // + the 5 unread ones (thr_055..thr_059) + next 20 most-recent (thr_025..thr_044).
    expect(convCalls).toHaveLength(MAIL_PREWARM_CONVERSATIONS_LIMIT);
    expect(convCalls).toContain('thr_000');
    expect(convCalls).toContain('thr_024');
    expect(convCalls).toContain('thr_059');
    expect(convCalls).toContain('thr_055');
    expect(convCalls).not.toContain('thr_054');

    // Safe HTML requested with load_remote=false & inline_cid=true when capability advertised.
    expect(htmlCalls).toHaveLength(MAIL_PREWARM_CONVERSATIONS_LIMIT);
    for (const call of htmlCalls) {
      expect(call.query).toEqual({ load_remote: false, inline_cid: true });
    }
    expect(qc.getQueryData(mailMessageDetailQueryKey(userID, 'msg_thr_059'))).toBeDefined();
    expect(qc.getQueryData(mailMessageHTMLQueryKey(userID, 'msg_thr_059', false))).toBeDefined();

    // IDB structured records populated for local search.
    const stored = await store.listRecords('mail', 'mail_conversation');
    expect(stored.length).toBeGreaterThanOrEqual(MAIL_PREWARM_CONVERSATIONS_LIMIT);

    // hasFreshCachedQuery treats an active in-flight non-invalidated fetch as already running
    // so warm-up never duplicates an active App's frame-1 fetch (e.g. Drive root open).
    let releaseInFlight!: () => void;
    const inFlightDone = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    const inFlightKey = driveRootListingQueryKey(userID, false);
    const inFlightFetch = qc.fetchQuery({
      queryKey: inFlightKey,
      queryFn: async () => {
        await inFlightDone;
        return {
          pages: [{ items: [], breadcrumbs: [], has_more: false, next_cursor: null }],
          pageParams: [undefined],
        };
      },
    });
    const inFlightQuery = qc.getQueryCache().find({ queryKey: inFlightKey, exact: true });
    expect(inFlightQuery?.state.fetchStatus).toBe('fetching');
    const driveRootTask = createDriveWarmupTasks().find((t) => t.id === 'drive:root')!;
    const callsBefore = getSpy.mock.calls.length;
    await runTasksToCompletion({
      userID,
      queryClient: qc,
      store,
      activeApp: 'drive',
      tasks: [driveRootTask],
    });
    expect(getSpy.mock.calls.length).toBe(callsBefore);
    releaseInFlight();
    await inFlightFetch;

    // Adjacent-row (j/k neighbor) prefetch on selection (skipping drafts).
    convCalls.length = 0;
    htmlCalls.length = 0;
    const adjCtrl = new AbortController();
    await prefetchAdjacentMailRows({
      userID,
      queryClient: qc,
      visibleRowIDs: ['thr_prev', 'thr_sel', 'drf_skip', 'thr_after'],
      selectedID: 'thr_sel',
      includeTrash: false,
      supportsInlineCid: false,
      signal: adjCtrl.signal,
    });
    // Index + 1 is a draft ('drf_skip' -> skipped), index - 1 is 'thr_prev' -> prefetched without inline_cid.
    expect(convCalls).toEqual(['thr_prev']);
    expect(htmlCalls).toEqual([{ id: 'msg_thr_prev', query: { load_remote: false } }]);
    expect(
      qc.getQueryData(mailConversationDetailQueryKey(userID, 'thr_prev', false)),
    ).toBeDefined();
    expect(qc.getQueryData(mailMessageDetailQueryKey(userID, 'msg_thr_prev'))).toBeDefined();
  });

  it('Calendar: warms Calendars list, ±6m occurrences (370-day batch when supported, 90-day chunks fallback), Birthdays, and slices sub-ranges cleanly', async () => {
    const userID = 'usr_cal';
    const fixedNow = new Date(Date.UTC(2026, 5, 15, 12, 0, 0)); // 2026-06-15
    const win = computeCalendarWarmWindow('UTC', fixedNow);

    // 1. With calendar_occurrence_batch capability: single 365-day window with limit=1000.
    const qcBatch = new QueryClient();
    const storeBatch = await openStore(userID);
    const occParams: Array<Record<string, unknown>> = [];

    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { query?: Record<string, unknown> } },
    ) => {
      if (path === '/api/v1/calendars') {
        return jsonOK({
          items: [
            { id: 'cal_2', name: 'Work', order: 2 },
            { id: 'cal_1', name: 'Personal', order: 1 },
          ],
          next_cursor: null,
        });
      }
      if (path === '/api/v1/calendar/occurrences') {
        occParams.push((init?.params?.query ?? {}) as Record<string, unknown>);
        return jsonOK({
          items: [
            {
              id: 'ev_allday',
              summary: 'Holiday',
              start: '2026-06-16',
              end: '2026-06-17',
              calendar_id: 'cal_1',
              etag: 'e1',
              editable_start: true,
              recurring: false,
            },
            {
              id: 'ev_mid',
              summary: 'Midnight Ping',
              start: '2026-06-17T00:00:00Z',
              end: '2026-06-17T00:00:00Z',
              calendar_id: 'cal_1',
              etag: 'e2',
              editable_start: true,
              recurring: false,
            },
            {
              id: 'ev_far',
              summary: 'August Sync',
              start: '2026-08-10T15:00:00Z',
              end: '2026-08-10T16:00:00Z',
              calendar_id: 'cal_2',
              etag: 'e3',
              editable_start: true,
              recurring: false,
            },
          ],
          incomplete: false,
          next_cursor: null,
        });
      }
      if (path === '/api/v1/calendar/birthdays') {
        return jsonOK({
          items: [
            { contact_id: 'c1', display_name: 'Ada', date: '2026-06-18' },
            { contact_id: 'c2', display_name: 'Grace', date: '2026-09-01' },
          ],
          next_cursor: null,
        });
      }
      if (path === '/api/v1/tasks') {
        return jsonOK({
          items: [
            { id: 'tsk_jun', title: 'June deadline', due_date: '2026-06-18' },
            { id: 'tsk_sep', title: 'Sept deadline', due_date: '2026-09-01' },
          ],
          has_more: false,
          next_cursor: null,
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    await runTasksToCompletion({
      userID,
      queryClient: qcBatch,
      store: storeBatch,
      activeApp: 'calendar',
      tasks: createCalendarWarmupTasks(() => fixedNow),
      capabilities: [CALENDAR_OCCURRENCE_BATCH_CAPABILITY],
    });

    const calendars = qcBatch.getQueryData<Array<{ id: string }>>(calendarsListQueryKey(userID));
    expect(calendars?.map((c) => c.id)).toEqual(['cal_1', 'cal_2']);
    expect(occParams).toEqual([
      { start: win.start, end: win.end, timezone: 'UTC', limit: CALENDAR_OCCURRENCE_BATCH_LIMIT },
    ]);
    expect(
      qcBatch.getQueryData(calendarOccurrencesQueryKey(userID, win.start, win.end, 'UTC')),
    ).toBeDefined();
    expect(
      qcBatch.getQueryData(calendarBirthdaysQueryKey(userID, win.start, win.birthdayTo)),
    ).toHaveLength(2);

    // Covering-range slices for a week inside ±6 months resolve with 0 HTTP requests.
    const weekSlice = findCoveringCalendarOccurrences(
      qcBatch,
      userID,
      '2026-06-14',
      '2026-06-21',
      'UTC',
    );
    expect(weekSlice?.data.items.map((e) => e.id)).toEqual(['ev_allday', 'ev_mid']);
    expect(
      calendarOccurrenceOverlapsRange(
        { start: '2026-06-17T00:00:00Z', end: '2026-06-17T00:00:00Z' },
        '2026-06-16',
        '2026-06-17',
        'UTC',
      ),
    ).toBe(false);
    expect(
      calendarOccurrenceOverlapsRange(
        { start: '2026-06-17T00:00:00Z', end: '2026-06-17T00:00:00Z' },
        '2026-06-17',
        '2026-06-18',
        'UTC',
      ),
    ).toBe(true);

    const bdaySlice = findCoveringCalendarBirthdays(qcBatch, userID, '2026-06-14', '2026-06-20');
    expect(bdaySlice?.data.map((b) => b.contact_id)).toEqual(['c1']);

    expect(
      qcBatch.getQueryData(calendarTasksQueryKey(userID, win.start, win.end, 'UTC')),
    ).toHaveLength(2);
    const taskSlice = findCoveringCalendarTasks(qcBatch, userID, '2026-06-14', '2026-06-20', 'UTC');
    expect(taskSlice?.data.map((t) => t.id)).toEqual(['tsk_jun']);

    // Once invalidated by SSE, covering lookup refuses to serve stale data.
    await qcBatch.invalidateQueries({
      queryKey: ['calendar', userID, 'occurrences'],
      refetchType: 'none',
    });
    expect(
      findCoveringCalendarOccurrences(qcBatch, userID, '2026-06-14', '2026-06-21', 'UTC'),
    ).toBeUndefined();

    // 2. Without calendar_occurrence_batch capability: falls back cleanly to 90-day chunks.
    const qcFallback = new QueryClient();
    const storeFallback = await openStore('usr_cal_old');
    occParams.length = 0;

    await runTasksToCompletion({
      userID: 'usr_cal_old',
      queryClient: qcFallback,
      store: storeFallback,
      activeApp: 'calendar',
      tasks: createCalendarWarmupTasks(() => fixedNow),
      capabilities: [],
    });
    expect(occParams.length).toBeGreaterThanOrEqual(4);
    expect(occParams.every((p) => p.limit === undefined)).toBe(true);
  });

  it('Contacts: warms full directory (Address Books, Contact Groups, index, full paginated list, and Contact records)', async () => {
    const userID = 'usr_contacts';
    const qc = new QueryClient();
    const store = await openStore(userID);

    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> } },
    ) => {
      if (path === '/api/v1/address-books') {
        return jsonOK({
          items: [{ id: 'book_1', name: 'Personal', writable: true }],
          next_cursor: null,
        });
      }
      if (path === '/api/v1/address-books/{id}/groups') {
        return jsonOK({
          items: [{ id: 'grp_1', name: 'Team', member_count: 2 }],
          next_cursor: null,
        });
      }
      if (path === '/api/v1/address-books/{id}/contacts/index') {
        return jsonOK({
          total_count: 2,
          sections: [{ letter: 'A', offset: 0, count: 2, start_cursor: 'cur_0' }],
        });
      }
      if (path === '/api/v1/address-books/{id}/contacts') {
        const cursor = init?.params?.query?.cursor;
        if (!cursor) {
          return jsonOK({
            items: [
              {
                id: 'cnt_1',
                address_book_id: 'book_1',
                first_name: 'Ada',
                last_name: 'Lovelace',
                email: 'ada@example.com',
                organization: 'Engine',
                etag: 'e1',
              },
            ],
            next_cursor: 'p2',
            has_more: true,
          });
        }
        return jsonOK({
          items: [
            {
              id: 'cnt_2',
              address_book_id: 'book_1',
              first_name: 'Alan',
              last_name: 'Turing',
              email: 'alan@example.com',
              organization: 'Bletchley',
              etag: 'e2',
            },
          ],
          next_cursor: null,
          has_more: false,
        });
      }
      if (path === '/api/v1/contacts/{id}') {
        const id = init?.params?.path?.id ?? '';
        return jsonOK(
          {
            id,
            address_book_id: 'book_1',
            first_name: id === 'cnt_1' ? 'Ada' : 'Alan',
            last_name: 'Detail',
            details: [{ kind: 'EMAIL', value: `${id}@example.com` }],
          },
          { ETag: `"etag-${id}"` },
        );
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    await runTasksToCompletion({
      userID,
      queryClient: qc,
      store,
      activeApp: 'contacts',
      tasks: createContactsWarmupTasks(),
    });

    expect(qc.getQueryData(contactsBooksQueryKey(userID))).toBeDefined();
    expect(qc.getQueryData(contactsGroupsQueryKey(userID, 'book_1'))).toBeDefined();
    expect(qc.getQueryData(contactsIndexQueryKey(userID, 'book_1'))).toBeDefined();
    const windowData = qc.getQueryData<InfiniteData<{ items: Array<{ id: string }> }>>(
      contactsWindowQueryKey(userID, 'book_1'),
    );
    expect(windowData?.pages.flatMap((p) => p.items).map((c) => c.id)).toEqual(['cnt_1', 'cnt_2']);
    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_1'))).toBeDefined();
    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_2'))).toBeDefined();
    expect((await store.listRecords('contacts', 'contact')).length).toBe(2);
  });

  it('Tasks: warms full active Board (+ List mirror), Stages, Today, Upcoming, counts, Tags, and Archive page 1', async () => {
    const userID = 'usr_tasks';
    const qc = new QueryClient();
    const store = await openStore(userID);

    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { query?: Record<string, unknown> } },
    ) => {
      if (path === '/api/v1/tasks/columns') {
        return jsonOK({ items: [{ id: 'col_1', name: 'To do', order: 0, etag: 'c1' }] });
      }
      if (path === '/api/v1/tasks/counts') {
        return jsonOK({ today: 1, upcoming: 2, inbox: 1, active: 2 });
      }
      if (path === '/api/v1/tasks/tags') {
        return jsonOK({ items: [{ tag: 'work', count: 2 }] });
      }
      if (path === '/api/v1/tasks') {
        const view = init?.params?.query?.view;
        const after = init?.params?.query?.after;
        if (view === 'board' && !after) {
          return jsonOK({
            items: [{ id: 'tsk_1', title: 'First task', tags: ['work'] }],
            has_more: true,
            next_cursor: 'c2',
          });
        }
        if (view === 'board' && after === 'c2') {
          return jsonOK({
            items: [{ id: 'tsk_2', title: 'Second task', tags: [] }],
            has_more: false,
            next_cursor: null,
          });
        }
        if (view === 'today') {
          return jsonOK({
            items: [{ id: 'tsk_1', title: 'First task' }],
            has_more: false,
            next_cursor: null,
          });
        }
        if (view === 'upcoming') {
          return jsonOK({
            items: [{ id: 'tsk_2', title: 'Second task' }],
            has_more: false,
            next_cursor: null,
          });
        }
        if (view === 'archive') {
          return jsonOK({
            items: [{ id: 'tsk_arc', title: 'Archived task' }],
            has_more: true,
            next_cursor: 'arc_2',
          });
        }
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    await runTasksToCompletion({
      userID,
      queryClient: qc,
      store,
      activeApp: 'tasks',
      tasks: createTasksWarmupTasks(),
    });

    expect(qc.getQueryData(tasksColumnsQueryKey(userID, 'UTC'))).toHaveLength(1);
    expect(qc.getQueryData(tasksCountsQueryKey(userID, 'UTC'))).toBeDefined();
    expect(qc.getQueryData(tasksTagsQueryKey(userID))).toHaveLength(1);
    expect(qc.getQueryData(tasksListQueryKey(userID, 'board', 'UTC'))).toHaveLength(2);
    expect(qc.getQueryData(tasksListQueryKey(userID, 'list', 'UTC'))).toHaveLength(2);
    expect(qc.getQueryData(tasksDetailQueryKey(userID, 'tsk_1'))).toBeDefined();
    expect(qc.getQueryData(tasksListQueryKey(userID, 'today', 'UTC'))).toHaveLength(1);
    expect(qc.getQueryData(tasksListQueryKey(userID, 'upcoming', 'UTC'))).toHaveLength(1);
    const archive = qc.getQueryData<InfiniteData<{ items: Array<{ id: string }> }>>(
      tasksArchivePagedQueryKey(userID, 'UTC'),
    );
    // Strictly Archive page 1 only (never paginating full archive history).
    expect(archive?.pages).toHaveLength(1);
    expect((await store.listRecords('tasks', 'task')).length).toBe(2);
  });

  it('Drive: warms recursive folder tree metadata, Recent, Starred, Tags, and caps thumbnails at <= 100 items without downloading file bytes', async () => {
    const userID = 'usr_drive';
    const qc = new QueryClient();
    const store = await openStore(userID);

    const makeFile = (i: number) => ({
      id: `itm_img_${i}`,
      kind: 'file',
      name: `photo_${i}.jpg`,
      path: `photo_${i}.jpg`,
      mime_type: 'image/jpeg',
      hidden: false,
      modified_at: '2026-12-20T00:00:00Z',
      size_bytes: 1024,
    });
    const rootItems = [
      {
        id: 'fld_docs',
        kind: 'folder',
        name: 'Docs',
        path: 'Docs',
        hidden: false,
        modified_at: '2026-12-20T00:00:00Z',
        size_bytes: 0,
      },
      {
        id: 'itm_txt',
        kind: 'file',
        name: 'readme.txt',
        path: 'readme.txt',
        mime_type: 'text/plain',
        hidden: false,
        modified_at: '2026-12-20T00:00:00Z',
        size_bytes: 64,
      },
      ...Array.from({ length: 60 }, (_, i) => makeFile(i)),
    ];
    const recentItems = Array.from({ length: 50 }, (_, i) => makeFile(50 + i)); // overlaps 50..59, adds 60..99
    const starredItems = Array.from({ length: 25 }, (_, i) => makeFile(100 + i)); // adds 100..124 -> total 125 previewable!

    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { query?: Record<string, unknown> } },
    ) => {
      if (path === '/api/v1/drive/items') {
        const q = init?.params?.query ?? {};
        if (q.recursive === true) {
          return jsonOK({
            items: [
              ...rootItems,
              {
                id: 'fld_sub',
                kind: 'folder',
                parent_id: 'fld_docs',
                name: 'Sub',
                path: 'Docs/Sub',
                hidden: false,
                modified_at: '2026-12-20T00:00:00Z',
                size_bytes: 0,
              },
            ],
            breadcrumbs: [],
            has_more: false,
            next_cursor: null,
          });
        }
        if (q.view === 'recent')
          return jsonOK({
            items: recentItems,
            breadcrumbs: [],
            has_more: false,
            next_cursor: null,
          });
        if (q.view === 'starred')
          return jsonOK({
            items: starredItems,
            breadcrumbs: [],
            has_more: false,
            next_cursor: null,
          });
        return jsonOK({ items: rootItems, breadcrumbs: [], has_more: false, next_cursor: null });
      }
      if (path === '/api/v1/drive/tags') {
        return jsonOK({ items: [{ tag: 'receipt', count: 3 }], next_cursor: null });
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    const thumbURLs: string[] = [];
    fetchSpy.mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      thumbURLs.push(url);
      return new Response(new Blob(['img'], { type: 'image/webp' }), { status: 200 });
    }) as never);

    await runTasksToCompletion({
      userID,
      queryClient: qc,
      store,
      activeApp: 'drive',
      tasks: createDriveWarmupTasks(),
      capabilities: [DRIVE_RECURSIVE_CAPABILITY],
    });

    expect(qc.getQueryData(driveRootListingQueryKey(userID, false))).toBeDefined();
    expect(qc.getQueryData(driveFolderTreeBranchQueryKey(userID, 'fld_docs', false))).toBeDefined();
    // Leaf folder ('fld_sub') also gets seeded with an empty branch once the full tree completes.
    expect(qc.getQueryData(driveFolderTreeBranchQueryKey(userID, 'fld_sub', false))).toBeDefined();
    expect(qc.getQueryData(driveRecentListingQueryKey(userID, false))).toBeDefined();
    expect(qc.getQueryData(driveStarredListingQueryKey(userID, false))).toBeDefined();
    expect(qc.getQueryData(driveTagsCountQueryKey(userID))).toBeDefined();

    // Strictly capped at <= 100 thumbnails and NEVER hits /content or /download.
    expect(thumbURLs).toHaveLength(DRIVE_PREWARM_THUMBNAIL_LIMIT);
    expect(thumbURLs.every((u) => u.endsWith('/thumbnail'))).toBe(true);
    expect(qc.getQueryData(driveThumbnailQueryKey(userID, makeFile(0) as never))).toBeInstanceOf(
      Blob,
    );
    expect((await store.listRecords('drive', 'item')).length).toBeGreaterThanOrEqual(62);
  });

  it('Notes: warms folders, list, Tags, Scratchpad, and top 500 most-recently-modified Markdown bodies via POST /api/v1/notes/batch (including truncated_ids retry)', async () => {
    const userID = 'usr_notes';
    const qc = new QueryClient();
    const store = await openStore(userID);

    // 520 notes: top 500 most-recently-modified must be requested via POST /api/v1/notes/batch.
    const allNotes = Array.from({ length: 520 }, (_, i) => ({
      id: `note_${String(i).padStart(4, '0')}`,
      title: `Note ${i}`,
      preview: `Preview ${i}`,
      modified_at: new Date(Date.UTC(2026, 11, 24, 12, 0, 0) - i * 60_000).toISOString(),
      tags: ['journal'],
      pinned: false,
    }));

    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { query?: Record<string, unknown> } },
    ) => {
      if (path === '/api/v1/notes/folders') {
        return jsonOK({
          items: [{ id: 'nf_root', name: 'Notes', path: 'Notes' }],
          note_counts: [],
          pinned_count: 0,
        });
      }
      if (path === '/api/v1/drive/items') {
        return jsonOK({ items: [], breadcrumbs: [], has_more: false, next_cursor: null });
      }
      if (path === '/api/v1/notes') {
        const q = init?.params?.query ?? {};
        if (q.direct === true) {
          return jsonOK({ items: allNotes.slice(0, 50), next_cursor: null });
        }
        const offset = q.cursor ? Number(q.cursor) : 0;
        const slice = allNotes.slice(offset, offset + 200);
        const nextOffset = offset + slice.length;
        return jsonOK({
          items: slice,
          next_cursor: nextOffset < allNotes.length ? String(nextOffset) : null,
        });
      }
      if (path === '/api/v1/notes/tags') {
        return jsonOK({ items: [{ tag: 'journal', count: 520 }], next_cursor: null });
      }
      if (path === '/api/v1/notes/scratchpad') {
        return jsonOK({
          content: 'Quick thought',
          etag: 'sp_1',
          updated_at: '2026-12-24T00:00:00Z',
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    const batchedIDs: string[] = [];
    let simulatedTruncOnce = false;
    postSpy.mockImplementation((async (path: string, init?: { body?: { item_ids?: string[] } }) => {
      if (path === '/api/v1/notes/batch') {
        const ids = init?.body?.item_ids ?? [];
        // Simulate server 8 MiB truncation on the very first batch chunk to verify retry handling!
        if (!simulatedTruncOnce && ids.length > 2) {
          simulatedTruncOnce = true;
          const kept = ids.slice(0, ids.length - 2);
          const truncated = ids.slice(ids.length - 2);
          batchedIDs.push(...kept);
          return jsonOK({
            items: kept.map((id) => ({
              id,
              name: `${id}.md`,
              title: `Title ${id}`,
              path: `Notes/${id}.md`,
              size_bytes: 20,
              modified_at: '2026-12-24T00:00:00Z',
              etag: `e_${id}`,
              in_note_folder: true,
              content: `# Body of ${id}`,
              headings: [],
              tags: ['journal'],
              pinned: false,
            })),
            missing_ids: [],
            truncated_ids: truncated,
          });
        }
        batchedIDs.push(...ids);
        return jsonOK({
          items: ids.map((id) => ({
            id,
            name: `${id}.md`,
            title: `Title ${id}`,
            path: `Notes/${id}.md`,
            size_bytes: 20,
            modified_at: '2026-12-24T00:00:00Z',
            etag: `e_${id}`,
            in_note_folder: true,
            content: `# Body of ${id}`,
            headings: [],
            tags: ['journal'],
            pinned: false,
          })),
          missing_ids: [],
          truncated_ids: [],
        });
      }
      throw new Error(`Unexpected POST ${path}`);
    }) as never);

    await runTasksToCompletion({
      userID,
      queryClient: qc,
      store,
      activeApp: 'notes',
      tasks: createNotesWarmupTasks(),
      capabilities: [NOTES_BATCH_CAPABILITY],
    });

    expect(qc.getQueryData(notesFoldersQueryKey(userID))).toBeDefined();
    expect(qc.getQueryData(notesSubfoldersQueryKey(userID, 'nf_root'))).toBeDefined();
    expect(qc.getQueryData(notesTagsCountQueryKey(userID))).toBeDefined();
    expect(qc.getQueryData(notesScratchpadQueryKey(userID))).toBeDefined();

    // Exactly 500 most-recently-modified notes batched (including the 2 truncated_ids retried!).
    expect(batchedIDs).toHaveLength(NOTES_PREWARM_BODY_LIMIT);
    expect(new Set(batchedIDs).size).toBe(NOTES_PREWARM_BODY_LIMIT);
    expect(batchedIDs).toContain('note_0000');
    expect(batchedIDs).toContain('note_0499');
    expect(batchedIDs).not.toContain('note_0500');

    expect(qc.getQueryData(notesDocumentQueryKey(userID, 'note_0049'))).toBeDefined();
    const rec = await store.getRecord('notes', 'note', 'note_0049');
    expect(rec?.tier).toBe('note_body');
    expect(rec?.searchText).toContain('# Body of note_0049');

    // Re-running notes list under saveData=true must NOT downgrade existing `note_body` IDB records!
    const qcReload = new QueryClient();
    await runTasksToCompletion({
      userID,
      queryClient: qcReload,
      store,
      activeApp: 'notes',
      tasks: createNotesWarmupTasks(),
      capabilities: [NOTES_BATCH_CAPABILITY],
      saveData: true,
    });
    const preserved = await store.getRecord('notes', 'note', 'note_0049');
    expect(preserved?.tier).toBe('note_body');
    expect(preserved?.searchText).toContain('# Body of note_0049');
  });
});
