/** @jest-environment node */
import { createOutpostClient, isAPIError } from '@outpost/api-client';

import type {
  TaskColumnResource,
  TaskCountsResource,
  TaskResource,
  TaskTagCountResource,
} from '../../tasks/types';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createOfflineSearchStore } from '../search';
import {
  createTasksReadThroughStore,
  TASKS_CACHED_ARCHIVE_PAGE1_KEY,
  TASKS_CACHED_COUNTS_KEY,
  TASKS_CACHED_STAGES_KEY,
  TASKS_CACHED_TAGS_KEY,
  type TasksReadThroughStore,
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

function makeTask(overrides: Partial<TaskResource> & { readonly id: string }): TaskResource {
  const num = overrides.task_number ?? 1;
  const defaultRef = num < 10 ? `T-0${num}` : `T-${num}`;
  return {
    task_number: num,
    ref: defaultRef,
    column_id: 'col_inbox',
    title: `Task ${overrides.id}`,
    description: '',
    priority: 'none',
    position: 'a0',
    has_recurrence: false,
    is_blocked: false,
    created_at: '2026-12-20T10:00:00.000Z',
    updated_at: '2026-12-20T10:00:00.000Z',
    version: 1,
    etag: `etag_${overrides.id}_v${overrides.version ?? 1}`,
    ...overrides,
  };
}

function makeStage(
  overrides: Partial<TaskColumnResource> & { readonly id: string; readonly name: string },
): TaskColumnResource {
  return {
    position: 'a0',
    task_count: 0,
    etag: `etag_${overrides.id}`,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

interface StoreHarness {
  readonly env: StoreCoreTestContext;
  readonly store: TasksReadThroughStore;
  readonly search: ReturnType<typeof createOfflineSearchStore>;
  readonly fgRequests: string[];
  readonly bgRequests: string[];
  readonly backgroundErrors: unknown[];
  setHandler(
    fn: (
      url: URL,
      init: RequestInit | undefined,
      client: 'fg' | 'bg',
    ) => Promise<Response> | Response,
  ): void;
}

async function createTasksStoreHarness(): Promise<StoreHarness> {
  const fgRequests: string[] = [];
  const bgRequests: string[] = [];
  const backgroundErrors: unknown[] = [];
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

  const store = createTasksReadThroughStore({
    core: env.core,
    apiClient,
    backgroundApiClient,
    getPreferences: env.ctx.getPreferences,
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
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('TasksReadThroughStore — reads, fetches, combined freshness & 404 fences (#1691)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(): Promise<StoreHarness> {
    const h = await createTasksStoreHarness();
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  describe('metadata reads & fetches (stages, counts, tags)', () => {
    it('fetches and caches stages, counts, and tags with latestSeq and reads them back on frame 1', async () => {
      const { store, setHandler } = await setup();

      const stages: TaskColumnResource[] = [
        makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
        makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a1' }),
      ];
      const counts: TaskCountsResource = {
        due_today_count: 2,
        overdue_count: 1,
        today_count: 3,
        upcoming_count: 5,
      };
      const tags: TaskTagCountResource[] = [
        { path: 'work', count: 4 },
        { path: 'home', count: 2 },
      ];

      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks/columns') {
          expect(url.searchParams.get('timezone')).toBe('America/Denver');
          return jsonResponse({ items: stages }, { headers: { 'X-Outpost-Latest-Seq': '101' } });
        }
        if (url.pathname === '/api/v1/tasks/counts') {
          return jsonResponse(counts, { headers: { 'X-Outpost-Latest-Seq': '102' } });
        }
        if (url.pathname === '/api/v1/tasks/tags') {
          return jsonResponse({ items: tags });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      expect(await store.readStages()).toEqual([]);
      expect(await store.readCounts()).toBeNull();
      expect(await store.readTags()).toEqual([]);

      const stagesRes = await store.fetchStages({ timezone: 'America/Denver' });
      expect(stagesRes).toEqual({
        data: stages,
        latestSeq: '101',
        cacheCommitted: true,
        cacheWriteOutcome: 'committed',
      });

      const countsRes = await store.fetchCounts({ timezone: 'America/Denver' });
      expect(countsRes).toEqual({
        data: counts,
        latestSeq: '102',
        cacheCommitted: true,
        cacheWriteOutcome: 'committed',
      });

      const tagsRes = await store.fetchTags();
      expect(tagsRes).toEqual({
        data: tags,
        latestSeq: null,
        cacheCommitted: true,
        cacheWriteOutcome: 'committed',
      });

      expect(await store.readStages()).toEqual(stages);
      expect(await store.readCounts()).toEqual(counts);
      expect(await store.readTags()).toEqual(tags);
    });

    it('reads legacy pre-envelope cache_values rows for stages, counts, tags, and archive metadata', async () => {
      const { env, store } = await setup();

      const legacyStage = makeStage({ id: 'col_legacy', name: 'Legacy Stage' });
      const legacyCounts: TaskCountsResource = {
        due_today_count: 1,
        overdue_count: 0,
        today_count: 1,
        upcoming_count: 2,
      };
      const legacyTags: TaskTagCountResource[] = [{ path: 'legacy', count: 3 }];

      await env.cache.setValue(TASKS_CACHED_STAGES_KEY, {
        timezone: 'UTC',
        items: [legacyStage],
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(TASKS_CACHED_COUNTS_KEY, legacyCounts);
      await env.cache.setValue(TASKS_CACHED_TAGS_KEY, {
        items: legacyTags,
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(TASKS_CACHED_ARCHIVE_PAGE1_KEY, {
        page: { retention_days: 90 },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      expect(await store.readStages()).toEqual([legacyStage]);
      expect(await store.readCounts()).toEqual(legacyCounts);
      expect(await store.readTags()).toEqual(legacyTags);
      expect(await store.readArchivePage1()).toEqual({
        items: [],
        has_more: false,
        next_cursor: null,
        retention_days: 90,
      });
    });
  });

  describe('views, pagination, nested subtasks, tag OR filtering, stage & subtask reads', () => {
    it('paginates fetchView, preserves view ordinal, indexes FTS5, supports hierarchical OR tags, and reads subtasks & stages', async () => {
      const { store, search, setHandler } = await setup();

      const subAlpha = makeTask({
        id: 'sub_1',
        task_number: 11,
        ref: 'T-11',
        parent_id: 'tsk_1',
        column_id: 'col_inbox',
        position: 'a0',
        title: 'Confirm exec review',
        tags: ['exec/q4'],
      });
      const subBeta = makeTask({
        id: 'sub_2',
        task_number: 12,
        ref: 'T-12',
        parent_id: 'tsk_1',
        column_id: 'col_inbox',
        position: 'a1',
        title: 'Draft slide notes',
        tags: ['design'],
      });
      const task1 = makeTask({
        id: 'tsk_1',
        task_number: 1,
        ref: 'T-01',
        column_id: 'col_inbox',
        position: 'b0',
        title: 'Prepare quarterly board deck',
        description: 'Summarize roadmap milestones',
        tags: ['work/mobile'],
        due_date: '2026-12-25',
        subtasks: [subAlpha, subBeta],
        waiting_on: [
          { kind: 'contact', target_id: 'cnt_1', label: 'Ada Lovelace', status: 'live' },
        ],
      });
      const task2 = makeTask({
        id: 'tsk_2',
        task_number: 20,
        ref: 'T-20',
        column_id: 'col_next',
        position: 'a0',
        title: 'Book dentist appointment',
        tags: ['personal/health'],
        due_date: '2026-12-26',
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'board') {
          const after = url.searchParams.get('after');
          if (!after) {
            return jsonResponse(
              { items: [task2], has_more: true, next_cursor: 'cur_p2' },
              { headers: { 'X-Outpost-Latest-Seq': '50' } },
            );
          }
          expect(after).toBe('cur_p2');
          // Page 2 returns higher seq 55 -> minimum seq across pages stays '50'.
          return jsonResponse(
            { items: [task1], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '55' } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const stageMetaById = {
        col_inbox: { name: 'Inbox', role: 'inbox' },
        col_next: { name: 'Next', role: 'normal' },
      };
      const res = await store.fetchView({
        view: 'all',
        timezone: 'UTC',
        stageMetaById,
      });

      expect(res.data.map((t) => t.id)).toEqual(['tsk_2', 'tsk_1']);
      expect(res.latestSeq).toBe('50');

      // Exact server ordinal preserved on local readView.
      const all = await store.readView('all');
      expect(all.map((t) => t.id)).toEqual(['tsk_2', 'tsk_1']);

      // Hierarchical OR tag filtering matches parent tags AND nested subtask tags.
      const workOrExec = await store.readView('all', { tags: ['Work'] });
      expect(workOrExec.map((t) => t.id)).toEqual(['tsk_1']);

      const execOrPersonal = await store.readView('all', { tags: ['exec', 'personal'] });
      expect(execOrPersonal.map((t) => t.id)).toEqual(['tsk_2', 'tsk_1']);

      // Subtasks & stage reads (including pagination and lifecycle filter options).
      const subtasks = await store.readSubtasks('tsk_1');
      expect(subtasks.map((t) => t.id)).toEqual(['sub_1', 'sub_2']);

      const inboxTasks = await store.readTasksByStage('col_inbox');
      expect(inboxTasks.map((t) => t.id)).toEqual(['sub_1', 'sub_2', 'tsk_1']);
      const pagedInbox = await store.readTasksByStage('col_inbox', { limit: 2, offset: 1 });
      expect(pagedInbox.map((t) => t.id)).toEqual(['sub_2', 'tsk_1']);

      // Case-insensitive & zero-padded T- ref reads (including nested subtask).
      expect((await store.readTask('t-1'))?.id).toBe('tsk_1');
      expect((await store.readTask('T-01'))?.id).toBe('tsk_1');
      expect((await store.readTask('t-11'))?.id).toBe('sub_1');

      // FTS5 index populated atomically in the same transaction and searchable via stores.search.
      const ftsHits = await search.searchTasks('Ada');
      expect(ftsHits.map((h) => h.taskId)).toEqual(['tsk_1']);
      expect(ftsHits[0]?.columnName).toBe('Inbox');

      const refHits = await search.searchTasks('T-11');
      expect(refHits.map((h) => h.taskId)).toEqual(['sub_1']);
    });

    it('keeps unfiltered view order untouched during tag-filtered fetchView and clears empty unfiltered views', async () => {
      const { store, setHandler } = await setup();

      const t1 = makeTask({
        id: 'tsk_1',
        task_number: 1,
        title: 'Morning standup',
        tags: ['work'],
      });
      const t2 = makeTask({ id: 'tsk_2', task_number: 2, title: 'Buy groceries', tags: ['home'] });
      const t3 = makeTask({ id: 'tsk_3', task_number: 3, title: 'Work urgent', tags: ['work'] });

      let emptyToday = false;
      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'today') {
          const tagParams = url.searchParams.getAll('tag');
          if (tagParams.length > 0) {
            return jsonResponse({ items: [t3], has_more: false, next_cursor: null });
          }
          return jsonResponse({
            items: emptyToday ? [] : [t1, t2],
            has_more: false,
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchView({ view: 'today', timezone: 'UTC' });
      expect((await store.readView('today')).map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);

      // Filtered fetch caches t3 in tasks_cached_items without altering unfiltered 'today' order.
      await store.fetchView({ view: 'today', timezone: 'UTC', tags: ['work'] });
      expect((await store.readView('today')).map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);
      expect((await store.readTask('tsk_3'))?.title).toBe('Work urgent');

      // Empty unfiltered fetch clears 'today' view order without deleting underlying task rows.
      emptyToday = true;
      await store.fetchView({ view: 'today', timezone: 'UTC' });
      expect(await store.readView('today')).toEqual([]);
      expect((await store.readTask('tsk_1'))?.id).toBe('tsk_1');
    });
  });

  describe('paged views (archive & trash) and readTask fallback lifecycle routing', () => {
    it('caches archive page 1 with retention_days, keeps page 2 out of view order, and caches trash rows with deleted_at without touching active views', async () => {
      const { env, store, search, setHandler } = await setup();

      const activeTask = makeTask({ id: 'tsk_active', task_number: 1, title: 'Active board task' });
      const arch1 = makeTask({
        id: 'tsk_arch_1',
        task_number: 2,
        title: 'Archived page 1 task',
        archived_at: '2026-12-20T09:00:00.000Z',
        completed_at: '2026-12-20T08:00:00.000Z',
      });
      const arch2 = makeTask({
        id: 'tsk_arch_2',
        task_number: 3,
        title: 'Archived page 2 task',
        archived_at: '2026-12-19T09:00:00.000Z',
      });
      const trashedTask = makeTask({
        id: 'tsk_trash_1',
        task_number: 4,
        ref: 'T-04',
        title: 'Trashed item',
        deleted_at: '2026-12-21T12:00:00.000Z',
      });

      setHandler((url) => {
        const view = url.searchParams.get('view');
        const after = url.searchParams.get('after');
        if (view === 'board') {
          return jsonResponse({ items: [activeTask], has_more: false, next_cursor: null });
        }
        if (view === 'archive' && !after) {
          return jsonResponse(
            {
              items: [arch1],
              has_more: true,
              next_cursor: 'arch_cur_2',
              retention_days: 30,
            },
            { headers: { 'X-Outpost-Latest-Seq': '200' } },
          );
        }
        if (view === 'archive' && after === 'arch_cur_2') {
          return jsonResponse({
            items: [arch2],
            has_more: false,
            next_cursor: null,
            retention_days: 30,
          });
        }
        if (view === 'trash') {
          return jsonResponse(
            { items: [trashedTask], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '201' } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchView({ view: 'all', timezone: 'UTC' });

      const archPage1Res = await store.fetchPaged({ view: 'archive', timezone: 'UTC' });
      expect(archPage1Res.latestSeq).toBe('200');
      expect(archPage1Res.data.has_more).toBe(true);
      expect(archPage1Res.data.next_cursor).toBe('arch_cur_2');
      expect(archPage1Res.data.retention_days).toBe(30);

      // Page 2 caches arch2 in bulk + FTS without altering archive page 1 view order.
      await store.fetchPaged({ view: 'archive', timezone: 'UTC', cursor: 'arch_cur_2' });

      const cachedArchive = await store.readArchivePage1();
      expect(cachedArchive.items?.map((t) => t.id)).toEqual(['tsk_arch_1']);
      expect(cachedArchive.retention_days).toBe(30);
      expect(cachedArchive.has_more).toBe(false);
      expect(cachedArchive.next_cursor).toBeNull();
      expect((await store.readTask('tsk_arch_2'))?.archived_at).toBe('2026-12-19T09:00:00.000Z');

      // Trash caches deleted_at in bulk + FTS without touching active view order.
      const trashRes = await store.fetchPaged({ view: 'trash', timezone: 'UTC' });
      expect(trashRes.latestSeq).toBe('201');
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_active']);

      const readTrashed = await store.readTask('t-4');
      expect(readTrashed?.id).toBe('tsk_trash_1');
      expect(readTrashed?.deleted_at).toBe('2026-12-21T12:00:00.000Z');

      // Offline FTS search hides trashed task from default search, surfaces under inTrash: true.
      expect(await search.searchTasks('Trashed')).toEqual([]);
      expect((await search.searchTasks('Trashed', { inTrash: true })).map((h) => h.taskId)).toEqual(
        ['tsk_trash_1'],
      );

      // readTask falls back to tasks_search_items when bulk row is absent, preserving deleted_at & archived_at.
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO tasks_search_items (
            task_id, task_number, task_ref, task_ref_search, column_id, title, description,
            priority, archived_at, deleted_at, tags_json, tags_text, waiting_on_json,
            waiting_on_text, updated_at, indexed_at
          ) VALUES
            ('tsk_fts_trash', 88, 'T-88', 'T-88', 'col_inbox', 'FTS Trashed', '', 'high', NULL, '2026-12-22T00:00:00.000Z', '["ops"]', 'ops', '[]', '', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z'),
            ('tsk_fts_arch', 89, 'T-89', 'T-89', 'col_done', 'FTS Archived', '', 'low', '2026-12-22T01:00:00.000Z', NULL, '[]', '', '[]', '', '2026-12-22T01:00:00.000Z', '2026-12-22T01:00:00.000Z')`,
        );
      });

      const fromFtsTrash = await store.readTask('t-88');
      expect(fromFtsTrash?.id).toBe('tsk_fts_trash');
      expect(fromFtsTrash?.deleted_at).toBe('2026-12-22T00:00:00.000Z');
      expect(fromFtsTrash?.tags).toEqual(['ops']);

      const fromFtsArch = await store.readTask('tsk_fts_arch');
      expect(fromFtsArch?.id).toBe('tsk_fts_arch');
      expect(fromFtsArch?.archived_at).toBe('2026-12-22T01:00:00.000Z');
    });
  });

  describe('Calendar Tasks range (readCalendarRange & fetchCalendarRange)', () => {
    it('fetches paginated due_from/due_to ranges and merges bulk + FTS fallback rows cleanly', async () => {
      const { env, store, fgRequests, setHandler } = await setup();

      const due1 = makeTask({
        id: 'tsk_cal_1',
        task_number: 31,
        title: 'Tax filing',
        due_date: '2026-12-25',
      });
      const due2 = makeTask({
        id: 'tsk_cal_2',
        task_number: 32,
        title: 'Year-end review',
        due_date: '2026-12-28',
      });

      setHandler((url) => {
        if (
          url.pathname === '/api/v1/tasks' &&
          url.searchParams.get('due_from') === '2026-12-24' &&
          url.searchParams.get('due_to') === '2026-12-31'
        ) {
          if (!url.searchParams.get('after')) {
            return jsonResponse(
              { items: [due2], has_more: true, next_cursor: 'cal_p2' },
              { headers: { 'X-Outpost-Latest-Seq': '310' } },
            );
          }
          return jsonResponse(
            { items: [due1], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '305' } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Invalid/inverted date ranges return empty without hitting network.
      expect(
        await store.fetchCalendarRange({ from: '2026-12-31', to: '2026-12-01', timezone: 'UTC' }),
      ).toEqual({
        data: [],
        latestSeq: null,
        cacheCommitted: false,
        cacheWriteOutcome: 'skipped',
      });
      expect(fgRequests).toHaveLength(0);

      const res = await store.fetchCalendarRange({
        from: '2026-12-24',
        to: '2026-12-31',
        timezone: 'UTC',
      });
      expect(res.data.map((t) => t.id)).toEqual(['tsk_cal_2', 'tsk_cal_1']);
      expect(res.latestSeq).toBe('305');

      // Seed one FTS-only due task and one archived task to confirm merge + lifecycle filter.
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO tasks_search_items (
            task_id, task_number, task_ref, task_ref_search, column_id, title, description,
            priority, due_date, archived_at, deleted_at, tags_json, tags_text, waiting_on_json,
            waiting_on_text, updated_at, indexed_at
          ) VALUES
            ('tsk_cal_fts', 33, 'T-33', 'T-33', 'col_inbox', 'FTS-only due task', '', 'medium', '2026-12-26', NULL, NULL, '[]', '', '[]', '', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z'),
            ('tsk_cal_arch', 34, 'T-34', 'T-34', 'col_done', 'Archived due task', '', 'none', '2026-12-26', '2026-12-24T00:00:00.000Z', NULL, '[]', '', '[]', '', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`,
        );
      });

      const merged = await store.readCalendarRange({ from: '2026-12-24', to: '2026-12-31' });
      expect(merged.map((t) => t.id)).toEqual(['tsk_cal_1', 'tsk_cal_fts', 'tsk_cal_2']);
    });
  });

  describe('single combined freshness check across bulk + FTS5', () => {
    it('prevents a stale out-of-order response (lower version, even with later timestamp) from overwriting either tasks_cached_items or tasks_search_items', async () => {
      const { env, store, search, setHandler } = await setup();

      const staleFetchGate = createDeferred<void>();
      let detailCallCount = 0;

      const v2Stale = makeTask({
        id: 'tsk_race',
        task_number: 42,
        ref: 'T-42',
        title: 'Stale v2 title',
        description: 'Old stale description',
        version: 2,
        // Intentionally later timestamp to prove `version` takes precedence when present.
        updated_at: '2026-12-25T12:00:00.000Z',
      });
      const v3Fresh = makeTask({
        id: 'tsk_race',
        task_number: 42,
        ref: 'T-42',
        title: 'Fresh v3 title',
        description: 'Latest canonical description',
        version: 3,
        updated_at: '2026-12-25T11:59:00.000Z',
      });

      setHandler(async (url) => {
        if (url.pathname === '/api/v1/tasks/tsk_race') {
          detailCallCount += 1;
          if (detailCallCount === 1) {
            await staleFetchGate.promise;
            return jsonResponse(v2Stale);
          }
          return jsonResponse(v3Fresh);
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Start stale request first, let fresh request overtake and commit first.
      const stalePromise = store.fetchTask({ idOrRef: 'tsk_race', timezone: 'UTC' });
      await flushMicrotasks();
      const freshResult = await store.fetchTask({ idOrRef: 'tsk_race', timezone: 'UTC' });
      expect(freshResult.data.version).toBe(3);

      // Now release stale response.
      staleFetchGate.resolve();
      await stalePromise;

      // Both bulk AND FTS5 must retain v3Fresh (never regressed to v2Stale).
      const cachedBulk = await store.readTask('tsk_race');
      expect(cachedBulk?.version).toBe(3);
      expect(cachedBulk?.title).toBe('Fresh v3 title');

      const ftsRow = await env.cache.withDatabase((db) =>
        db.getFirst<{ title: string; description: string }>(
          'SELECT title, description FROM tasks_search_items WHERE task_id = ?',
          ['tsk_race'],
        ),
      );
      expect(ftsRow).toEqual({
        title: 'Fresh v3 title',
        description: 'Latest canonical description',
      });
      expect(await search.searchTasks('Stale')).toEqual([]);
      expect((await search.searchTasks('canonical')).map((h) => h.taskId)).toEqual(['tsk_race']);
    });

    it('falls back to updated_at across both tables when version is absent', async () => {
      const { env, store, setHandler } = await setup();

      // Seed an FTS-only row (no bulk row yet, so no bulk `version`) with a newer `updated_at`.
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO tasks_search_items (
            task_id, task_number, task_ref, task_ref_search, column_id, title, description,
            priority, tags_json, tags_text, waiting_on_json, waiting_on_text, updated_at, indexed_at
          ) VALUES (
            'tsk_fts_newer', 55, 'T-55', 'T-55', 'col_inbox', 'Newer FTS Title', '',
            'none', '[]', '', '[]', '', '2026-12-25T15:00:00.000Z', '2026-12-25T15:00:00.000Z'
          )`,
        );
      });

      const olderWithoutVersion = makeTask({
        id: 'tsk_fts_newer',
        task_number: 55,
        ref: 'T-55',
        title: 'Older Response Title',
        updated_at: '2026-12-25T14:00:00.000Z',
      });
      const newerWithoutVersion = makeTask({
        id: 'tsk_fts_newer',
        task_number: 55,
        ref: 'T-55',
        title: 'Newest Response Title',
        updated_at: '2026-12-25T16:00:00.000Z',
      });

      let call = 0;
      setHandler(() => {
        call += 1;
        return jsonResponse(call === 1 ? olderWithoutVersion : newerWithoutVersion);
      });

      await store.fetchTask({ idOrRef: 'tsk_fts_newer' });
      // Older response must NOT overwrite the newer FTS row or insert a stale bulk row.
      expect((await store.readTask('tsk_fts_newer'))?.title).toBe('Newer FTS Title');
      const bulkCountAfterStale = await env.cache.withDatabase((db) =>
        db.getFirst<{ count: number }>(
          'SELECT COUNT(*) AS count FROM tasks_cached_items WHERE task_id = ?',
          ['tsk_fts_newer'],
        ),
      );
      expect(bulkCountAfterStale?.count).toBe(0);

      // Newer response updates BOTH bulk and FTS atomically.
      await store.fetchTask({ idOrRef: 'tsk_fts_newer' });
      expect((await store.readTask('tsk_fts_newer'))?.title).toBe('Newest Response Title');
      const ftsAfterNewer = await env.cache.withDatabase((db) =>
        db.getFirst<{ title: string }>('SELECT title FROM tasks_search_items WHERE task_id = ?', [
          'tsk_fts_newer',
        ]),
      );
      expect(ftsAfterNewer?.title).toBe('Newest Response Title');
    });
  });

  describe('HTTP 404 eviction, subtask cascade/pruning & ID/ref tombstone fences', () => {
    it('evicts bulk, cascaded subtasks, view order, FTS5, and recent_opened_items on 404 and blocks stale in-flight resurrection', async () => {
      const { env, store, search, setHandler } = await setup();

      const subChild = makeTask({
        id: 'sub_del',
        task_number: 61,
        ref: 'T-61',
        parent_id: 'tsk_del',
        title: 'Child subtask to cascade',
      });
      const parentDel = makeTask({
        id: 'tsk_del',
        task_number: 60,
        ref: 'T-60',
        title: 'Parent deleted on server',
        subtasks: [subChild],
      });
      const survivor = makeTask({
        id: 'tsk_keep',
        task_number: 62,
        ref: 'T-62',
        title: 'Surviving task',
      });

      const staleViewGate = createDeferred<void>();
      let phase: 'seed' | 'race' | 'post_fence' = 'seed';

      setHandler(async (url) => {
        if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'board') {
          if (phase === 'seed') {
            return jsonResponse({
              items: [parentDel, survivor],
              has_more: false,
              next_cursor: null,
            });
          }
          if (phase === 'race') {
            await staleViewGate.promise;
            return jsonResponse({
              items: [parentDel, survivor],
              has_more: false,
              next_cursor: null,
            });
          }
          return jsonResponse({ items: [survivor], has_more: false, next_cursor: null });
        }
        if (url.pathname === '/api/v1/tasks/tsk_del') {
          if (phase === 'post_fence') {
            return jsonResponse(
              makeTask({
                id: 'tsk_del',
                task_number: 60,
                ref: 'T-60',
                title: 'Restored after 404',
                version: 2,
              }),
            );
          }
          return jsonResponse(
            { error: { code: 'not_found', message: 'Task not found' } },
            { status: 404 },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Seed parent + subtask + survivor + recent_opened_items.
      await store.fetchView({ view: 'all', timezone: 'UTC' });
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
           VALUES
             ('tasks:tsk_del', 'tasks', 'tsk_del', 'Parent deleted on server', '2026-12-25T10:00:00.000Z'),
             ('tasks:sub_del', 'tasks', 'sub_del', 'Child subtask to cascade', '2026-12-25T10:01:00.000Z'),
             ('tasks:tsk_keep', 'tasks', 'tsk_keep', 'Surviving task', '2026-12-25T10:02:00.000Z')`,
        );
      });

      // Start an in-flight fetchView BEFORE the 404 arrives.
      phase = 'race';
      const staleViewPromise = store.fetchView({ view: 'all', timezone: 'UTC' });
      await flushMicrotasks();

      // Trigger HTTP 404 on fetchTask('tsk_del').
      let caughtError: unknown = null;
      try {
        await store.fetchTask({ idOrRef: 'tsk_del', timezone: 'UTC' });
      } catch (err) {
        caughtError = err;
      }
      expect(isAPIError(caughtError) && caughtError.status === 404).toBe(true);

      // Verify immediate atomic eviction across all 4 tables.
      expect(await store.readTask('tsk_del')).toBeNull();
      expect(await store.readTask('sub_del')).toBeNull();
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_keep']);
      expect(await search.searchTasks('Parent deleted')).toEqual([]);
      expect(await search.searchTasks('Child subtask')).toEqual([]);
      const remainingRecents = await env.cache.withDatabase((db) =>
        db.getAll<{ item_id: string }>(
          `SELECT item_id FROM recent_opened_items WHERE pillar = 'tasks' ORDER BY item_id ASC`,
        ),
      );
      expect(remainingRecents.map((r) => r.item_id)).toEqual(['tsk_keep']);

      // Release stale in-flight fetchView -> fenced parentDel + subChild MUST NOT resurrect!
      staleViewGate.resolve();
      await staleViewPromise;

      expect(await store.readTask('tsk_del')).toBeNull();
      expect(await store.readTask('sub_del')).toBeNull();
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_keep']);
      expect(await search.searchTasks('Parent deleted')).toEqual([]);

      // A new fetch started strictly AFTER the 404 supersedes the fence upon commit.
      phase = 'post_fence';
      const restored = await store.fetchTask({ idOrRef: 'tsk_del', timezone: 'UTC' });
      expect(restored.data.title).toBe('Restored after 404');
      expect((await store.readTask('tsk_del'))?.title).toBe('Restored after 404');
    });

    it('prunes a 404-evicted subtask from its surviving parent payload_json', async () => {
      const { store, setHandler } = await setup();

      const subDrop = makeTask({
        id: 'sub_drop',
        task_number: 71,
        parent_id: 'tsk_parent',
        title: 'Drop me',
      });
      const subStay = makeTask({
        id: 'sub_stay',
        task_number: 72,
        parent_id: 'tsk_parent',
        title: 'Keep me',
      });
      const parent = makeTask({
        id: 'tsk_parent',
        task_number: 70,
        title: 'Surviving parent',
        subtasks: [subDrop, subStay],
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'board') {
          return jsonResponse({ items: [parent], has_more: false, next_cursor: null });
        }
        if (url.pathname === '/api/v1/tasks/sub_drop') {
          return jsonResponse(
            { error: { code: 'not_found', message: 'Subtask not found' } },
            { status: 404 },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchView({ view: 'all', timezone: 'UTC' });
      await expect(store.fetchTask({ idOrRef: 'sub_drop' })).rejects.toMatchObject({ status: 404 });

      expect(await store.readTask('sub_drop')).toBeNull();
      const updatedParent = await store.readTask('tsk_parent');
      expect(updatedParent?.subtasks?.map((s) => s.id)).toEqual(['sub_stay']);
    });

    it('fences uncached lowercase T- refs (including single-digit t-7 / T-07) on 404 and blocks stale in-flight fetches', async () => {
      const { store, search, setHandler } = await setup();

      const staleViewGate = createDeferred<void>();
      const staleDetailGate = createDeferred<void>();

      const deletedRefTask = makeTask({
        id: 'tsk_uncached_7',
        task_number: 7,
        ref: 'T-07',
        title: 'Uncached ref ghost task',
      });
      const liveTask = makeTask({
        id: 'tsk_live_8',
        task_number: 8,
        ref: 'T-08',
        title: 'Live visible task',
      });

      setHandler(async (url) => {
        if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'board') {
          await staleViewGate.promise;
          return jsonResponse({
            items: [deletedRefTask, liveTask],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/tasks/tsk_uncached_7') {
          await staleDetailGate.promise;
          return jsonResponse(deletedRefTask);
        }
        if (url.pathname === '/api/v1/tasks/t-7') {
          return jsonResponse(
            { error: { code: 'not_found', message: 'Not found' } },
            { status: 404 },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Both stale fetches start BEFORE the 404 on uncached lowercase ref 't-7'.
      const staleViewPromise = store.fetchView({ view: 'all', timezone: 'UTC' });
      const staleDetailPromise = store.fetchTask({ idOrRef: 'tsk_uncached_7' });
      await flushMicrotasks();

      await expect(store.fetchTask({ idOrRef: 't-7' })).rejects.toMatchObject({ status: 404 });

      staleViewGate.resolve();
      staleDetailGate.resolve();
      await Promise.all([staleViewPromise, staleDetailPromise]);

      // Neither bulk, view order, nor FTS5 may contain 'tsk_uncached_7'; liveTask IS cached.
      expect(await store.readTask('tsk_uncached_7')).toBeNull();
      expect(await store.readTask('T-07')).toBeNull();
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_live_8']);
      expect(await search.searchTasks('ghost')).toEqual([]);
      expect((await search.searchTasks('Live visible')).map((h) => h.taskId)).toEqual([
        'tsk_live_8',
      ]);
    });
  });

  describe('client selection, backgroundCacheWrite, rebuild-generation cancellation & disk-full containment', () => {
    it('routes foreground vs background API clients and commits backgroundCacheWrite in FIFO order', async () => {
      const { env, store, fgRequests, bgRequests, setHandler } = await setup();

      const t1 = makeTask({ id: 'tsk_bg_1', task_number: 1, title: 'Background fetched task' });
      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks/columns') {
          return jsonResponse({ items: [makeStage({ id: 'col_1', name: 'Todo' })] });
        }
        if (url.pathname === '/api/v1/tasks/tsk_bg_1') {
          return jsonResponse(t1);
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchStages({ timezone: 'UTC', client: 'background' });
      expect(bgRequests).toEqual(['/api/v1/tasks/columns?timezone=UTC']);
      expect(fgRequests).toEqual([]);

      const res = await store.fetchTask({
        idOrRef: 'tsk_bg_1',
        timezone: 'UTC',
        backgroundCacheWrite: true,
      });
      expect(res.data.id).toBe('tsk_bg_1');
      expect(fgRequests).toEqual(['/api/v1/tasks/tsk_bg_1?timezone=UTC']);

      await env.core.queue.drain();
      expect((await store.readTask('tsk_bg_1'))?.title).toBe('Background fetched task');
    });

    it('cancels pre-rebuild writes when cache.rebuild() overtakes an in-flight fetch or queued write', async () => {
      const { env, store, setHandler } = await setup();

      const fetchGate = createDeferred<void>();
      const preRebuildTask = makeTask({
        id: 'tsk_pre_rebuild',
        task_number: 99,
        title: 'Must not pollute fresh cache',
      });

      setHandler(async (url) => {
        if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'board') {
          await fetchGate.promise;
          return jsonResponse({ items: [preRebuildTask], has_more: false, next_cursor: null });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const inFlightView = store.fetchView({ view: 'all', timezone: 'UTC' });
      await flushMicrotasks();

      // Trigger a cache.db rebuild (simulating 410 resync or corruption recovery).
      await env.cache.rebuild();
      expect(env.cache.getRebuildGeneration()).toBeGreaterThan(0);

      // Release pre-rebuild response -> write must be discarded cleanly.
      fetchGate.resolve();
      const res = await inFlightView;
      expect(res.data).toHaveLength(1);

      expect(await store.readView('all')).toEqual([]);
      expect(await store.readTask('tsk_pre_rebuild')).toBeNull();
      const ftsCount = await env.cache.withDatabase((db) =>
        db.getFirst<{ count: number }>('SELECT COUNT(*) AS count FROM tasks_search_items'),
      );
      expect(ftsCount?.count).toBe(0);
    });

    it('cancels a queued background write when cache.rebuild() overtakes an active SQLite transaction', async () => {
      const { env, store, setHandler } = await setup();

      const blockerEntered = createDeferred<void>();
      const releaseBlocker = createDeferred<void>();
      const queuedTask = makeTask({
        id: 'tsk_queued_overtaken',
        task_number: 100,
        title: 'Queued before rebuild',
      });

      setHandler(() => jsonResponse({ items: [queuedTask], has_more: false, next_cursor: null }));

      // Hold the SQLite queue busy with a normal transaction while fetchView queues its background write.
      const blockerPromise = env.cache.withTransaction(async () => {
        blockerEntered.resolve();
        await releaseBlocker.promise;
      });
      await blockerEntered.promise;

      const viewRes = await store.fetchView({
        view: 'all',
        timezone: 'UTC',
        backgroundCacheWrite: true,
      });
      expect(viewRes.data).toHaveLength(1);

      // Schedule cache.rebuild() (lifecycle priority overtakes queued background writes!).
      const rebuildPromise = env.cache.rebuild();
      releaseBlocker.resolve();
      await Promise.all([blockerPromise, rebuildPromise]);
      await env.core.queue.drain();

      expect(await store.readView('all')).toEqual([]);
      expect(await store.readTask('tsk_queued_overtaken')).toBeNull();
      const ftsCount = await env.cache.withDatabase((db) =>
        db.getFirst<{ count: number }>('SELECT COUNT(*) AS count FROM tasks_search_items'),
      );
      expect(ftsCount?.count).toBe(0);
    });

    it('handles multi-chunk views (>25 items) and preserves existing stage metadata when fetchTask omits stageMetaById', async () => {
      const { store, search, setHandler } = await setup();

      const manyTasks = Array.from({ length: 30 }, (_, idx) =>
        makeTask({
          id: `tsk_bulk_${String(idx + 1).padStart(2, '0')}`,
          task_number: idx + 1,
          column_id: 'col_inbox',
          position: `p${String(idx + 1).padStart(2, '0')}`,
          title: `Bulk item ${idx + 1}`,
          version: 1,
        }),
      );
      const enrichedFirst = makeTask({
        ...manyTasks[0]!,
        title: 'Bulk item 1 enriched',
        description: 'Detailed notes added',
        version: 2,
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'board') {
          return jsonResponse({ items: manyTasks, has_more: false, next_cursor: null });
        }
        if (url.pathname === '/api/v1/tasks/tsk_bulk_01') {
          return jsonResponse(enrichedFirst);
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchView({
        view: 'all',
        timezone: 'UTC',
        stageMetaById: { col_inbox: { name: 'Inbox', role: 'inbox' } },
      });
      const readAll = await store.readView('all');
      expect(readAll).toHaveLength(30);
      expect(readAll[0]?.id).toBe('tsk_bulk_01');
      expect(readAll[29]?.id).toBe('tsk_bulk_30');

      // Enrich task 1 via fetchTask without stageMetaById -> keeps existing Inbox column_name in FTS.
      await store.fetchTask({ idOrRef: 'tsk_bulk_01' });
      const hits = await search.searchTasks('Detailed notes');
      expect(hits).toHaveLength(1);
      expect(hits[0]?.taskId).toBe('tsk_bulk_01');
      expect(hits[0]?.columnName).toBe('Inbox');
    });

    it('contains SQLITE_FULL with per-run DiskFullGuard without wiping prior view order and recovers on subsequent stateless writes', async () => {
      const { env, store, setHandler } = await setup();

      const existingTask = makeTask({
        id: 'tsk_existing',
        task_number: 1,
        title: 'Already cached',
      });
      const newTask = makeTask({
        id: 'tsk_new',
        task_number: 2,
        title: 'New task during disk full',
      });
      const recoveredTask = makeTask({
        id: 'tsk_recovered',
        task_number: 3,
        title: 'Recovered after space returns',
      });

      let mode: 'seed' | 'full' | 'recover' = 'seed';
      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'board') {
          if (mode === 'seed') {
            return jsonResponse({ items: [existingTask], has_more: false, next_cursor: null });
          }
          if (mode === 'full') {
            return jsonResponse({ items: [newTask], has_more: false, next_cursor: null });
          }
          return jsonResponse({ items: [recoveredTask], has_more: false, next_cursor: null });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Seed valid cached view first.
      await store.fetchView({ view: 'all', timezone: 'UTC' });
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_existing']);

      // Inject SQLITE_FULL during next fetchView with a per-run DiskFullGuard.
      mode = 'full';
      const guard = env.ctx.createDiskFullGuard();
      env.sqlite.failNextTransaction(
        Object.assign(new Error('SQLITE_FULL: database or disk is full'), { code: 'SQLITE_FULL' }),
      );

      const resDuringFull = await store.fetchView({
        view: 'all',
        timezone: 'UTC',
        diskFullGuard: guard,
      });
      // Live response still returned cleanly; guard latched; prior view order preserved.
      expect(resDuringFull.data.map((t) => t.id)).toEqual(['tsk_new']);
      expect(guard.isDiskFull()).toBe(true);
      expect(env.diskFullErrors.length).toBeGreaterThanOrEqual(1);
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_existing']);

      // Once space returns, a stateless write (no tripped guard) resumes caching normally.
      mode = 'recover';
      await store.fetchView({ view: 'all', timezone: 'UTC' });
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_recovered']);
    });

    it('contains non-disk-full SQLite errors (database is locked) during fetchView and fetchStages without rejecting the live server response', async () => {
      const { env, store, backgroundErrors, setHandler } = await setup();

      const liveStage = makeStage({ id: 'col_live', name: 'Live Stage' });
      const liveTask = makeTask({ id: 'tsk_live_locked', task_number: 1, title: 'Live Task' });

      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks/columns') {
          return jsonResponse(
            { items: [liveStage] },
            { headers: { 'X-Outpost-Latest-Seq': '401' } },
          );
        }
        if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'board') {
          return jsonResponse(
            { items: [liveTask], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '402' } },
          );
        }
        if (url.pathname === '/api/v1/tasks/tsk_unauth') {
          return jsonResponse({ error: { code: 'unauthorized' } }, { status: 401 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
      const stagesRes = await store.fetchStages({ timezone: 'UTC' });
      expect(stagesRes).toEqual({
        data: [liveStage],
        latestSeq: '401',
        cacheCommitted: false,
        cacheWriteOutcome: 'failed',
      });

      env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
      const viewRes = await store.fetchView({ view: 'all', timezone: 'UTC' });
      expect(viewRes.data.map((t) => t.id)).toEqual(['tsk_live_locked']);
      expect(viewRes.latestSeq).toBe('402');
      expect(viewRes.cacheCommitted).toBe(false);
      expect(viewRes.cacheWriteOutcome).toBe('failed');
      expect(backgroundErrors).toHaveLength(2);

      // Actual API/network errors still propagate untouched.
      await expect(store.fetchTask({ idOrRef: 'tsk_unauth' })).rejects.toMatchObject({
        status: 401,
      });
    });

    it('blocks regression when FTS updated_at is strictly newer than bulk even if incoming version > bulk version, and compares trimmed ISO fractional timestamps numerically', async () => {
      const { env, store, setHandler } = await setup();

      const bulkV3 = makeTask({
        id: 'tsk_fts_ahead',
        task_number: 51,
        ref: 'T-51',
        title: 'Bulk v3 at 03:00',
        version: 3,
        updated_at: '2026-12-25T03:00:00Z',
      });
      const incomingV4StaleVsFts = makeTask({
        id: 'tsk_fts_ahead',
        task_number: 51,
        ref: 'T-51',
        title: 'Incoming v4 at 04:00 (older than FTS 05:00)',
        version: 4,
        updated_at: '2026-12-25T04:00:00Z',
      });

      const fractionalNewer = makeTask({
        id: 'tsk_frac',
        task_number: 52,
        ref: 'T-52',
        title: 'Half-second newer',
        version: 1,
        updated_at: '2026-12-25T10:00:00.5Z',
      });
      const fractionalOlder = makeTask({
        id: 'tsk_frac',
        task_number: 52,
        ref: 'T-52',
        title: 'Whole-second older (trimmed zeros)',
        version: 1,
        updated_at: '2026-12-25T10:00:00Z',
      });

      let aheadCall = 0;
      let fracCall = 0;
      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks/tsk_fts_ahead') {
          aheadCall += 1;
          return jsonResponse(aheadCall === 1 ? bulkV3 : incomingV4StaleVsFts);
        }
        if (url.pathname === '/api/v1/tasks/tsk_frac') {
          fracCall += 1;
          return jsonResponse(fracCall === 1 ? fractionalNewer : fractionalOlder);
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Seed bulk + FTS at v3 (03:00), then advance FTS independently to 05:00.
      await store.fetchTask({ idOrRef: 'tsk_fts_ahead' });
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `UPDATE tasks_search_items
           SET title = 'Newer FTS at 05:00', updated_at = '2026-12-25T05:00:00Z'
           WHERE task_id = 'tsk_fts_ahead'`,
        );
      });

      // Incoming v4 (04:00) must NOT regress either table below FTS 05:00.
      await store.fetchTask({ idOrRef: 'tsk_fts_ahead' });
      expect((await store.readTask('tsk_fts_ahead'))?.title).toBe('Bulk v3 at 03:00');
      const ftsRow = await env.cache.withDatabase((db) =>
        db.getFirst<{ title: string; updated_at: string }>(
          'SELECT title, updated_at FROM tasks_search_items WHERE task_id = ?',
          ['tsk_fts_ahead'],
        ),
      );
      expect(ftsRow).toEqual({
        title: 'Newer FTS at 05:00',
        updated_at: '2026-12-25T05:00:00Z',
      });

      // Go trimmed fractional zeros: `...00Z` must compare OLDER than `...00.5Z` (not lexicographically newer).
      await store.fetchTask({ idOrRef: 'tsk_frac' });
      await store.fetchTask({ idOrRef: 'tsk_frac' });
      expect((await store.readTask('tsk_frac'))?.title).toBe('Half-second newer');
    });

    it('survives and self-heals a corrupt payload_json row in tasks_cached_items without failing the chunk', async () => {
      const { env, store, setHandler } = await setup();

      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO tasks_cached_items (
            task_id, task_ref, task_ref_lower, column_id, position, tags_json,
            payload_json, updated_at, cached_at
          ) VALUES (
            'tsk_corrupt', 'T-90', 't-90', 'col_inbox', 'a0', '[]',
            '{not-valid-json', '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
          )`,
        );
      });

      const healed = makeTask({
        id: 'tsk_corrupt',
        task_number: 90,
        ref: 'T-90',
        title: 'Self-healed task',
        version: 1,
        updated_at: '2026-12-25T00:00:00.000Z',
      });
      const healthy = makeTask({
        id: 'tsk_healthy',
        task_number: 91,
        ref: 'T-91',
        title: 'Sibling task in same chunk',
      });

      setHandler(() =>
        jsonResponse({ items: [healed, healthy], has_more: false, next_cursor: null }),
      );

      await store.fetchView({ view: 'all', timezone: 'UTC' });
      expect((await store.readTask('tsk_corrupt'))?.title).toBe('Self-healed task');
      expect((await store.readTask('tsk_healthy'))?.title).toBe('Sibling task in same chunk');
    });

    it('preserves cached embedded subtasks when a non-embedding view (Today) refreshes the same version without subtasks', async () => {
      const { store, setHandler } = await setup();

      const sub1 = makeTask({
        id: 'sub_keep_1',
        task_number: 101,
        parent_id: 'tsk_with_subs',
        title: 'Subtask 1',
      });
      const parentWithSubs = makeTask({
        id: 'tsk_with_subs',
        task_number: 100,
        title: 'Parent with subtasks',
        due_date: '2026-12-25',
        version: 2,
        updated_at: '2026-12-25T09:00:00.000Z',
        subtasks: [sub1],
      });
      const parentWithoutSubsField: TaskResource = {
        ...parentWithSubs,
        subtasks: undefined,
      };

      setHandler((url) => {
        const view = url.searchParams.get('view');
        if (view === 'board') {
          return jsonResponse({ items: [parentWithSubs], has_more: false, next_cursor: null });
        }
        if (view === 'today') {
          return jsonResponse({
            items: [parentWithoutSubsField],
            has_more: false,
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchView({ view: 'all', timezone: 'UTC' });
      expect((await store.readTask('tsk_with_subs'))?.subtasks?.map((s) => s.id)).toEqual([
        'sub_keep_1',
      ]);

      await store.fetchView({ view: 'today', timezone: 'UTC' });
      expect((await store.readTask('tsk_with_subs'))?.subtasks?.map((s) => s.id)).toEqual([
        'sub_keep_1',
      ]);
      expect((await store.readView('today'))[0]?.subtasks?.map((s) => s.id)).toEqual([
        'sub_keep_1',
      ]);
    });

    it('excludes a subtask whose parent_id is fenced from both bulk upserts and tasks_cached_view_order', async () => {
      const { env, store, setHandler } = await setup();

      const dueSubtask = makeTask({
        id: 'sub_due_today',
        task_number: 201,
        parent_id: 'tsk_fenced_parent',
        title: 'Orphaned due subtask',
        due_date: '2026-12-25',
      });
      const liveToday = makeTask({
        id: 'tsk_live_today',
        task_number: 202,
        title: 'Live due today',
        due_date: '2026-12-25',
      });

      const gate = createDeferred<void>();
      setHandler(async () => {
        await gate.promise;
        return jsonResponse({
          items: [dueSubtask, liveToday],
          has_more: false,
          next_cursor: null,
        });
      });

      const inFlight = store.fetchView({ view: 'today', timezone: 'UTC' });
      await flushMicrotasks();

      // Fence ONLY the parent ID synchronously while Today view fetch is in flight.
      env.core.fences.fenceId('tasks', 'tsk_fenced_parent');

      gate.resolve();
      await inFlight;

      expect(await store.readTask('sub_due_today')).toBeNull();
      expect((await store.readView('today')).map((t) => t.id)).toEqual(['tsk_live_today']);
      const viewOrderRows = await env.cache.withDatabase((db) =>
        db.getAll<{ task_id: string }>(
          `SELECT task_id FROM tasks_cached_view_order WHERE view_name = 'today'`,
        ),
      );
      expect(viewOrderRows.map((r) => r.task_id)).toEqual(['tsk_live_today']);
    });

    it('preserves existing tasks_cached_view_order when >2,048 fences overflow evictedFloorEpoch during an in-flight fetchView', async () => {
      const { env, store, setHandler } = await setup();

      const existing = makeTask({
        id: 'tsk_cached_before_overflow',
        task_number: 1,
        title: 'Cached before overflow',
      });
      const incoming = makeTask({
        id: 'tsk_dropped_by_overflow',
        task_number: 2,
        title: 'Dropped by fence overflow',
      });

      const gate = createDeferred<void>();
      let call = 0;
      setHandler(async () => {
        call += 1;
        if (call === 1) {
          return jsonResponse({ items: [existing], has_more: false, next_cursor: null });
        }
        await gate.promise;
        return jsonResponse({ items: [incoming], has_more: false, next_cursor: null });
      });

      await store.fetchView({ view: 'all', timezone: 'UTC' });
      expect((await store.readView('all')).map((t) => t.id)).toEqual([
        'tsk_cached_before_overflow',
      ]);

      const inFlight = store.fetchView({ view: 'all', timezone: 'UTC' });
      await flushMicrotasks();

      // Overflow the default 2,048 per-App fence cap so evictedFloorEpoch > fetchToken.
      for (let i = 0; i < 2_060; i += 1) {
        env.core.fences.fenceId('tasks', `tsk_churn_${i}`);
      }

      gate.resolve();
      await inFlight;

      // Incoming task was dropped AND existing cached view order was NOT wiped to empty.
      expect(await store.readTask('tsk_dropped_by_overflow')).toBeNull();
      expect((await store.readView('all')).map((t) => t.id)).toEqual([
        'tsk_cached_before_overflow',
      ]);
    });

    it('aligns parent_id from SQLite column on readTask, excludes bulk-present tasks from readCalendarRange FTS fallback, and supports backgroundCacheWrite on 404 eviction', async () => {
      const { env, store, setHandler } = await setup();

      const movedOutOfRange = makeTask({
        id: 'tsk_moved_due',
        task_number: 301,
        title: 'Moved out of range',
        due_date: '2026-12-26',
        parent_id: 'tsk_old_parent',
      });

      let detailPhase: 'seed' | '404' = 'seed';
      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks/tsk_moved_due') {
          if (detailPhase === 'seed') {
            return jsonResponse(movedOutOfRange);
          }
          return jsonResponse({ error: { code: 'not_found' } }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchTask({ idOrRef: 'tsk_moved_due' });

      // Simulate in-place column reparent (promoted to top-level: parent_id = NULL) and due_date moved out of range.
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `UPDATE tasks_cached_items
           SET parent_id = NULL, due_date = '2027-01-15'
           WHERE task_id = 'tsk_moved_due'`,
        );
      });

      // readTask reflects cleared parent_id from SQLite column.
      const promoted = await store.readTask('tsk_moved_due');
      expect(promoted?.parent_id).toBeUndefined();

      // Even though tasks_search_items still has due_date='2026-12-26', readCalendarRange must NOT resurface it.
      const range = await store.readCalendarRange({ from: '2026-12-24', to: '2026-12-31' });
      expect(range).toEqual([]);

      // 404 with backgroundCacheWrite: true engages fence synchronously, rejects immediately, and evicts asynchronously.
      detailPhase = '404';
      const tokenBefore404 = env.core.fences.captureFetchToken();
      await expect(
        store.fetchTask({ idOrRef: 'tsk_moved_due', backgroundCacheWrite: true }),
      ).rejects.toMatchObject({ status: 404 });
      expect(env.core.fences.isIdFenced('tasks', 'tsk_moved_due', tokenBefore404)).toBe(true);

      await env.core.queue.drain();
      expect(await store.readTask('tsk_moved_due')).toBeNull();
    });

    it('reconciles older tasks_cached_items rows with strictly newer deleted_at/archived_at in tasks_search_items while ignoring older search rows', async () => {
      const { env, store } = await setup();

      await store.upsertCachedTasks([
        makeTask({
          id: 'tsk_stale_bulk_trash',
          task_number: 401,
          title: 'Stale active bulk row',
          updated_at: '2026-12-19T08:00:00.000Z',
        }),
        makeTask({
          id: 'tsk_stale_bulk_arch',
          task_number: 402,
          title: 'Stale active bulk row for archive',
          updated_at: '2026-12-19T08:00:00.000Z',
        }),
        makeTask({
          id: 'tsk_newer_bulk_restored',
          task_number: 403,
          title: 'Newer active bulk row',
          updated_at: '2026-12-19T16:00:00.000Z',
        }),
      ]);

      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `UPDATE tasks_search_items
           SET deleted_at = '2026-12-19T14:00:00.000Z', updated_at = '2026-12-19T14:00:00.000Z'
           WHERE task_id = 'tsk_stale_bulk_trash'`,
        );
        await tx.run(
          `UPDATE tasks_search_items
           SET archived_at = '2026-12-19T14:00:00.000Z', updated_at = '2026-12-19T14:00:00.000Z'
           WHERE task_id = 'tsk_stale_bulk_arch'`,
        );
        await tx.run(
          `UPDATE tasks_search_items
           SET deleted_at = '2026-12-19T10:00:00.000Z', updated_at = '2026-12-19T10:00:00.000Z'
           WHERE task_id = 'tsk_newer_bulk_restored'`,
        );
      });

      expect((await store.readTask('t-401'))?.deleted_at).toBe('2026-12-19T14:00:00.000Z');
      expect((await store.readTask('tsk_stale_bulk_trash'))?.deleted_at).toBe(
        '2026-12-19T14:00:00.000Z',
      );
      expect((await store.readTask('t-402'))?.archived_at).toBe('2026-12-19T14:00:00.000Z');
      expect((await store.readTask('t-403'))?.deleted_at).toBeUndefined();
    });
  });
});
