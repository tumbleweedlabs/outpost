/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import { getDeviceTimeZone } from '../../calendar-primitives/timezone';
import type { AppTooOldDetails } from '../../core/contracts';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import { createDiskFullGuard } from '../../storage/disk-full';
import type {
  TaskColumnResource,
  TaskCountsResource,
  TaskResource,
  TaskTagCountResource,
} from '../../tasks/types';
import {
  createDeferred,
  createStoreCoreTestContext,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createOfflineSearchStore } from '../search';
import {
  createTasksReadThroughStore,
  DEFAULT_PAGED_TASKS_LIMIT,
  isValidPushReference,
  parseTaskPushUrl,
  resolveTaskPushTarget,
  type TasksPrefetchStepEvent,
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

interface PrefetchHarness {
  readonly env: StoreCoreTestContext;
  readonly store: TasksReadThroughStore;
  readonly search: ReturnType<typeof createOfflineSearchStore>;
  readonly fgRequests: string[];
  readonly bgRequests: string[];
  setHandler(
    fn: (
      url: URL,
      init: RequestInit | undefined,
      client: 'fg' | 'bg',
    ) => Promise<Response> | Response,
  ): void;
}

async function createPrefetchHarness(options?: {
  readonly preferences?: Partial<AppPreferencesSnapshot>;
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
}): Promise<PrefetchHarness> {
  const fgRequests: string[] = [];
  const bgRequests: string[] = [];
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

  const store = createTasksReadThroughStore({
    core: env.core,
    apiClient,
    backgroundApiClient,
    getPreferences: options?.getPreferences ?? env.ctx.getPreferences,
  });
  const search = createOfflineSearchStore({ cache: env.cache });

  return {
    env,
    store,
    search,
    fgRequests,
    bgRequests,
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('tasks-push-target pure parser (#1693)', () => {
  it('resolves structured Task fields, relative paths, item links, and deep links while rejecting non-task or malformed targets', () => {
    expect(resolveTaskPushTarget({ target_kind: 'task', target_id: 'tsk_42' })).toEqual({
      kind: 'task',
      id: 'tsk_42',
    });
    expect(resolveTaskPushTarget({ targetKind: 'TASK', targetId: 'T-07' })).toEqual({
      kind: 'task',
      id: 'T-07',
    });
    expect(resolveTaskPushTarget({ url: '/tasks/T-42?from=push' })).toEqual({
      kind: 'task',
      id: 'T-42',
    });
    expect(resolveTaskPushTarget({ url: '/tasks/task/tsk%5F99' })).toEqual({
      kind: 'task',
      id: 'tsk_99',
    });
    expect(resolveTaskPushTarget({ url: 'outpost-item://task/T-12?source=push' })).toEqual({
      kind: 'task',
      id: 'T-12',
    });
    expect(
      resolveTaskPushTarget({
        url: 'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-55&instance=https%3A%2F%2Foutpost.example.test',
      }),
    ).toEqual({
      kind: 'task',
      id: 'T-55',
    });
    expect(
      resolveTaskPushTarget({
        url: 'com.tumbleweedlabs.outpost.dev://open?path=%2Ftasks%2Ftask%2Ftsk_dev',
      }),
    ).toEqual({
      kind: 'task',
      id: 'tsk_dev',
    });

    // Rejects explicit non-task kinds even when a task-looking URL is also present.
    expect(
      resolveTaskPushTarget({
        target_kind: 'calendar_event',
        target_id: 'evt_1',
        url: '/tasks/T-42',
      }),
    ).toBeNull();
    expect(
      resolveTaskPushTarget({
        target_kind: 'mail_message',
        target_id: 'msg_1',
      }),
    ).toBeNull();

    // Rejects non-task URLs, invalid instance origins, and malformed IDs/references.
    expect(parseTaskPushUrl('/mail/messages/msg_1')).toBeNull();
    expect(parseTaskPushUrl('outpost-item://note/not_1')).toBeNull();
    expect(parseTaskPushUrl('mailto:alice@example.test')).toBeNull();
    expect(
      parseTaskPushUrl(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-1&instance=https%3A%2F%2Fuser%3Apass%40evil.test',
      ),
    ).toBeNull();
    expect(
      parseTaskPushUrl(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-1&instance=javascript:alert(1)',
      ),
    ).toBeNull();
    expect(parseTaskPushUrl('/tasks/bad id')).toBeNull();
    expect(parseTaskPushUrl('/tasks/bad#frag')).toBeNull();

    expect(isValidPushReference('prf_task_001')).toBe(true);
    expect(isValidPushReference('')).toBe(false);
    expect(isValidPushReference('   ')).toBe(false);
    expect(isValidPushReference('prf/slash')).toBe(false);
    expect(isValidPushReference('prf?query')).toBe(false);
    expect(isValidPushReference('prf space')).toBe(false);
  });
});

describe('TasksReadThroughStore — prefetchBackground & warmReminderPush (#1693)', () => {
  const contexts: StoreCoreTestContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  function setupStandardPrefetchHandler(harness: PrefetchHarness) {
    const stages: TaskColumnResource[] = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'z0' }),
    ];
    const counts: TaskCountsResource = {
      today_count: 1,
      due_today_count: 1,
      overdue_count: 0,
      upcoming_count: 1,
    };
    const tags: TaskTagCountResource[] = [{ path: 'finance', count: 2 }];
    const todayTask = makeTask({
      id: 'tsk_today',
      task_number: 1,
      ref: 'T-01',
      column_id: 'col_inbox',
      title: 'Buy coffee beans',
      due_date: '2026-12-24',
      tags: ['finance'],
    });
    const upcomingTask = makeTask({
      id: 'tsk_upcoming',
      task_number: 2,
      ref: 'T-02',
      column_id: 'col_inbox',
      title: 'Renew passport',
      due_date: '2026-12-28',
    });
    const archivedTask = makeTask({
      id: 'tsk_archive',
      task_number: 3,
      ref: 'T-03',
      column_id: 'col_done',
      title: 'Filed quarterly taxes',
      completed_at: '2026-12-10T10:00:00.000Z',
      archived_at: '2026-12-11T10:00:00.000Z',
    });

    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/tasks/columns') {
        return jsonResponse({ items: stages }, { headers: { 'X-Outpost-Latest-Seq': '101' } });
      }
      if (url.pathname === '/api/v1/tasks/counts') {
        return jsonResponse(counts, { headers: { 'X-Outpost-Latest-Seq': '102' } });
      }
      if (url.pathname === '/api/v1/tasks/tags') {
        return jsonResponse({ items: tags }, { headers: { 'X-Outpost-Latest-Seq': '103' } });
      }
      if (url.pathname === '/api/v1/tasks') {
        const view = url.searchParams.get('view');
        if (view === 'today') {
          return jsonResponse(
            { items: [todayTask], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '104' } },
          );
        }
        if (view === 'upcoming') {
          return jsonResponse(
            { items: [upcomingTask], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '105' } },
          );
        }
        if (view === 'board') {
          return jsonResponse(
            { items: [todayTask, upcomingTask], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '106' } },
          );
        }
        if (view === 'archive') {
          // Return has_more=true to prove prefetch fetches Archive page 1 ONLY (never page 2).
          return jsonResponse(
            {
              items: [archivedTask],
              has_more: true,
              next_cursor: 'cur_archive_p2',
              retention_days: 90,
            },
            { headers: { 'X-Outpost-Latest-Seq': '107' } },
          );
        }
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });

    return { stages, counts, tags, todayTask, upcomingTask, archivedTask };
  }

  it('prefetchBackground executes all 7 steps in order on backgroundApiClient, emits incremental onStep after SQLite commit, and resolves timezone from preferences or override', async () => {
    const harness = await createPrefetchHarness({
      preferences: { calendar_timezone: 'America/New_York' },
    });
    contexts.push(harness.env);
    setupStandardPrefetchHandler(harness);

    const observedSteps: {
      readonly label: string;
      readonly latestSeq: string | null;
      readonly cachedReady: boolean;
    }[] = [];

    const result = await harness.store.prefetchBackground({
      now: '2026-12-24T12:00:00.000Z',
      onStep: async (step: TasksPrefetchStepEvent) => {
        if (step.kind === 'stages') {
          const cached = await harness.store.readStages();
          observedSteps.push({
            label: 'stages',
            latestSeq: step.latestSeq,
            cachedReady: cached.length === 2,
          });
        } else if (step.kind === 'counts') {
          const cached = await harness.store.readCounts();
          observedSteps.push({
            label: 'counts',
            latestSeq: step.latestSeq,
            cachedReady: cached?.today_count === 1 && cached?.upcoming_count === 1,
          });
        } else if (step.kind === 'tags') {
          const cached = await harness.store.readTags();
          observedSteps.push({
            label: 'tags',
            latestSeq: step.latestSeq,
            cachedReady: cached.length === 1 && cached[0]?.path === 'finance',
          });
        } else if (step.kind === 'view') {
          const cached = await harness.store.readView(step.view);
          observedSteps.push({
            label: `view:${step.view}`,
            latestSeq: step.latestSeq,
            cachedReady: cached.length === step.items.length,
          });
        } else if (step.kind === 'archive') {
          const cached = await harness.store.readArchivePage1();
          observedSteps.push({
            label: 'archive',
            latestSeq: step.latestSeq,
            cachedReady:
              (cached.items ?? []).length === 1 &&
              cached.retention_days === 90 &&
              step.limit === DEFAULT_PAGED_TASKS_LIMIT,
          });
        }
      },
    });

    expect(result).toEqual({
      status: 'completed',
      timezone: 'America/New_York',
      stagesCount: 2,
      todayCount: 1,
      upcomingCount: 1,
      allCount: 2,
      archiveCount: 1,
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    });

    // Strictly uses backgroundApiClient (zero foreground client requests).
    expect(harness.fgRequests).toEqual([]);
    expect(harness.bgRequests).toEqual([
      '/api/v1/tasks/columns?timezone=America%2FNew_York',
      '/api/v1/tasks/counts?timezone=America%2FNew_York',
      '/api/v1/tasks/tags',
      '/api/v1/tasks?view=today&timezone=America%2FNew_York&limit=200',
      '/api/v1/tasks?view=upcoming&timezone=America%2FNew_York&limit=200',
      '/api/v1/tasks?view=board&timezone=America%2FNew_York&limit=200',
      '/api/v1/tasks?view=archive&timezone=America%2FNew_York&limit=50',
    ]);

    // Every onStep emitted in order with exact latestSeq AFTER SQLite commit.
    expect(observedSteps).toEqual([
      { label: 'stages', latestSeq: '101', cachedReady: true },
      { label: 'counts', latestSeq: '102', cachedReady: true },
      { label: 'tags', latestSeq: '103', cachedReady: true },
      { label: 'view:today', latestSeq: '104', cachedReady: true },
      { label: 'view:upcoming', latestSeq: '105', cachedReady: true },
      { label: 'view:all', latestSeq: '106', cachedReady: true },
      { label: 'archive', latestSeq: '107', cachedReady: true },
    ]);

    // Stage metadata from step 1 flowed into FTS5 offline search rows.
    const hits = await harness.search.searchTasks('coffee', { today: '2026-12-24' });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      taskId: 'tsk_today',
      columnId: 'col_inbox',
      columnName: 'Inbox',
      columnRole: 'inbox',
    });

    // Explicit timezone override takes precedence over preferences and normalizes aliases.
    harness.bgRequests.length = 0;
    const overrideRes = await harness.store.prefetchBackground({ timezone: 'US/Pacific' });
    expect(overrideRes.timezone).toBe('America/Los_Angeles');
    expect(harness.bgRequests[0]).toBe('/api/v1/tasks/columns?timezone=America%2FLos_Angeles');
  });

  it('prefetchBackground falls back to device timezone when preferences omit timezone or reject', async () => {
    const harness = await createPrefetchHarness({
      getPreferences: async () => {
        throw new Error('preferences unavailable');
      },
    });
    contexts.push(harness.env);
    setupStandardPrefetchHandler(harness);

    const res = await harness.store.prefetchBackground();
    expect(res.status).toBe('completed');
    expect(res.timezone).toBe(getDeviceTimeZone());
  });

  it('prefetchBackground preserves partial progress & emitted steps on mid-run abort, foreground deferral, 426, and 401', async () => {
    // 1. Mid-run abort after Today completes preserves Stages + Today and stops Upcoming/All/Archive.
    const abortHarness = await createPrefetchHarness();
    contexts.push(abortHarness.env);
    setupStandardPrefetchHandler(abortHarness);

    const abortController = new AbortController();
    const emittedOnAbort: string[] = [];
    const abortRes = await abortHarness.store.prefetchBackground({
      timezone: 'UTC',
      signal: abortController.signal,
      onStep: (step) => {
        emittedOnAbort.push(step.kind === 'view' ? `view:${step.view}` : step.kind);
        if (step.kind === 'view' && step.view === 'today') {
          abortController.abort();
        }
      },
    });
    expect(abortRes).toEqual({
      status: 'aborted',
      timezone: 'UTC',
      stagesCount: 2,
      todayCount: 1,
      upcomingCount: 0,
      allCount: 0,
      archiveCount: 0,
      stoppedOnDiskFull: false,
      aborted: true,
      failedSteps: [],
    });
    expect(emittedOnAbort).toEqual(['stages', 'counts', 'tags', 'view:today']);
    expect(abortHarness.bgRequests).toHaveLength(4);
    expect(await abortHarness.store.readView('today')).toHaveLength(1);
    expect(await abortHarness.store.readView('upcoming')).toEqual([]);

    // 2. Foreground deferral before entry skips all HTTP calls; mid-run deferral stops cleanly.
    const fgHarness = await createPrefetchHarness();
    contexts.push(fgHarness.env);
    setupStandardPrefetchHandler(fgHarness);

    const immediateFg = await fgHarness.store.prefetchBackground({
      timezone: 'UTC',
      isForeground: () => true,
    });
    expect(immediateFg.status).toBe('deferred_foreground');
    expect(fgHarness.bgRequests).toEqual([]);

    let movedToForeground = false;
    const midFg = await fgHarness.store.prefetchBackground({
      timezone: 'UTC',
      isForeground: () => movedToForeground,
      onStep: (step) => {
        if (step.kind === 'stages') {
          movedToForeground = true;
        }
      },
    });
    expect(midFg.status).toBe('deferred_foreground');
    expect(midFg.stagesCount).toBe(2);
    expect(midFg.todayCount).toBe(0);
    expect(fgHarness.bgRequests).toHaveLength(1);

    // 3. HTTP 426 app_too_old mid-run invokes onAppTooOld with minMobileProtocolRevision and stops immediately.
    const tooOldHarness = await createPrefetchHarness();
    contexts.push(tooOldHarness.env);
    const appTooOldCalls: AppTooOldDetails[] = [];
    tooOldHarness.setHandler((url) => {
      if (url.pathname === '/api/v1/tasks/columns') {
        return jsonResponse({ items: [makeStage({ id: 'col_1', name: 'Inbox' })] });
      }
      if (url.pathname === '/api/v1/tasks/counts') {
        return jsonResponse(
          { code: 'app_too_old', min_mobile_protocol_revision: 5 },
          { status: 426 },
        );
      }
      throw new Error(`Should not fetch after 426: ${url.pathname}`);
    });
    const res426 = await tooOldHarness.store.prefetchBackground({
      timezone: 'UTC',
      onAppTooOld: (details) => appTooOldCalls.push(details),
    });
    expect(res426.status).toBe('app_too_old');
    expect(res426.stagesCount).toBe(1);
    expect(appTooOldCalls).toEqual([{ minMobileProtocolRevision: 5 }]);

    // 4. HTTP 401 unauthorized stops remaining steps immediately.
    const unauthHarness = await createPrefetchHarness();
    contexts.push(unauthHarness.env);
    unauthHarness.setHandler((url) => {
      if (url.pathname === '/api/v1/tasks/columns') {
        return jsonResponse({ items: [makeStage({ id: 'col_1', name: 'Inbox' })] });
      }
      if (url.pathname === '/api/v1/tasks/counts') {
        return jsonResponse({ code: 'unauthorized' }, { status: 401 });
      }
      throw new Error(`Should not fetch after 401: ${url.pathname}`);
    });
    const res401 = await unauthHarness.store.prefetchBackground({ timezone: 'UTC' });
    expect(res401.status).toBe('unauthorized');
    expect(res401.stagesCount).toBe(1);
    expect(res401.todayCount).toBe(0);
  });

  it('prefetchBackground stops cleanly on SQLITE_FULL mid-run or inside onStep without permanently latching the session', async () => {
    const harness = await createPrefetchHarness();
    contexts.push(harness.env);
    setupStandardPrefetchHandler(harness);

    // Fail the 4th SQLite transaction (during `view:today` after stages, counts, tags committed).
    harness.env.sqlite.resetCounts();
    harness.env.sqlite.failOnTransactionNumber(
      4,
      Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 }),
    );
    const emitted: string[] = [];
    const diskFullRes = await harness.store.prefetchBackground({
      timezone: 'UTC',
      onStep: (step) => {
        emitted.push(step.kind === 'view' ? `view:${step.view}` : step.kind);
      },
    });
    expect(diskFullRes).toEqual({
      status: 'disk_full',
      timezone: 'UTC',
      stagesCount: 2,
      todayCount: 0,
      upcomingCount: 0,
      allCount: 0,
      archiveCount: 0,
      stoppedOnDiskFull: true,
      aborted: false,
      failedSteps: [],
    });
    expect(emitted).toEqual(['stages', 'counts', 'tags']);
    expect(harness.env.diskFullErrors).toHaveLength(1);
    // Upcoming, Board, and Archive were never requested after disk-full tripped.
    expect(harness.bgRequests).toHaveLength(4);

    // Once space returns, a new prefetchBackground run succeeds cleanly (session not latched).
    harness.bgRequests.length = 0;
    const recoveredRes = await harness.store.prefetchBackground({ timezone: 'UTC' });
    expect(recoveredRes.status).toBe('completed');
    expect(recoveredRes.todayCount).toBe(1);
    expect(recoveredRes.archiveCount).toBe(1);

    // Disk-full thrown inside caller's onStep snapshot persistence also halts cleanly.
    harness.bgRequests.length = 0;
    const onStepDiskFullRes = await harness.store.prefetchBackground({
      timezone: 'UTC',
      onStep: (step) => {
        if (step.kind === 'stages') {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
      },
    });
    expect(onStepDiskFullRes.status).toBe('disk_full');
    expect(onStepDiskFullRes.stoppedOnDiskFull).toBe(true);
    expect(harness.bgRequests).toHaveLength(1);
  });

  it('prefetchBackground discards stale pre-rebuild writes and halts when cache.rebuild() overtakes an in-flight step', async () => {
    const harness = await createPrefetchHarness();
    contexts.push(harness.env);

    const todayEntered = createDeferred<void>();
    const releaseToday = createDeferred<void>();
    const stages = [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })];
    const todayTask = makeTask({ id: 'tsk_stale', task_number: 1, title: 'Pre-rebuild task' });

    harness.setHandler(async (url) => {
      if (url.pathname === '/api/v1/tasks/columns') {
        return jsonResponse({ items: stages });
      }
      if (url.pathname === '/api/v1/tasks/counts') {
        return jsonResponse({
          today_count: 1,
          due_today_count: 1,
          overdue_count: 0,
          upcoming_count: 0,
        });
      }
      if (url.pathname === '/api/v1/tasks/tags') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'today') {
        todayEntered.resolve();
        await releaseToday.promise;
        return jsonResponse({ items: [todayTask], has_more: false, next_cursor: null });
      }
      throw new Error(`Should not fetch after rebuild: ${url.pathname}${url.search}`);
    });

    const emitted: string[] = [];
    const runPromise = harness.store.prefetchBackground({
      timezone: 'UTC',
      onStep: (step) => {
        emitted.push(step.kind === 'view' ? `view:${step.view}` : step.kind);
      },
    });

    await todayEntered.promise;
    // Rebuild cache.db while `view=today` HTTP fetch is in flight.
    await harness.env.cache.rebuild();
    releaseToday.resolve();

    const res = await runPromise;
    expect(res.status).toBe('stale_generation');
    expect(res.todayCount).toBe(0);
    expect(emitted).toEqual(['stages', 'counts', 'tags']);

    // Fresh rebuilt cache.db contains ZERO pre-rebuild rows.
    expect(await harness.store.readTask('tsk_stale')).toBeNull();
    expect(await harness.store.readView('today')).toEqual([]);
    expect(await harness.store.readStages()).toEqual([]);
  });

  it('warmReminderPush warms the reminded Task detail FIRST, then Stages, counts, Today, and Upcoming with incremental onStep', async () => {
    const harness = await createPrefetchHarness({
      preferences: { calendar_timezone: 'Europe/London' },
    });
    contexts.push(harness.env);

    const remindedTask = makeTask({
      id: 'tsk_rem_1',
      task_number: 42,
      ref: 'T-42',
      column_id: 'col_todo',
      title: 'File quarterly taxes',
      due_date: '2026-12-24',
      due_time: '15:00',
    });
    const upcomingTask = makeTask({
      id: 'tsk_up_1',
      task_number: 43,
      ref: 'T-43',
      column_id: 'col_todo',
      title: 'Book dentist',
      due_date: '2026-12-27',
    });

    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_task_001') {
        expect(url.searchParams.get('type')).toBe('task_reminder');
        return jsonResponse({
          type: 'task_reminder',
          event_type: 'task_reminder',
          id: 'tsk_rem_1',
          reference: 'prf_task_001',
          target_kind: 'task',
          target_id: 'tsk_rem_1',
          title: 'File quarterly taxes',
          body: 'Task reminder',
          url: '/tasks/T-42',
          tag: 'outpost-task-tsk_rem_1',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/tasks/tsk_rem_1') {
        return jsonResponse(remindedTask, { headers: { 'X-Outpost-Latest-Seq': '201' } });
      }
      if (url.pathname === '/api/v1/tasks/columns') {
        return jsonResponse(
          { items: [makeStage({ id: 'col_todo', name: 'To Do', role: 'inbox' })] },
          { headers: { 'X-Outpost-Latest-Seq': '202' } },
        );
      }
      if (url.pathname === '/api/v1/tasks/counts') {
        return jsonResponse(
          { today_count: 1, due_today_count: 1, overdue_count: 0, upcoming_count: 1 },
          { headers: { 'X-Outpost-Latest-Seq': '203' } },
        );
      }
      if (url.pathname === '/api/v1/tasks') {
        const view = url.searchParams.get('view');
        if (view === 'today') {
          return jsonResponse(
            { items: [remindedTask], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '204' } },
          );
        }
        if (view === 'upcoming') {
          return jsonResponse(
            { items: [upcomingTask], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '205' } },
          );
        }
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });

    const stepOrder: string[] = [];
    let taskReadableOnStep = false;
    const res = await harness.store.warmReminderPush({
      reference: 'prf_task_001',
      onStep: async (step) => {
        if (step.kind === 'task') {
          stepOrder.push(`task:${step.resolvedTaskId}:${step.latestSeq}`);
          const cached = await harness.store.readTask('T-42');
          taskReadableOnStep = cached?.id === 'tsk_rem_1';
        } else if (step.kind === 'view') {
          stepOrder.push(`view:${step.view}:${step.latestSeq}`);
        } else {
          stepOrder.push(`${step.kind}:${step.latestSeq}`);
        }
      },
    });

    expect(res).toEqual({
      status: 'completed',
      timezone: 'Europe/London',
      reference: 'prf_task_001',
      resolvedTaskId: 'tsk_rem_1',
      notificationResolved: false,
      taskCached: true,
      stagesCount: 1,
      todayCount: 1,
      upcomingCount: 1,
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    });
    expect(taskReadableOnStep).toBe(true);

    // Exact request order: push reference -> reminded Task detail FIRST -> columns -> counts -> today -> upcoming.
    expect(harness.fgRequests).toEqual([]);
    expect(harness.bgRequests).toEqual([
      '/api/v1/push/notifications/prf_task_001?type=task_reminder',
      '/api/v1/tasks/tsk_rem_1?timezone=Europe%2FLondon',
      '/api/v1/tasks/columns?timezone=Europe%2FLondon',
      '/api/v1/tasks/counts?timezone=Europe%2FLondon',
      '/api/v1/tasks?view=today&timezone=Europe%2FLondon&limit=200',
      '/api/v1/tasks?view=upcoming&timezone=Europe%2FLondon&limit=200',
    ]);
    expect(stepOrder).toEqual([
      'task:tsk_rem_1:201',
      'stages:202',
      'counts:203',
      'view:today:204',
      'view:upcoming:205',
    ]);

    expect((await harness.store.readTask('tsk_rem_1'))?.title).toBe('File quarterly taxes');
    expect((await harness.store.readStages()).map((s) => s.id)).toEqual(['col_todo']);
    expect((await harness.store.readView('today')).map((t) => t.id)).toEqual(['tsk_rem_1']);
    expect((await harness.store.readView('upcoming')).map((t) => t.id)).toEqual(['tsk_up_1']);
  });

  it('warmReminderPush handles not_found (404/410 & invalid ref), resolved notifications, and deleted task detail 404 cleanly', async () => {
    const harness = await createPrefetchHarness();
    contexts.push(harness.env);

    // 1. Invalid reference returns not_found with zero HTTP requests.
    const invalidRes = await harness.store.warmReminderPush({ reference: 'bad/ref' });
    expect(invalidRes.status).toBe('not_found');
    expect(harness.bgRequests).toEqual([]);

    // 2. 404 & 410 on push reference still warms views, then returns status 'not_found'.
    for (const status of [404, 410] as const) {
      harness.bgRequests.length = 0;
      harness.setHandler((url) => {
        if (url.pathname.startsWith('/api/v1/push/notifications/')) {
          return jsonResponse({ code: 'not_found' }, { status });
        }
        if (url.pathname === '/api/v1/tasks/columns') {
          return jsonResponse({ items: [makeStage({ id: 'col_1', name: 'Inbox' })] });
        }
        if (url.pathname === '/api/v1/tasks/counts') {
          return jsonResponse({
            today_count: 0,
            due_today_count: 0,
            overdue_count: 0,
            upcoming_count: 0,
          });
        }
        if (url.pathname === '/api/v1/tasks') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        return jsonResponse({ code: 'not_found' }, { status: 404 });
      });
      const res = await harness.store.warmReminderPush({
        reference: `prf_${status}`,
        timezone: 'UTC',
      });
      expect(res.status).toBe('not_found');
      expect(res.taskCached).toBe(false);
      expect(res.stagesCount).toBe(1);
      expect(harness.bgRequests).toEqual([
        `/api/v1/push/notifications/prf_${status}?type=task_reminder`,
        '/api/v1/tasks/columns?timezone=UTC',
        '/api/v1/tasks/counts?timezone=UTC',
        '/api/v1/tasks?view=today&timezone=UTC&limit=200',
        '/api/v1/tasks?view=upcoming&timezone=UTC&limit=200',
      ]);
    }

    // 3. Resolved notification skips Task detail fetch and warms views cleanly.
    harness.bgRequests.length = 0;
    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_resolved') {
        return jsonResponse({
          type: 'task_reminder',
          id: 'tsk_done',
          target_kind: 'task',
          target_id: 'tsk_done',
          title: 'Done',
          body: 'Resolved',
          url: '/tasks/T-10',
          tag: 'tag',
          resolved: true,
        });
      }
      if (url.pathname === '/api/v1/tasks/columns') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/tasks/counts') {
        return jsonResponse({
          today_count: 0,
          due_today_count: 0,
          overdue_count: 0,
          upcoming_count: 0,
        });
      }
      if (url.pathname === '/api/v1/tasks') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const resolvedRes = await harness.store.warmReminderPush({
      reference: 'prf_resolved',
      timezone: 'UTC',
    });
    expect(resolvedRes.status).toBe('completed');
    expect(resolvedRes.notificationResolved).toBe(true);
    expect(resolvedRes.resolvedTaskId).toBe('tsk_done');
    expect(resolvedRes.taskCached).toBe(false);

    // 4. URL-only target (`/tasks/T-88`) where task detail returns 404 evicts cached row without marking failed.
    await harness.store.upsertCachedTasks([
      makeTask({ id: 'tsk_88', task_number: 88, ref: 'T-88', title: 'Deleted remotely' }),
    ]);
    expect(await harness.store.readTask('T-88')).not.toBeNull();

    harness.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_url_only') {
        return jsonResponse({
          type: 'task_reminder',
          id: '',
          target_id: '',
          title: 'Deleted',
          body: 'Reminder',
          url: '/tasks/T-88',
          tag: 'tag',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/tasks/T-88') {
        return jsonResponse({ code: 'not_found' }, { status: 404 });
      }
      if (url.pathname === '/api/v1/tasks/columns') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/tasks/counts') {
        return jsonResponse({
          today_count: 0,
          due_today_count: 0,
          overdue_count: 0,
          upcoming_count: 0,
        });
      }
      if (url.pathname === '/api/v1/tasks') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    const detail404Res = await harness.store.warmReminderPush({
      reference: 'prf_url_only',
      timezone: 'UTC',
    });
    expect(detail404Res.status).toBe('completed');
    expect(detail404Res.resolvedTaskId).toBe('T-88');
    expect(detail404Res.taskCached).toBe(false);
    expect(detail404Res.failedSteps).toEqual([]);
    expect(await harness.store.readTask('T-88')).toBeNull();
  });

  it('warmReminderPush handles 426 app_too_old, 401 unauthorized, foreground deferral, abort, disk-full, and rebuild-generation safety', async () => {
    // 1. 426 app_too_old on push reference parses min_mobile_protocol_revision and invokes onAppTooOld.
    const h426 = await createPrefetchHarness();
    contexts.push(h426.env);
    const tooOldEvents: AppTooOldDetails[] = [];
    h426.setHandler(() =>
      jsonResponse({ code: 'app_too_old', min_mobile_protocol_revision: 3 }, { status: 426 }),
    );
    const res426 = await h426.store.warmReminderPush({
      reference: 'prf_426',
      timezone: 'UTC',
      onAppTooOld: (d) => tooOldEvents.push(d),
    });
    expect(res426.status).toBe('app_too_old');
    expect(tooOldEvents).toEqual([{ minMobileProtocolRevision: 3 }]);

    // 2. 401 unauthorized on push reference returns 'unauthorized'.
    const h401 = await createPrefetchHarness();
    contexts.push(h401.env);
    h401.setHandler(() => jsonResponse({ code: 'unauthorized' }, { status: 401 }));
    const res401 = await h401.store.warmReminderPush({ reference: 'prf_401', timezone: 'UTC' });
    expect(res401.status).toBe('unauthorized');

    // 3. Foreground deferral skips all HTTP requests immediately.
    const hFg = await createPrefetchHarness();
    contexts.push(hFg.env);
    const resFg = await hFg.store.warmReminderPush({
      reference: 'prf_fg',
      isForeground: () => true,
    });
    expect(resFg.status).toBe('deferred_foreground');
    expect(hFg.bgRequests).toEqual([]);

    // 4. Mid-run abort right after reminded Task detail preserves taskCached=true and skips Stages/views.
    const hAbort = await createPrefetchHarness();
    contexts.push(hAbort.env);
    const abortCtrl = new AbortController();
    hAbort.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_abort') {
        return jsonResponse({
          type: 'task_reminder',
          id: 'tsk_hot',
          target_kind: 'task',
          target_id: 'tsk_hot',
          title: 'Hot task',
          body: 'Now',
          url: '/tasks/T-05',
          tag: 'tag',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/tasks/tsk_hot') {
        return jsonResponse(makeTask({ id: 'tsk_hot', task_number: 5, title: 'Hot task' }));
      }
      throw new Error(`Should not fetch after abort: ${url.pathname}`);
    });
    const resAbort = await hAbort.store.warmReminderPush({
      reference: 'prf_abort',
      timezone: 'UTC',
      signal: abortCtrl.signal,
      onStep: (step) => {
        if (step.kind === 'task') {
          abortCtrl.abort();
        }
      },
    });
    expect(resAbort.status).toBe('aborted');
    expect(resAbort.aborted).toBe(true);
    expect(resAbort.taskCached).toBe(true);
    expect(resAbort.stagesCount).toBe(0);
    expect((await hAbort.store.readTask('tsk_hot'))?.title).toBe('Hot task');

    // 5. Disk-full during reminded Task write halts immediately with status 'disk_full'.
    const hFull = await createPrefetchHarness();
    contexts.push(hFull.env);
    const perRunGuard = createDiskFullGuard();
    hFull.env.sqlite.failNextTransaction(
      Object.assign(new Error('SQLITE_FULL: database or disk is full'), { code: 'SQLITE_FULL' }),
    );
    hFull.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_full') {
        return jsonResponse({
          type: 'task_reminder',
          id: 'tsk_full',
          target_kind: 'task',
          target_id: 'tsk_full',
          title: 'Full disk task',
          body: 'Now',
          url: '/tasks/T-06',
          tag: 'tag',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/tasks/tsk_full') {
        return jsonResponse(makeTask({ id: 'tsk_full', task_number: 6 }));
      }
      throw new Error(`Should not fetch after disk_full: ${url.pathname}`);
    });
    const resFull = await hFull.store.warmReminderPush({
      reference: 'prf_full',
      timezone: 'UTC',
      diskFullGuard: perRunGuard,
    });
    expect(resFull.status).toBe('disk_full');
    expect(resFull.stoppedOnDiskFull).toBe(true);
    expect(resFull.taskCached).toBe(false);
    expect(perRunGuard.isDiskFull()).toBe(true);

    // 6. Rebuild-generation safety: cache.rebuild() during task detail fetch discards pre-rebuild write and stops.
    const hRebuild = await createPrefetchHarness();
    contexts.push(hRebuild.env);
    const detailEntered = createDeferred<void>();
    const releaseDetail = createDeferred<void>();
    hRebuild.setHandler(async (url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_rebuild') {
        return jsonResponse({
          type: 'task_reminder',
          id: 'tsk_rebuild',
          target_kind: 'task',
          target_id: 'tsk_rebuild',
          title: 'Stale task',
          body: 'Now',
          url: '/tasks/T-09',
          tag: 'tag',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/tasks/tsk_rebuild') {
        detailEntered.resolve();
        await releaseDetail.promise;
        return jsonResponse(makeTask({ id: 'tsk_rebuild', task_number: 9, title: 'Stale task' }));
      }
      throw new Error(`Should not fetch after rebuild: ${url.pathname}`);
    });
    const rebuildSteps: string[] = [];
    const rebuildPromise = hRebuild.store.warmReminderPush({
      reference: 'prf_rebuild',
      timezone: 'UTC',
      onStep: (step) => {
        rebuildSteps.push(step.kind);
      },
    });
    await detailEntered.promise;
    await hRebuild.env.cache.rebuild();
    releaseDetail.resolve();

    const resRebuild = await rebuildPromise;
    expect(resRebuild.status).toBe('stale_generation');
    expect(resRebuild.taskCached).toBe(false);
    expect(rebuildSteps).toEqual([]);
    expect(await hRebuild.store.readTask('tsk_rebuild')).toBeNull();
  });

  it('handles non-fatal step errors, shouldAbort/teardownSignal, and warmReminderPush mid-run foreground/426/detail.id fallback', async () => {
    // 1. Best-effort counts/tags 500 does not fail run; view:upcoming 500 records failure while continuing all/archive.
    const hErr = await createPrefetchHarness();
    contexts.push(hErr.env);
    const todayTask = makeTask({ id: 'tsk_ok', task_number: 1, title: 'Still works' });
    const archivedTask = makeTask({
      id: 'tsk_arch_ok',
      task_number: 2,
      archived_at: '2026-12-10T00:00:00.000Z',
    });
    hErr.setHandler((url) => {
      if (url.pathname === '/api/v1/tasks/columns') {
        return jsonResponse({ items: [makeStage({ id: 'col_1', name: 'Inbox' })] });
      }
      if (url.pathname === '/api/v1/tasks/counts' || url.pathname === '/api/v1/tasks/tags') {
        return jsonResponse({ code: 'internal_error' }, { status: 500 });
      }
      if (url.pathname === '/api/v1/tasks') {
        const view = url.searchParams.get('view');
        if (view === 'upcoming') {
          return jsonResponse({ code: 'internal_error' }, { status: 500 });
        }
        if (view === 'archive') {
          return jsonResponse({ items: [archivedTask], has_more: false, next_cursor: null });
        }
        return jsonResponse({ items: [todayTask], has_more: false, next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    const errRes = await hErr.store.prefetchBackground({ timezone: 'UTC' });
    expect(errRes).toMatchObject({
      status: 'failed',
      stagesCount: 1,
      todayCount: 1,
      upcomingCount: 0,
      allCount: 1,
      archiveCount: 1,
      failedSteps: ['view:upcoming'],
    });

    // 2. shouldAbort callback and session teardownSignal stop remaining prefetch steps cleanly.
    const hTeardown = await createPrefetchHarness();
    contexts.push(hTeardown.env);
    setupStandardPrefetchHandler(hTeardown);
    let stopNow = false;
    const shouldAbortRes = await hTeardown.store.prefetchBackground({
      timezone: 'UTC',
      shouldAbort: () => stopNow,
      onStep: (step) => {
        if (step.kind === 'counts') {
          stopNow = true;
        }
      },
    });
    expect(shouldAbortRes.status).toBe('aborted');
    expect(shouldAbortRes.stagesCount).toBe(2);
    expect(shouldAbortRes.todayCount).toBe(0);

    hTeardown.env.teardownAbortController.abort();
    hTeardown.bgRequests.length = 0;
    const teardownRes = await hTeardown.store.prefetchBackground({ timezone: 'UTC' });
    expect(teardownRes.status).toBe('aborted');
    expect(hTeardown.bgRequests).toEqual([]);

    // 3. warmReminderPush detail.id fallback + mid-run foreground deferral after task detail.
    const hMidFg = await createPrefetchHarness();
    contexts.push(hMidFg.env);
    let foregrounded = false;
    hMidFg.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_legacy_id') {
        return jsonResponse({
          type: 'task_reminder',
          id: 'tsk_legacy',
          target_id: '',
          title: 'Legacy push',
          body: 'Now',
          url: '',
          tag: 'tag',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/tasks/tsk_legacy') {
        return jsonResponse(makeTask({ id: 'tsk_legacy', task_number: 11, title: 'Legacy task' }));
      }
      throw new Error(`Should not fetch after foreground deferral: ${url.pathname}`);
    });
    const midFgRes = await hMidFg.store.warmReminderPush({
      reference: 'prf_legacy_id',
      timezone: 'UTC',
      isForeground: () => foregrounded,
      onStep: (step) => {
        if (step.kind === 'task') {
          foregrounded = true;
        }
      },
    });
    expect(midFgRes.status).toBe('deferred_foreground');
    expect(midFgRes.resolvedTaskId).toBe('tsk_legacy');
    expect(midFgRes.taskCached).toBe(true);
    expect(midFgRes.stagesCount).toBe(0);

    // 4. warmReminderPush 426 on a later step (stages) still notifies onAppTooOld and stops immediately.
    const hLate426 = await createPrefetchHarness();
    contexts.push(hLate426.env);
    const lateTooOld: AppTooOldDetails[] = [];
    hLate426.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_late_426') {
        return jsonResponse({
          type: 'task_reminder',
          id: 'tsk_late',
          target_kind: 'task',
          target_id: 'tsk_late',
          title: 'Late 426',
          body: 'Now',
          url: '/tasks/T-12',
          tag: 'tag',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/tasks/tsk_late') {
        return jsonResponse(makeTask({ id: 'tsk_late', task_number: 12 }));
      }
      if (url.pathname === '/api/v1/tasks/columns') {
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
      onAppTooOld: (d) => lateTooOld.push(d),
    });
    expect(late426Res.status).toBe('app_too_old');
    expect(late426Res.taskCached).toBe(true);
    expect(lateTooOld).toEqual([{ minMobileProtocolRevision: 9 }]);
  });

  it('preserves post-commit abort step counts/onStep, fails accurately on SQLITE_BUSY writes, and aborts slow getPreferences immediately', async () => {
    // 1. Abort firing immediately as Today's SQLite write commits still records todayCount + emits onStep, then stops.
    let shouldAbortNow = false;
    const hPostCommit = await createPrefetchHarness();
    contexts.push(hPostCommit.env);
    setupStandardPrefetchHandler(hPostCommit);

    // Flip `shouldAbort` inside Today's transaction callback (after tx #4 starts, right as Today commits).
    let txStarted = 0;
    const origWithTx = hPostCommit.env.cache.withTransaction.bind(hPostCommit.env.cache);
    const wrappedWithTx: typeof hPostCommit.env.cache.withTransaction = async (fn, opts) => {
      txStarted += 1;
      const current = txStarted;
      const res = await origWithTx(fn, opts);
      if (current === 4) {
        // 1=stages, 2=counts, 3=tags, 4=view:today committed -> abort fires right as Today commits!
        shouldAbortNow = true;
      }
      return res;
    };
    (
      hPostCommit.env.cache as { withTransaction: typeof hPostCommit.env.cache.withTransaction }
    ).withTransaction = wrappedWithTx;

    const postCommitSteps: string[] = [];
    const postCommitRes = await hPostCommit.store.prefetchBackground({
      timezone: 'UTC',
      shouldAbort: () => shouldAbortNow,
      onStep: (step) => {
        postCommitSteps.push(step.kind === 'view' ? `view:${step.view}` : step.kind);
      },
    });
    expect(postCommitRes).toEqual({
      status: 'aborted',
      timezone: 'UTC',
      stagesCount: 2,
      todayCount: 1,
      upcomingCount: 0,
      allCount: 0,
      archiveCount: 0,
      stoppedOnDiskFull: false,
      aborted: true,
      failedSteps: [],
    });
    expect(postCommitSteps).toEqual(['stages', 'counts', 'tags', 'view:today']);
    expect(hPostCommit.bgRequests).toHaveLength(4);
    expect(await hPostCommit.store.readView('today')).toHaveLength(1);

    // 1b. Session teardownSignal firing right as Today's SQLite write commits MUST suppress
    // onStep so post-signout steps never write into QueryClient.
    const hTeardownPostCommit = await createPrefetchHarness();
    contexts.push(hTeardownPostCommit.env);
    setupStandardPrefetchHandler(hTeardownPostCommit);
    let teardownTxStarted = 0;
    const origTeardownWithTx = hTeardownPostCommit.env.cache.withTransaction.bind(
      hTeardownPostCommit.env.cache,
    );
    (
      hTeardownPostCommit.env.cache as {
        withTransaction: typeof hTeardownPostCommit.env.cache.withTransaction;
      }
    ).withTransaction = async (fn, opts) => {
      teardownTxStarted += 1;
      const current = teardownTxStarted;
      const res = await origTeardownWithTx(fn, opts);
      if (current === 4) {
        hTeardownPostCommit.env.teardownAbortController.abort();
      }
      return res;
    };
    const teardownPostCommitSteps: string[] = [];
    const teardownPostCommitRes = await hTeardownPostCommit.store.prefetchBackground({
      timezone: 'UTC',
      onStep: (step) => {
        teardownPostCommitSteps.push(step.kind === 'view' ? `view:${step.view}` : step.kind);
      },
    });
    expect(teardownPostCommitRes.status).toBe('aborted');
    expect(teardownPostCommitRes.todayCount).toBe(0);
    expect(teardownPostCommitSteps).toEqual(['stages', 'counts', 'tags']);

    // 2. SQLITE_BUSY on Stages write in prefetchBackground does NOT count stages or emit bogus onStep.
    const hBusyPrefetch = await createPrefetchHarness();
    contexts.push(hBusyPrefetch.env);
    setupStandardPrefetchHandler(hBusyPrefetch);
    hBusyPrefetch.env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));

    const busyPrefetchSteps: string[] = [];
    const busyPrefetchRes = await hBusyPrefetch.store.prefetchBackground({
      timezone: 'UTC',
      onStep: (step) => {
        busyPrefetchSteps.push(step.kind === 'view' ? `view:${step.view}` : step.kind);
      },
    });
    expect(busyPrefetchRes.status).toBe('failed');
    expect(busyPrefetchRes.stagesCount).toBe(0);
    expect(busyPrefetchRes.todayCount).toBe(1);
    expect(busyPrefetchRes.failedSteps).toEqual(['stages']);
    expect(busyPrefetchSteps).not.toContain('stages');
    expect(busyPrefetchSteps).toContain('view:today');

    // 3. SQLITE_BUSY on reminded Task write in warmReminderPush leaves taskCached=false, records failure, and emits no bogus task onStep.
    const hBusyPush = await createPrefetchHarness();
    contexts.push(hBusyPush.env);
    hBusyPush.setHandler((url) => {
      if (url.pathname === '/api/v1/push/notifications/prf_busy') {
        return jsonResponse({
          type: 'task_reminder',
          id: 'tsk_busy',
          target_kind: 'task',
          target_id: 'tsk_busy',
          title: 'Busy task',
          body: 'Now',
          url: '/tasks/T-77',
          tag: 'tag',
          resolved: false,
        });
      }
      if (url.pathname === '/api/v1/tasks/tsk_busy') {
        return jsonResponse(makeTask({ id: 'tsk_busy', task_number: 77, title: 'Busy task' }));
      }
      if (url.pathname === '/api/v1/tasks/columns') {
        return jsonResponse({ items: [makeStage({ id: 'col_1', name: 'Inbox' })] });
      }
      if (url.pathname === '/api/v1/tasks/counts') {
        return jsonResponse({
          today_count: 0,
          due_today_count: 0,
          overdue_count: 0,
          upcoming_count: 0,
        });
      }
      if (url.pathname === '/api/v1/tasks') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      return jsonResponse({ code: 'not_found' }, { status: 404 });
    });
    hBusyPush.env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));

    const busyPushSteps: string[] = [];
    const busyPushRes = await hBusyPush.store.warmReminderPush({
      reference: 'prf_busy',
      timezone: 'UTC',
      onStep: (step) => {
        busyPushSteps.push(step.kind === 'view' ? `view:${step.view}` : step.kind);
      },
    });
    expect(busyPushRes.status).toBe('failed');
    expect(busyPushRes.taskCached).toBe(false);
    expect(busyPushRes.stagesCount).toBe(1);
    expect(busyPushRes.failedSteps).toEqual(['tasks:detail:tsk_busy']);
    expect(busyPushSteps).not.toContain('task');
    expect(busyPushSteps).toEqual(['stages', 'counts', 'view:today', 'view:upcoming']);

    // 4. Slow getPreferences() races against signal abort and stops immediately without waiting for preferences to resolve.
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
  });
});
