import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getQuerySeq, type OutpostApiClient } from '@outpost/api-client';
import { hashKey, QueryClient } from '@tanstack/react-query';

import { CALENDAR_QUERY_KEYS } from '../calendar-primitives/query-keys';
import type { CalendarEventDocument } from '../calendar-primitives/types';
import { DEFAULT_APP_PREFERENCES, type MobileAppStores } from '../core/runtime/app-stores';
import { MAIL_QUERY_KEYS } from '../mail/domain';
import { openCacheDatabase, type CacheStore } from '../storage/cache-db';
import { createDiskFullGuard } from '../storage/disk-full';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { createMobileAppStores } from '../stores';
import { TASKS_QUERY_KEYS, type TaskResource } from '../tasks';
import { DEFAULT_INBOX_SELECTION_KEY } from './background-prefetch';
import { runVisiblePushWarmPrefetch } from './visible-push-warm';

function createVisiblePushTestStores(
  cacheStore: CacheStore,
  apiClient: OutpostApiClient,
): MobileAppStores {
  return createMobileAppStores({
    scope: { instanceUrl: 'https://mail.example.test', familyId: 'fam_1', userId: 'usr_1' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [],
    httpTransport: {
      instanceUrl: 'https://mail.example.test',
      // Default to `null` so mock `apiClient.GET('/api/v1/mail/messages/{id}/html')`
      // is exercised directly without hitting `globalThis.fetch`.
      getAccessToken: () => null,
      fetchImpl: globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    getPreferences: async () => DEFAULT_APP_PREFERENCES,
    registerSessionTeardown: () => () => undefined,
  });
}

function makeSeedTask(overrides: Partial<TaskResource> & Pick<TaskResource, 'id'>): TaskResource {
  return {
    task_number: 1,
    ref: 'T-1',
    column_id: 'col_todo',
    title: 'Seed task',
    description: '',
    priority: 'none',
    position: 'a',
    has_recurrence: false,
    created_at: '2026-12-23T00:00:00Z',
    updated_at: '2026-12-23T00:00:00Z',
    version: 1,
    etag: 'etag_seed',
    ...overrides,
  };
}

function makeSeedCalendarEvent(
  overrides: Partial<CalendarEventDocument> & Pick<CalendarEventDocument, 'id' | 'calendar_id'>,
): CalendarEventDocument {
  return {
    uid: `${overrides.id}@example.test`,
    summary: 'Seed event',
    start: '2026-12-24T17:00:00Z',
    end: '2026-12-24T17:30:00Z',
    all_day: false,
    timezone: 'UTC',
    etag: 'etag_cal_seed',
    read_only: false,
    ...overrides,
  } as CalendarEventDocument;
}

describe('runVisiblePushWarmPrefetch (#1407)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-visible-push-warm-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('warms mail_followup list, counts, referenced sent message/conversation/safe HTML, and reconciles headless mail deltas without moving sync_cursor', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      await store.setSyncCursor(10n, '2026-12-24T00:00:00Z');

      const persistedKeys: (readonly unknown[])[] = [];
      const seenRoutes: string[] = [];

      const apiClient = {
        GET: jest.fn(async (route: string, opts?: { params?: Record<string, unknown> }) => {
          seenRoutes.push(route);
          if (route === '/api/v1/sync/changes') {
            expect(
              (opts?.params as { query?: { since?: number; pillars?: string } })?.query,
            ).toMatchObject({
              since: 10,
              pillars: 'mail',
            });
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    seq: 11,
                    pillar: 'mail',
                    resource_type: 'mail_message',
                    resource_id: 'msg_deleted_delta',
                    op: 'delete',
                  },
                ],
                latest_seq: 11,
                has_more: false,
              },
            };
          }
          if (route === '/api/v1/push/notifications/{id}') {
            expect((opts?.params as { query?: { type?: string } })?.query?.type).toBe(
              'mail_followup',
            );
            return {
              response: new Response(null, { status: 200 }),
              data: {
                type: 'mail_followup',
                event_type: 'mail_followup',
                id: 'mfu_follow_1',
                reference: 'prf_followup_001',
                collapse_id: 'op_followup_001',
                target_kind: 'mail_followup',
                target_id: 'mfu_follow_1',
                title: 'Follow up: Proposal',
                body: 'No reply yet',
                url: '/mail?view=follow_ups',
                tag: 'outpost-mail-followup-mfu_follow_1',
                resolved: false,
              },
            };
          }
          if (route === '/api/v1/mail/follow-ups') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '51' },
              }),
              data: {
                due: [
                  {
                    id: 'mfu_follow_1',
                    account_id: 'acc_1',
                    sent_message_id: 'msg_sent_fu_1',
                    thread_id: 'thr_fu_1',
                    subject: 'Proposal',
                    remind_at: '2026-12-24T10:00:00Z',
                    created_at: '2026-12-22T10:00:00Z',
                    status: 'due',
                    to: [{ address: 'bob@example.test', name: 'Bob' }],
                  },
                ],
                due_count: 1,
                waiting: [],
                waiting_count: 0,
              },
            };
          }
          if (route === '/api/v1/mail/follow-ups/counts') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '52' },
              }),
              data: { due: 1, pending: 0, total: 1 },
            };
          }
          if (route === '/api/v1/mail/messages/{id}') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '53' },
              }),
              data: {
                id: 'msg_sent_fu_1',
                thread_id: 'thr_fu_1',
                account_id: 'acc_1',
                folder_id: 'fld_sent',
                subject: 'Proposal',
                text_body: 'Checking in on the proposal.',
                received_at: '2026-12-22T10:00:00Z',
                is_read: true,
                is_flagged: false,
                has_html: true,
              },
            };
          }
          if (route === '/api/v1/mail/messages/{id}/html') {
            expect(
              (opts?.params as { query?: { load_remote?: boolean } })?.query?.load_remote,
            ).not.toBe(true);
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'msg_sent_fu_1',
                html: '<!DOCTYPE html><html><head></head><body><p>Checking in on the proposal.</p></body></html>',
                content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
                remote_content_blocked: true,
                blocked_remote_count: 0,
                inline_images: [],
                remote_images_loaded: false,
                remote_image_count: 0,
                sender_address: 'me@example.test',
                sender_always_loads: false,
              },
            };
          }
          if (route === '/api/v1/mail/conversations/{id}') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '54' },
              }),
              data: {
                id: 'thr_fu_1',
                account_id: 'acc_1',
                subject: 'Proposal',
                messages: [
                  {
                    id: 'msg_sent_fu_1',
                    thread_id: 'thr_fu_1',
                    account_id: 'acc_1',
                    folder_id: 'fld_sent',
                    subject: 'Proposal',
                    snippet: 'Checking in on the proposal.',
                    received_at: '2026-12-22T10:00:00Z',
                    is_read: true,
                    is_flagged: false,
                    has_html: true,
                  },
                ],
              },
            };
          }
          return { response: new Response(null, { status: 404 }) };
        }),
      } as unknown as OutpostApiClient;

      const baseStores = createVisiblePushTestStores(store, apiClient);
      await baseStores.mail.upsertMessages([
        {
          messageId: 'msg_deleted_delta',
          threadId: 'thr_deleted_delta',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T00:00:00Z',
          dateMs: Date.parse('2026-12-20T00:00:00Z'),
          isRead: true,
          isFlagged: false,
          detail: { id: 'msg_deleted_delta' },
        },
      ]);
      const reconcileSpy = jest.fn(baseStores.reconcileSyncChanges);
      const stores: MobileAppStores = { ...baseStores, reconcileSyncChanges: reconcileSpy };

      const result = await runVisiblePushWarmPrefetch({
        eventType: 'mail_followup',
        reference: 'prf_followup_001',
        apiClient,
        cacheStore: store,
        stores,
        queryClient,
        reconcileHeadlessPillarDelta: true,
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      expect(result.status).toBe('completed');
      expect(result.deltaCatchUpRan).toBe(true);
      expect(result.deltaChangesApplied).toBe(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(result.mailFollowUp?.followUpsSynced).toBe(true);
      expect(result.mailFollowUp?.resolvedFollowUpId).toBe('mfu_follow_1');
      expect(result.mailFollowUp?.resolvedMessageId).toBe('msg_sent_fu_1');
      expect(result.mailFollowUp?.resolvedThreadId).toBe('thr_fu_1');
      expect(result.mailFollowUp?.safeHtmlCached).toBe(1);

      // Headless delta tombstone reconciled immediately through stores.mail, while global sync_cursor stays unadvanced.
      expect(await stores.mail.readCachedMessage('msg_deleted_delta')).toBeNull();
      expect((await store.getSyncCursor())?.lastSeq).toBe('10');

      // Follow-ups list, counts, message, conversation, and safe HTML are all warm via stores.mail & QueryClient (+ latestSeq).
      const cachedFollowUps = await stores.mail.readFollowUps();
      expect(cachedFollowUps?.due).toHaveLength(1);
      expect(await stores.mail.readFollowUpCounts()).toEqual({ due: 1, pending: 0, total: 1 });
      expect(await stores.mail.readCachedMessage('msg_sent_fu_1')).not.toBeNull();
      expect(await stores.mail.readCachedConversation('thr_fu_1')).not.toBeNull();
      expect(await stores.mail.readSafeHtml('msg_sent_fu_1')).not.toBeNull();
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.followUps)).toBeDefined();
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.followUpCounts)).toBeDefined();
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.followUps))).toBe(51n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.followUpCounts))).toBe(52n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.message('msg_sent_fu_1')))).toBe(53n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.conversation('thr_fu_1')))).toBe(54n);
      expect(persistedKeys).toContainEqual(MAIL_QUERY_KEYS.followUps);
      expect(persistedKeys).toContainEqual(MAIL_QUERY_KEYS.followUpCounts);
      expect(seenRoutes[0]).toBe('/api/v1/sync/changes');
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('warms calendar_reminder event + recurring occurrence + short-window occurrences alongside live delta catch-up', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const order: string[] = [];
      const occurrenceRanges: { readonly start?: string; readonly end?: string }[] = [];
      const occurrenceId = '2026-12-24T17:00:00Z';

      const apiClient = {
        GET: jest.fn(async (route: string, opts?: { params?: Record<string, unknown> }) => {
          order.push(route);
          if (route === '/api/v1/push/notifications/{id}') {
            expect((opts?.params as { query?: { type?: string } })?.query?.type).toBe(
              'calendar_reminder',
            );
            return {
              response: new Response(null, { status: 200 }),
              data: {
                type: 'calendar_reminder',
                event_type: 'calendar_reminder',
                id: 'evt_standup',
                reference: 'prf_cal_001',
                collapse_id: 'op_cal_001',
                target_kind: 'calendar_event',
                target_id: 'evt_standup',
                occurrence: occurrenceId,
                title: 'Weekly Standup',
                body: 'Calendar reminder',
                url: `/calendar?view=agenda&event=evt_standup&occurrence=${encodeURIComponent(occurrenceId)}`,
                tag: `outpost-calendar-evt_standup-${occurrenceId}`,
                resolved: false,
              },
            };
          }
          if (route === '/api/v1/calendars') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [{ id: 'cal_work', name: 'Work', color: '#2563eb', read_only: false }],
              },
            };
          }
          if (route === '/api/v1/calendar/occurrences') {
            const q = (opts?.params as { query?: { start?: string; end?: string } })?.query;
            occurrenceRanges.push({ start: q?.start, end: q?.end });
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'evt_standup',
                    calendar_id: 'cal_work',
                    summary: 'Weekly Standup',
                    start: '2026-12-24T17:00:00Z',
                    end: '2026-12-24T17:30:00Z',
                    all_day: false,
                    recurrence_id: occurrenceId,
                    etag: 'etag_occ_1',
                  },
                ],
                incomplete: false,
                next_cursor: null,
              },
            };
          }
          if (route === '/api/v1/calendar/events/{id}') {
            const recId = (opts?.params as { query?: { recurrence_id?: string } })?.query
              ?.recurrence_id;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'evt_standup',
                calendar_id: 'cal_work',
                summary: recId ? 'Weekly Standup (Dec 24)' : 'Weekly Standup',
                start: '2026-12-24T17:00:00Z',
                end: '2026-12-24T17:30:00Z',
                all_day: false,
                recurrence: { freq: 'WEEKLY' },
                ...(recId ? { recurrence_id: recId } : {}),
                etag: recId ? 'etag_occ_1' : 'etag_master_1',
              },
            };
          }
          return { response: new Response(null, { status: 404 }) };
        }),
      } as unknown as OutpostApiClient;

      const stores = createVisiblePushTestStores(store, apiClient);
      const cachedOccKey = CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2027-01-01', 'UTC');
      queryClient.setQueryData(cachedOccKey, { items: [], incomplete: false });
      const persistedCalendarKeys: (readonly unknown[])[] = [];

      const result = await runVisiblePushWarmPrefetch({
        eventType: 'calendar_reminder',
        reference: 'prf_cal_001',
        apiClient,
        cacheStore: store,
        stores,
        queryClient,
        timezone: 'UTC',
        now: () => Date.parse('2026-12-24T16:50:00Z'),
        onPersistQueryKey: async (key) => {
          persistedCalendarKeys.push(key);
        },
        runDeltaCatchUp: async () => {
          order.push('delta_catch_up');
          return {
            status: 'caught_up',
            previousCursor: '10',
            cursor: '12',
            changesApplied: 2,
            pagesFetched: 1,
            changes: [],
          };
        },
      });

      expect(result.status).toBe('completed');
      expect(result.deltaCatchUpRan).toBe(true);
      expect(result.deltaChangesApplied).toBe(2);
      // Order: delta catch-up -> push ref -> tapped occurrence detail FIRST -> calendars -> short occurrences.
      expect(order.slice(0, 4)).toEqual([
        'delta_catch_up',
        '/api/v1/push/notifications/{id}',
        '/api/v1/calendar/events/{id}',
        '/api/v1/calendars',
      ]);
      // Even though the event has `recurrence: { freq: 'WEEKLY' }`, the push wake
      // stays strictly inside the short ±45d window (never widening to ±1 year).
      expect(occurrenceRanges).toEqual([
        { start: '2026-11-09', end: '2027-02-07' },
        { start: '2027-02-07', end: '2027-02-08' },
      ]);
      expect(result.calendar?.resolvedEventId).toBe('evt_standup');
      expect(result.calendar?.resolvedOccurrence).toBe(occurrenceId);
      expect(result.calendar?.calendarsCount).toBe(1);
      expect(result.calendar?.occurrencesCached).toBeGreaterThanOrEqual(1);

      const cachedOccurrence = await stores.calendar.readEventDetail('evt_standup', {
        recurrenceId: occurrenceId,
      });
      expect(cachedOccurrence).toMatchObject({
        id: 'evt_standup',
        summary: 'Weekly Standup (Dec 24)',
      });
      expect(await stores.calendar.readCalendars()).toHaveLength(1);
      expect(
        queryClient.getQueryData(CALENDAR_QUERY_KEYS.eventDetail('evt_standup', occurrenceId)),
      ).toMatchObject({ id: 'evt_standup', summary: 'Weekly Standup (Dec 24)' });
      expect(queryClient.getQueryData(CALENDAR_QUERY_KEYS.calendars)).toHaveLength(1);
      expect(queryClient.getQueryData(cachedOccKey)).toMatchObject({
        incomplete: false,
        items: [expect.objectContaining({ id: 'evt_standup', recurrence_id: occurrenceId })],
      });
      // Compact launch snapshots persisted incrementally per step (event detail excluded).
      expect(persistedCalendarKeys).toEqual([CALENDAR_QUERY_KEYS.calendars, cachedOccKey]);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('warms task_reminder detail, stages, counts, Today/Upcoming views, and reconciles headless tasks delete tombstones', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      await store.setSyncCursor(20n, '2026-12-24T00:00:00Z');

      const taskResource = {
        id: 'tsk_rem_1',
        ref: 'T-42',
        column_id: 'col_todo',
        position: 'm',
        title: 'File quarterly taxes',
        description: 'Submit Q4 estimate',
        due_date: '2026-12-24',
        due_time: '15:00',
        version: 3,
        etag: 'etag_tsk_42',
        updated_at: '2026-12-24T14:55:00Z',
        tags: ['finance'],
      };

      const taskRoutes: string[] = [];
      const apiClient = {
        GET: jest.fn(async (route: string, opts?: { params?: Record<string, unknown> }) => {
          taskRoutes.push(route);
          if (route === '/api/v1/sync/changes') {
            const q = (opts?.params as { query?: { since?: number; pillars?: string } })?.query;
            expect(q?.pillars).toBe('tasks');
            if (q?.since === 20) {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      seq: 21,
                      pillar: 'tasks',
                      resource_type: 'task',
                      resource_id: 'tsk_deleted_page1',
                      op: 'delete',
                    },
                  ],
                  latest_seq: 22,
                  has_more: true,
                },
              };
            }
            expect(q?.since).toBe(21);
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    seq: 22,
                    pillar: 'tasks',
                    resource_type: 'task',
                    resource_id: 'tsk_deleted_delta',
                    op: 'delete',
                  },
                ],
                latest_seq: 22,
                has_more: false,
              },
            };
          }
          if (route === '/api/v1/push/notifications/{id}') {
            expect((opts?.params as { query?: { type?: string } })?.query?.type).toBe(
              'task_reminder',
            );
            return {
              response: new Response(null, { status: 200 }),
              data: {
                type: 'task_reminder',
                event_type: 'task_reminder',
                id: 'tsk_rem_1',
                reference: 'prf_task_001',
                collapse_id: 'op_task_001',
                target_kind: 'task',
                target_id: 'tsk_rem_1',
                title: 'File quarterly taxes',
                body: 'Task reminder',
                url: '/tasks/T-42',
                tag: 'outpost-task-tsk_rem_1',
                resolved: false,
              },
            };
          }
          if (route === '/api/v1/tasks/columns') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [{ id: 'col_todo', name: 'To Do', role: 'default', position: 'a' }],
              },
            };
          }
          if (route === '/api/v1/tasks/counts') {
            return {
              response: new Response(null, { status: 200 }),
              data: { today_count: 1, upcoming_count: 1, due_today_count: 1, overdue_count: 0 },
            };
          }
          if (route === '/api/v1/tasks') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [taskResource], has_more: false, next_cursor: null },
            };
          }
          if (route === '/api/v1/tasks/{id}') {
            return {
              response: new Response(null, { status: 200 }),
              data: taskResource,
            };
          }
          return { response: new Response(null, { status: 404 }) };
        }),
      } as unknown as OutpostApiClient;

      const baseStores = createVisiblePushTestStores(store, apiClient);
      await baseStores.tasks.upsertCachedTasks([
        makeSeedTask({
          id: 'tsk_deleted_delta',
          task_number: 99,
          ref: 'T-99',
          column_id: 'col_todo',
          title: 'Old deleted task',
          due_date: '2026-12-24',
          etag: 'etag_old',
        }),
      ]);
      const reconcileSpy = jest.fn(baseStores.reconcileSyncChanges);
      const stores: MobileAppStores = { ...baseStores, reconcileSyncChanges: reconcileSpy };
      const persistedTaskKeys: (readonly unknown[])[] = [];

      const result = await runVisiblePushWarmPrefetch({
        eventType: 'task_reminder',
        reference: 'prf_task_001',
        apiClient,
        cacheStore: store,
        stores,
        queryClient,
        timezone: 'UTC',
        reconcileHeadlessPillarDelta: true,
        onPersistQueryKey: async (key) => {
          persistedTaskKeys.push(key);
        },
      });

      expect(result.status).toBe('completed');
      expect(result.deltaCatchUpRan).toBe(true);
      // Paginated headless delta applied both page 1 and page 2 through stores.reconcileSyncChanges
      // without advancing sync_cursor.
      expect(result.deltaChangesApplied).toBe(2);
      expect(reconcileSpy).toHaveBeenCalledTimes(2);
      // Referenced task detail is warmed FIRST (right after push ref) before stages/counts/views.
      expect(taskRoutes.slice(0, 5)).toEqual([
        '/api/v1/sync/changes',
        '/api/v1/sync/changes',
        '/api/v1/push/notifications/{id}',
        '/api/v1/tasks/{id}',
        '/api/v1/tasks/columns',
      ]);
      expect(result.task?.resolvedTaskId).toBe('tsk_rem_1');
      expect(result.task?.taskCached).toBe(true);
      expect(result.task?.stagesCount).toBe(1);
      expect(result.task?.todayCount).toBe(1);
      expect(result.task?.upcomingCount).toBe(1);

      // Deleted tombstone removed, sync_cursor kept unadvanced in headless mode.
      expect(await stores.tasks.readTask('tsk_deleted_delta')).toBeNull();
      expect((await store.getSyncCursor())?.lastSeq).toBe('20');

      // Warmed task & views exist in cache.db (read via stores.tasks) and QueryClient (both ID and T- ref keys).
      const cachedTask = await stores.tasks.readTask('tsk_rem_1');
      expect(cachedTask?.ref).toBe('T-42');
      expect(await stores.tasks.readStages()).toHaveLength(1);
      expect(await stores.tasks.readCounts()).toMatchObject({ today_count: 1 });
      expect(await stores.tasks.readView('today')).toHaveLength(1);
      expect(queryClient.getQueryData(TASKS_QUERY_KEYS.detail('tsk_rem_1'))).toEqual(taskResource);
      expect(queryClient.getQueryData(TASKS_QUERY_KEYS.detail('T-42'))).toEqual(taskResource);
      // Compact launch snapshots persisted incrementally per step (task detail excluded).
      expect(persistedTaskKeys).toEqual([
        TASKS_QUERY_KEYS.stages('UTC'),
        TASKS_QUERY_KEYS.counts('UTC'),
        TASKS_QUERY_KEYS.list('today', 'UTC'),
        TASKS_QUERY_KEYS.list('upcoming', 'UTC'),
      ]);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('defers immediately when foregrounded, handles 426 app_too_old, and skips deleted headless calendar events cleanly', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    try {
      const apiClient = {
        GET: jest.fn(async () => ({ response: new Response(null, { status: 426 }) })),
      } as unknown as OutpostApiClient;

      const fgStores = createVisiblePushTestStores(store, apiClient);
      const fgRes = await runVisiblePushWarmPrefetch({
        eventType: 'task_reminder',
        reference: 'prf_fg',
        apiClient,
        cacheStore: store,
        stores: fgStores,
        isForeground: () => true,
      });
      expect(fgRes.status).toBe('deferred_foreground');
      expect(apiClient.GET).not.toHaveBeenCalled();

      // Headless calendar delete tombstone reconciled before reference check.
      await store.setSyncCursor(5n, '2026-12-24T00:00:00Z');
      const appTooOldSpy = jest.fn();
      const cal426Client = {
        GET: jest.fn(async (route: string) => {
          if (route === '/api/v1/sync/changes') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    seq: 6,
                    pillar: 'calendar',
                    resource_type: 'calendar_event',
                    resource_id: 'evt_gone',
                    op: 'delete',
                  },
                ],
                latest_seq: 6,
                has_more: false,
              },
            };
          }
          return {
            response: new Response(
              JSON.stringify({ min_mobile_protocol_revision: 2, server_version: '2.0.0' }),
              { status: 426, headers: { 'Content-Type': 'application/json' } },
            ),
          };
        }),
      } as unknown as OutpostApiClient;

      const cal426Stores = createVisiblePushTestStores(store, cal426Client);
      await cal426Stores.calendar.upsertCachedEventDocuments([
        makeSeedCalendarEvent({
          id: 'evt_gone',
          calendar_id: 'cal_1',
          summary: 'Cancelled',
          etag: 'e1',
        }),
      ]);
      const res426 = await runVisiblePushWarmPrefetch({
        eventType: 'calendar_reminder',
        reference: 'prf_426',
        apiClient: cal426Client,
        cacheStore: store,
        stores: cal426Stores,
        reconcileHeadlessPillarDelta: true,
        onAppTooOld: appTooOldSpy,
      });
      expect(res426.status).toBe('app_too_old');
      expect(appTooOldSpy).toHaveBeenCalledTimes(1);
      expect(await cal426Stores.calendar.readEventDetail('evt_gone')).toBeNull();
    } finally {
      await store.close();
    }
  });

  it('halts Calendar push warming immediately when the app returns to the foreground mid-window', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    try {
      let foregrounded = false;
      const seenRoutes: string[] = [];

      const apiClient = {
        GET: jest.fn(async (route: string) => {
          seenRoutes.push(route);
          if (route === '/api/v1/push/notifications/{id}') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                type: 'calendar_reminder',
                event_type: 'calendar_reminder',
                id: 'evt_fg_mid',
                reference: 'prf_cal_fg_mid',
                collapse_id: 'op_cal_fg_mid',
                target_kind: 'calendar_event',
                target_id: 'evt_fg_mid',
                title: 'Dentist',
                body: 'Calendar reminder',
                url: '/calendar?event=evt_fg_mid',
                tag: 'outpost-calendar-evt_fg_mid',
                resolved: false,
              },
            };
          }
          if (route === '/api/v1/calendar/events/{id}') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'evt_fg_mid',
                calendar_id: 'cal_1',
                summary: 'Dentist',
                start: '2026-12-24T18:00:00Z',
                end: '2026-12-24T19:00:00Z',
                all_day: false,
                etag: 'etag_fg_mid',
              },
            };
          }
          if (route === '/api/v1/calendars') {
            // User taps notification and foregrounds app while calendars fetch finishes.
            foregrounded = true;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [{ id: 'cal_1', name: 'Personal', color: '#2563eb', read_only: false }],
              },
            };
          }
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        }),
      } as unknown as OutpostApiClient;

      const midStores = createVisiblePushTestStores(store, apiClient);
      const res = await runVisiblePushWarmPrefetch({
        eventType: 'calendar_reminder',
        reference: 'prf_cal_fg_mid',
        apiClient,
        cacheStore: store,
        stores: midStores,
        timezone: 'UTC',
        now: () => Date.parse('2026-12-24T17:50:00Z'),
        isForeground: () => foregrounded,
      });

      expect(res.status).toBe('deferred_foreground');
      // Target event was warmed FIRST before foregrounding, and no occurrence chunks ran afterward.
      expect(await midStores.calendar.readEventDetail('evt_fg_mid')).not.toBeNull();
      expect(seenRoutes).toEqual([
        '/api/v1/push/notifications/{id}',
        '/api/v1/calendar/events/{id}',
        '/api/v1/calendars',
      ]);
    } finally {
      await store.close();
    }
  });

  it.each([
    {
      label: '401 unauthorized',
      httpStatus: 401,
      expectedStatus: 'unauthorized',
      expectAppTooOld: false,
    },
    {
      label: '404 not_found',
      httpStatus: 404,
      expectedStatus: 'not_found',
      expectAppTooOld: false,
    },
    {
      label: '410 not_found',
      httpStatus: 410,
      expectedStatus: 'not_found',
      expectAppTooOld: false,
    },
    {
      label: '426 app_too_old',
      httpStatus: 426,
      expectedStatus: 'app_too_old',
      expectAppTooOld: true,
    },
  ] as const)(
    'maps calendar_reminder HTTP $label to $expectedStatus',
    async ({ httpStatus, expectedStatus, expectAppTooOld }) => {
      const { store } = await openCacheDatabase({
        dbPath: path.join(tempDir, `calendar-status-${httpStatus}.db`),
        driver: createNodeSqliteDriver(),
      });
      try {
        const onAppTooOld = jest.fn();
        const apiClient = {
          GET: jest.fn(async (route: string) => {
            if (route === '/api/v1/push/notifications/{id}') {
              return {
                response: new Response(
                  httpStatus === 426
                    ? JSON.stringify({ min_mobile_protocol_revision: 5, server_version: '2.0.0' })
                    : null,
                  {
                    status: httpStatus,
                    ...(httpStatus === 426
                      ? { headers: { 'Content-Type': 'application/json' } }
                      : {}),
                  },
                ),
                error:
                  httpStatus === 426
                    ? { min_mobile_protocol_revision: 5, server_version: '2.0.0' }
                    : undefined,
              };
            }
            if (route === '/api/v1/calendars') {
              return { response: new Response(null, { status: 200 }), data: { items: [] } };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], incomplete: false, next_cursor: null },
            };
          }),
        } as unknown as OutpostApiClient;

        const stores = createVisiblePushTestStores(store, apiClient);
        const res = await runVisiblePushWarmPrefetch({
          eventType: 'calendar_reminder',
          reference: `prf_cal_${httpStatus}`,
          apiClient,
          cacheStore: store,
          stores,
          timezone: 'UTC',
          onAppTooOld,
        });

        expect(res.status).toBe(expectedStatus);
        expect(onAppTooOld).toHaveBeenCalledTimes(expectAppTooOld ? 1 : 0);
      } finally {
        await store.close();
      }
    },
  );

  it.each([
    { storeStatus: 'stale_generation' as const, expectedStatus: 'aborted' as const },
    { storeStatus: 'disk_full' as const, expectedStatus: 'disk_full' as const },
  ])(
    'maps calendar_reminder store status $storeStatus to $expectedStatus',
    async ({ storeStatus, expectedStatus }) => {
      const { store } = await openCacheDatabase({
        dbPath: path.join(tempDir, `calendar-store-${storeStatus}.db`),
        driver: createNodeSqliteDriver(),
      });
      try {
        const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
        const baseStores = createVisiblePushTestStores(store, apiClient);
        const stores: MobileAppStores = {
          ...baseStores,
          calendar: {
            ...baseStores.calendar,
            warmReminderPush: jest.fn(async (opts) => ({
              status: storeStatus,
              timezone: 'UTC',
              reference: opts.reference,
              resolvedEventId: null,
              resolvedOccurrence: null,
              notificationResolved: false,
              eventCached: false,
              calendarsCount: 0,
              occurrencesCached: 0,
              eventsHydrated: 0,
              birthdaysCount: 0,
              rangeStart: '2026-11-09',
              rangeEnd: '2027-02-08',
              stoppedOnDiskFull: storeStatus === 'disk_full',
              aborted: false,
              failedSteps: [],
            })),
          },
        };

        const res = await runVisiblePushWarmPrefetch({
          eventType: 'calendar_reminder',
          reference: 'prf_cal_store_status',
          apiClient,
          cacheStore: store,
          stores,
          timezone: 'UTC',
        });

        expect(res.status).toBe(expectedStatus);
        expect(stores.calendar.warmReminderPush).toHaveBeenCalledTimes(1);
      } finally {
        await store.close();
      }
    },
  );

  it.each([
    {
      label: '401 unauthorized',
      httpStatus: 401,
      expectedStatus: 'unauthorized',
      expectAppTooOld: false,
    },
    {
      label: '404 not_found',
      httpStatus: 404,
      expectedStatus: 'not_found',
      expectAppTooOld: false,
    },
    {
      label: '410 not_found',
      httpStatus: 410,
      expectedStatus: 'not_found',
      expectAppTooOld: false,
    },
    {
      label: '426 app_too_old',
      httpStatus: 426,
      expectedStatus: 'app_too_old',
      expectAppTooOld: true,
    },
  ] as const)(
    'maps task_reminder HTTP $label to $expectedStatus',
    async ({ httpStatus, expectedStatus, expectAppTooOld }) => {
      const { store } = await openCacheDatabase({
        dbPath: path.join(tempDir, `task-status-${httpStatus}.db`),
        driver: createNodeSqliteDriver(),
      });
      try {
        const onAppTooOld = jest.fn();
        const apiClient = {
          GET: jest.fn(async (route: string) => {
            if (route === '/api/v1/push/notifications/{id}') {
              return {
                response: new Response(
                  httpStatus === 426
                    ? JSON.stringify({ min_mobile_protocol_revision: 5, server_version: '2.0.0' })
                    : null,
                  {
                    status: httpStatus,
                    ...(httpStatus === 426
                      ? { headers: { 'Content-Type': 'application/json' } }
                      : {}),
                  },
                ),
                error:
                  httpStatus === 426
                    ? { min_mobile_protocol_revision: 5, server_version: '2.0.0' }
                    : undefined,
              };
            }
            if (route === '/api/v1/tasks/columns') {
              return { response: new Response(null, { status: 200 }), data: { items: [] } };
            }
            if (route === '/api/v1/tasks/counts') {
              return {
                response: new Response(null, { status: 200 }),
                data: { today_count: 0, upcoming_count: 0, due_today_count: 0, overdue_count: 0 },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], has_more: false, next_cursor: null },
            };
          }),
        } as unknown as OutpostApiClient;

        const stores = createVisiblePushTestStores(store, apiClient);
        const res = await runVisiblePushWarmPrefetch({
          eventType: 'task_reminder',
          reference: `prf_task_${httpStatus}`,
          apiClient,
          cacheStore: store,
          stores,
          timezone: 'UTC',
          onAppTooOld,
        });

        expect(res.status).toBe(expectedStatus);
        expect(onAppTooOld).toHaveBeenCalledTimes(expectAppTooOld ? 1 : 0);
      } finally {
        await store.close();
      }
    },
  );

  it.each([
    { storeStatus: 'stale_generation' as const, expectedStatus: 'aborted' as const },
    { storeStatus: 'disk_full' as const, expectedStatus: 'disk_full' as const },
  ])(
    'maps task_reminder store status $storeStatus to $expectedStatus',
    async ({ storeStatus, expectedStatus }) => {
      const { store } = await openCacheDatabase({
        dbPath: path.join(tempDir, `task-store-${storeStatus}.db`),
        driver: createNodeSqliteDriver(),
      });
      try {
        const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
        const baseStores = createVisiblePushTestStores(store, apiClient);
        const stores: MobileAppStores = {
          ...baseStores,
          tasks: {
            ...baseStores.tasks,
            warmReminderPush: jest.fn(async (opts) => ({
              status: storeStatus,
              timezone: 'UTC',
              reference: opts.reference,
              resolvedTaskId: null,
              notificationResolved: false,
              taskCached: false,
              stagesCount: 0,
              todayCount: 0,
              upcomingCount: 0,
              stoppedOnDiskFull: storeStatus === 'disk_full',
              aborted: false,
              failedSteps: [],
            })),
          },
        };

        const res = await runVisiblePushWarmPrefetch({
          eventType: 'task_reminder',
          reference: 'prf_task_store_status',
          apiClient,
          cacheStore: store,
          stores,
          timezone: 'UTC',
        });

        expect(res.status).toBe(expectedStatus);
      } finally {
        await store.close();
      }
    },
  );

  it('stops headless pillar delta reconciliation cleanly when stores.reconcileSyncChanges returns ok: false without advancing sync_cursor or fetching more pages', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'headless-delta-stop.db'),
      driver: createNodeSqliteDriver(),
    });
    try {
      await store.setSyncCursor(30n, '2026-12-24T00:00:00Z');
      let deltaPagesFetched = 0;
      const apiClient = {
        GET: jest.fn(async (route: string) => {
          if (route === '/api/v1/sync/changes') {
            deltaPagesFetched += 1;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    seq: 31,
                    pillar: 'tasks',
                    resource_type: 'task',
                    resource_id: 'tsk_page1',
                    op: 'delete',
                  },
                ],
                latest_seq: 32,
                has_more: true,
              },
            };
          }
          if (route === '/api/v1/push/notifications/{id}') {
            return { response: new Response(null, { status: 404 }) };
          }
          if (route === '/api/v1/tasks/columns') {
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          }
          if (route === '/api/v1/tasks/counts') {
            return {
              response: new Response(null, { status: 200 }),
              data: { today_count: 0, upcoming_count: 0, due_today_count: 0, overdue_count: 0 },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        }),
      } as unknown as OutpostApiClient;

      const baseStores = createVisiblePushTestStores(store, apiClient);
      const reconcileSpy = jest.fn(async () => ({
        ok: false,
        skipped: true,
        stoppedReason: 'stale_generation' as const,
        processedCount: 0,
        chunksCommitted: 0,
        mailEvicted: 0,
        contactsEvicted: 0,
        calendarEvicted: 0,
        tasksEvicted: 0,
        notesEvicted: 0,
        driveEvicted: 0,
        recentItemsRemoved: 0,
        mailAffectedThreadIds: [],
      }));
      const stores: MobileAppStores = { ...baseStores, reconcileSyncChanges: reconcileSpy };

      const res = await runVisiblePushWarmPrefetch({
        eventType: 'task_reminder',
        reference: 'prf_delta_stop',
        apiClient,
        cacheStore: store,
        stores,
        timezone: 'UTC',
        reconcileHeadlessPillarDelta: true,
      });

      expect(deltaPagesFetched).toBe(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(reconcileSpy).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({
          expectedGeneration: store.getRebuildGeneration(),
        }),
      );
      expect(res.deltaCatchUpRan).toBe(true);
      expect(res.deltaChangesApplied).toBe(0);
      expect((await store.getSyncCursor())?.lastSeq).toBe('30');
    } finally {
      await store.close();
    }
  });

  it('routes mail visible-push warming through stores.mail, records latestSeq, persists compact snapshots, and preserves scrolled multi-page Inbox lists (#1790)', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'mail-warm.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    try {
      const persistedKeys: (readonly unknown[])[] = [];
      const apiClient = {
        GET: jest.fn(async (route: string) => {
          if (route === '/api/v1/push/notifications/{id}') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                type: 'mail',
                event_type: 'mail',
                id: 'msg_mail_1',
                reference: 'prf_mail_001',
                collapse_id: 'op_mail_001',
                target_kind: 'mail_message',
                target_id: 'msg_mail_1',
                url: '/mail?message=msg_mail_1',
                resolved: false,
              },
            };
          }
          if (route === '/api/v1/mail/folders') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '61' },
              }),
              data: {
                items: [
                  {
                    id: 'fld_inbox',
                    account_id: 'acc_1',
                    role: 'inbox',
                    display_name: 'Inbox',
                    selectable: true,
                    unread_count: 1,
                    total_count: 1,
                  },
                ],
              },
            };
          }
          if (route === '/api/v1/mail/conversations') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '62' },
              }),
              data: {
                items: [
                  {
                    id: 'thr_mail_1',
                    account_id: 'acc_1',
                    latest_message_id: 'msg_mail_1',
                    subject: 'Trip details',
                    snippet: 'Train leaves at 8am',
                    latest_at: '2026-12-24T10:00:00Z',
                    sort_at: '2026-12-24T10:00:00Z',
                    is_read: false,
                    is_flagged: false,
                    is_pinned: false,
                    has_attachments: false,
                    message_count: 1,
                    unread_count: 1,
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (route === '/api/v1/mail/messages/{id}') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '63' },
              }),
              data: {
                id: 'msg_mail_1',
                thread_id: 'thr_mail_1',
                account_id: 'acc_1',
                folder_id: 'fld_inbox',
                subject: 'Trip details',
                text_body: 'Train leaves at 8am',
                received_at: '2026-12-24T10:00:00Z',
                is_read: false,
                is_flagged: false,
                has_html: true,
              },
            };
          }
          if (route === '/api/v1/mail/messages/{id}/html') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '64' },
              }),
              data: {
                id: 'msg_mail_1',
                html: '<!DOCTYPE html><html><body><p>Train leaves at 8am.</p></body></html>',
                content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
                remote_content_blocked: true,
                blocked_remote_count: 0,
                inline_images: [],
                remote_images_loaded: false,
                remote_image_count: 0,
                sender_address: 'alice@example.test',
                sender_always_loads: false,
              },
            };
          }
          if (route === '/api/v1/mail/conversations/{id}') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '65' },
              }),
              data: {
                id: 'thr_mail_1',
                account_id: 'acc_1',
                subject: 'Trip details',
                messages: [
                  {
                    id: 'msg_mail_1',
                    thread_id: 'thr_mail_1',
                    account_id: 'acc_1',
                    folder_id: 'fld_inbox',
                    subject: 'Trip details',
                    snippet: 'Train leaves at 8am',
                    received_at: '2026-12-24T10:00:00Z',
                    is_read: false,
                    is_flagged: false,
                    has_html: true,
                  },
                ],
              },
            };
          }
          return { response: new Response(null, { status: 404 }) };
        }),
      } as unknown as OutpostApiClient;

      const stores = createVisiblePushTestStores(store, apiClient);
      const res = await runVisiblePushWarmPrefetch({
        eventType: 'mail',
        reference: 'prf_mail_001',
        apiClient,
        cacheStore: store,
        stores,
        queryClient,
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      expect(res.status).toBe('completed');
      expect(res.mail?.inboxSynced).toBe(true);
      expect(res.mail?.resolvedMessageId).toBe('msg_mail_1');
      expect(res.mail?.resolvedThreadId).toBe('thr_mail_1');
      expect(res.mail?.safeHtmlCached).toBe(1);

      expect(await stores.mail.readCachedMessage('msg_mail_1')).not.toBeNull();
      expect(await stores.mail.readCachedConversation('thr_mail_1')).not.toBeNull();
      expect(await stores.mail.readSafeHtml('msg_mail_1')).not.toBeNull();
      expect(await stores.mail.readFolders()).toHaveLength(1);

      const inboxKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, true, 'default');
      expect(persistedKeys).toEqual([MAIL_QUERY_KEYS.folders, inboxKey]);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.folders))).toBe(61n);
      expect(getQuerySeq(queryClient, hashKey(inboxKey))).toBe(62n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.message('msg_mail_1')))).toBe(63n);
      expect(
        getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.messageHtml('msg_mail_1', false))),
      ).toBe(64n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.conversation('thr_mail_1')))).toBe(
        65n,
      );
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it.each([
    {
      eventType: 'mail' as const,
      storeStatus: 'stale_generation' as const,
      expectedStatus: 'aborted' as const,
    },
    {
      eventType: 'mail' as const,
      storeStatus: 'disk_full' as const,
      expectedStatus: 'disk_full' as const,
    },
    {
      eventType: 'mail_followup' as const,
      storeStatus: 'stale_generation' as const,
      expectedStatus: 'aborted' as const,
    },
    {
      eventType: 'mail_followup' as const,
      storeStatus: 'disk_full' as const,
      expectedStatus: 'disk_full' as const,
    },
  ])(
    'maps $eventType store status $storeStatus to $expectedStatus (#1790)',
    async ({ eventType, storeStatus, expectedStatus }) => {
      const { store } = await openCacheDatabase({
        dbPath: path.join(tempDir, `mail-store-${eventType}-${storeStatus}.db`),
        driver: createNodeSqliteDriver(),
      });
      try {
        const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
        const baseStores = createVisiblePushTestStores(store, apiClient);
        const warmNewMailPush = jest.fn(async (opts) => ({
          status: storeStatus,
          reference: opts.reference,
          resolvedMessageId: null,
          resolvedThreadId: null,
          notificationResolved: false,
          inboxSynced: false,
          conversationsCached: 0,
          messagesCached: 0,
          safeHtmlCached: 0,
          skippedUnsafeHtmlCount: 0,
          stoppedOnDiskFull: storeStatus === 'disk_full',
          aborted: false,
          staleGeneration: storeStatus === 'stale_generation',
          failedSteps: [],
        }));
        const warmFollowUpPush = jest.fn(async (opts) => ({
          status: storeStatus,
          reference: opts.reference,
          resolvedFollowUpId: null,
          resolvedMessageId: null,
          resolvedThreadId: null,
          notificationResolved: false,
          followUpsSynced: false,
          conversationsCached: 0,
          messagesCached: 0,
          safeHtmlCached: 0,
          skippedUnsafeHtmlCount: 0,
          stoppedOnDiskFull: storeStatus === 'disk_full',
          aborted: false,
          staleGeneration: storeStatus === 'stale_generation',
          failedSteps: [],
        }));
        const stores: MobileAppStores = {
          ...baseStores,
          mail: {
            ...baseStores.mail,
            warmNewMailPush,
            warmFollowUpPush,
          },
        };

        const res = await runVisiblePushWarmPrefetch({
          eventType,
          reference: 'prf_mail_store_status',
          apiClient,
          cacheStore: store,
          stores,
        });

        expect(res.status).toBe(expectedStatus);
        if (eventType === 'mail') {
          expect(warmNewMailPush).toHaveBeenCalledTimes(1);
          expect(warmFollowUpPush).not.toHaveBeenCalled();
        } else {
          expect(warmFollowUpPush).toHaveBeenCalledTimes(1);
          expect(warmNewMailPush).not.toHaveBeenCalled();
        }
      } finally {
        await store.close();
      }
    },
  );
});
