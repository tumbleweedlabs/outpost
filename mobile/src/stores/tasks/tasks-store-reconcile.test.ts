/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import { openCacheDatabase, serializeCacheFtsWrite } from '../../storage/cache-db';
import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';
import { listRecentOpenedItems, recordRecentOpenedItem } from '../../storage/recent-activity';
import type { SqliteDatabase, SqliteDatabaseDriver } from '../../storage/types';
import type { TaskColumnResource, TaskResource } from '../../tasks/types';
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
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createOfflineSearchStore } from '../search';
import {
  createTasksReadThroughStore,
  TASKS_CACHED_STAGES_KEY,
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

interface ReconcileHarness {
  readonly env: StoreCoreTestContext;
  readonly store: TasksReadThroughStore;
  readonly search: ReturnType<typeof createOfflineSearchStore>;
  readonly backgroundErrors: unknown[];
  setHandler(fn: (url: URL, init: RequestInit | undefined) => Promise<Response> | Response): void;
}

async function createHarness(): Promise<ReconcileHarness> {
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
    backgroundErrors,
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('TasksReadThroughStore — local projections, search-hit ingestion & sync reconciliation (#1692)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(): Promise<ReconcileHarness> {
    const h = await createHarness();
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()!.cleanup();
    }
  });

  describe('Slice 1: upsertCachedTasks, evictViewOrder & captureFenceToken', () => {
    it('upserts top-level + nested subtasks into bulk and FTS5 with combined freshness checks and fence enforcement', async () => {
      const { env, store, search } = await setup();

      const sub = makeTask({
        id: 'tsk_sub_1',
        task_number: 2,
        ref: 'T-02',
        parent_id: 'tsk_parent_1',
        title: 'Nested Subtask Alpha',
        description: 'Rich subtask details',
        version: 2,
        updated_at: '2026-12-20T12:00:00.000Z',
      });
      const parent = makeTask({
        id: 'tsk_parent_1',
        task_number: 1,
        ref: 'T-01',
        title: 'Parent Task Alpha',
        description: 'Rich parent details',
        tags: ['work/mobile'],
        version: 2,
        updated_at: '2026-12-20T12:00:00.000Z',
        subtasks: [sub],
      });

      const first = await store.upsertCachedTasks([parent], {
        stageMetaById: { col_inbox: { name: 'Inbox', role: 'inbox' } },
      });
      expect(first.ok).toBe(true);
      expect(first.writtenCount).toBe(2);
      expect(first.skippedStaleCount).toBe(0);

      expect((await store.readTask('tsk_parent_1'))?.title).toBe('Parent Task Alpha');
      expect((await store.readTask('t-2'))?.title).toBe('Nested Subtask Alpha');
      expect((await store.readSubtasks('tsk_parent_1')).map((t) => t.id)).toEqual(['tsk_sub_1']);

      const hits = await search.searchTasks('Alpha');
      expect(hits.map((h) => h.taskId).sort()).toEqual(['tsk_parent_1', 'tsk_sub_1']);
      expect(hits.find((h) => h.taskId === 'tsk_parent_1')?.columnName).toBe('Inbox');

      // Stale lower-version upsert is rejected by the combined freshness check by default.
      const stale = await store.upsertCachedTasks([
        makeTask({
          id: 'tsk_parent_1',
          task_number: 1,
          title: 'Stale Parent Title',
          version: 1,
          updated_at: '2026-12-20T13:00:00.000Z',
        }),
      ]);
      expect(stale.ok).toBe(true);
      expect(stale.writtenCount).toBe(0);
      expect(stale.skippedStaleCount).toBe(1);
      expect((await store.readTask('tsk_parent_1'))?.title).toBe('Parent Task Alpha');

      // Explicit bypassFreshnessCheck allows a local projection to force-write when needed.
      const forced = await store.upsertCachedTasks(
        [
          makeTask({
            id: 'tsk_parent_1',
            task_number: 1,
            title: 'Forced Local Title',
            version: 1,
            updated_at: '2026-12-20T13:00:00.000Z',
          }),
        ],
        { bypassFreshnessCheck: true },
      );
      expect(forced.ok).toBe(true);
      expect(forced.writtenCount).toBe(1);
      expect((await store.readTask('tsk_parent_1'))?.title).toBe('Forced Local Title');

      // Pre-captured fenceToken blocks fenced IDs while a fresh post-fence upsert supersedes the fence.
      const preFenceToken = store.captureFenceToken();
      env.core.fences.fenceId('tasks', 'tsk_fenced');

      const blocked = await store.upsertCachedTasks(
        [makeTask({ id: 'tsk_fenced', task_number: 9, title: 'Should Not Land' })],
        { fetchToken: preFenceToken },
      );
      expect(blocked.ok).toBe(true);
      expect(blocked.writtenCount).toBe(0);
      expect(await store.readTask('tsk_fenced')).toBeNull();

      const freshPostFence = await store.upsertCachedTasks([
        makeTask({ id: 'tsk_fenced', task_number: 9, title: 'Explicit Local Recreate' }),
      ]);
      expect(freshPostFence.ok).toBe(true);
      expect(freshPostFence.writtenCount).toBe(1);
      expect((await store.readTask('tsk_fenced'))?.title).toBe('Explicit Local Recreate');
      expect(env.core.fences.isIdFenced('tasks', 'tsk_fenced', preFenceToken)).toBe(false);
    });

    it('evictViewOrder removes specified view order rows without deleting underlying bulk or FTS5 rows', async () => {
      const { store, search, setHandler } = await setup();

      const t1 = makeTask({ id: 'tsk_1', task_number: 1, title: 'View Order One' });
      const t2 = makeTask({ id: 'tsk_2', task_number: 2, title: 'View Order Two' });
      const stages = [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })];
      expect(stages).toHaveLength(1);

      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks') {
          const view = url.searchParams.get('view');
          if (view === 'board' || view === 'today' || view === 'upcoming') {
            return jsonResponse({ items: [t1, t2], has_more: false, next_cursor: null });
          }
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchView({ view: 'all', timezone: 'UTC' });
      await store.fetchView({ view: 'today', timezone: 'UTC' });
      await store.fetchView({ view: 'upcoming', timezone: 'UTC' });

      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);
      expect((await store.readView('today')).map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);
      expect((await store.readView('upcoming')).map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);

      // Remove a single task from ['all', 'today'] only.
      const singleRes = await store.evictViewOrder(['all', 'today'], { taskIds: ['tsk_1'] });
      expect(singleRes.ok).toBe(true);
      expect(singleRes.removedCount).toBe(2);
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_2']);
      expect((await store.readView('today')).map((t) => t.id)).toEqual(['tsk_2']);
      expect((await store.readView('upcoming')).map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);

      // Evict an entire view ('today').
      const viewRes = await store.evictViewOrder('today');
      expect(viewRes.ok).toBe(true);
      expect(viewRes.removedCount).toBe(1);
      expect(await store.readView('today')).toEqual([]);

      // Underlying cached items and FTS5 rows stay completely intact.
      expect((await store.readTask('tsk_1'))?.title).toBe('View Order One');
      expect((await search.searchTasks('View Order')).map((h) => h.taskId).sort()).toEqual([
        'tsk_1',
        'tsk_2',
      ]);

      // Evict all remaining view order rows when called with no views argument.
      const allRes = await store.evictViewOrder();
      expect(allRes.ok).toBe(true);
      expect(allRes.removedCount).toBe(3);
      expect(await store.readView('all')).toEqual([]);
      expect(await store.readView('upcoming')).toEqual([]);
    });
  });

  describe('Slice 2: projectLocalLifecycle (Trash, Archive, Unarchive, Restore)', () => {
    it('projects local Trash and Restore in place across bulk + FTS5, updates active views, keeps recents untouched, and clears stale fences on restore', async () => {
      const { env, store, search, setHandler } = await setup();

      const oldTrashedSub = makeTask({
        id: 'tsk_sub_old_trash',
        task_number: 12,
        ref: 'T-12',
        parent_id: 'tsk_live',
        title: 'Already Trashed Subtask',
        deleted_at: '2026-12-10T00:00:00.000Z',
      });
      const activeSub = makeTask({
        id: 'tsk_sub_live',
        task_number: 11,
        ref: 'T-11',
        parent_id: 'tsk_live',
        title: 'Lifecycle Subtask Phoenix',
      });
      const parent = makeTask({
        id: 'tsk_live',
        task_number: 10,
        ref: 'T-10',
        title: 'Lifecycle Parent Phoenix',
        due_date: '2026-12-22',
        subtasks: [activeSub, oldTrashedSub],
      });
      const keep = makeTask({
        id: 'tsk_keep',
        task_number: 13,
        ref: 'T-13',
        title: 'Untouched Sibling Task',
        due_date: '2026-12-22',
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks') {
          return jsonResponse({ items: [parent, keep], has_more: false, next_cursor: null });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchView({ view: 'all', timezone: 'UTC' });
      await store.fetchView({ view: 'today', timezone: 'UTC' });
      await store.fetchView({ view: 'upcoming', timezone: 'UTC' });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_live',
        title: 'Lifecycle Parent Phoenix',
      });

      const trashAt = '2026-12-21T15:00:00.000Z';
      const trashRes = await store.projectLocalLifecycle({
        taskIds: ['tsk_live'],
        action: 'trash',
        timestamp: trashAt,
      });
      expect(trashRes.ok).toBe(true);
      expect(trashRes.affectedIds).toEqual(expect.arrayContaining(['tsk_live', 'tsk_sub_live']));
      expect(trashRes.affectedIds).not.toContain('tsk_sub_old_trash');

      // Removed from active views (all/today/upcoming) and Calendar range.
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_keep']);
      expect((await store.readView('today')).map((t) => t.id)).toEqual(['tsk_keep']);
      expect((await store.readView('upcoming')).map((t) => t.id)).toEqual(['tsk_keep']);
      expect(
        (await store.readCalendarRange({ from: '2026-12-20', to: '2026-12-25' })).map((t) => t.id),
      ).toEqual(['tsk_keep']);

      // Excluded from default offline search, visible in in:trash search, and readTask exposes deleted_at.
      expect(await search.searchTasks('Phoenix')).toEqual([]);
      const trashHits = await search.searchTasks('Phoenix', { inTrash: true });
      expect(trashHits.map((h) => h.taskId).sort()).toEqual(['tsk_live', 'tsk_sub_live']);
      expect((await store.readTask('tsk_live'))?.deleted_at).toBe(trashAt);
      expect((await store.readTask('t-10'))?.deleted_at).toBe(trashAt);
      expect((await store.readTask('tsk_sub_live'))?.deleted_at).toBe(trashAt);
      expect((await store.readTask('tsk_sub_old_trash'))?.deleted_at).toBe(
        '2026-12-10T00:00:00.000Z',
      );

      // Verify payload_json itself was updated in place (not just the column).
      const rawPayload = await env.cache.withDatabase((db) =>
        db.getFirst<{ payload_json: string }>(
          'SELECT payload_json FROM tasks_cached_items WHERE task_id = ?',
          ['tsk_live'],
        ),
      );
      expect(JSON.parse(rawPayload!.payload_json).deleted_at).toBe(trashAt);

      // recent_opened_items untouched and no tombstone fence recorded on local Trash.
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId)).toEqual(['tsk_live']);
      const preTrashToken = store.captureFenceToken();
      expect(env.core.fences.isIdFenced('tasks', 'tsk_live', preTrashToken)).toBe(false);

      // Simulate a stale tombstone fence on the trashed task before explicit local Restore.
      const beforeFenceToken = store.captureFenceToken();
      env.core.fences.fenceEntity('tasks', { id: 'tsk_live', ref: 't-10' });
      expect(env.core.fences.isIdFenced('tasks', 'tsk_live', beforeFenceToken)).toBe(true);
      expect(env.core.fences.isRefFenced('tasks', 't-10', beforeFenceToken)).toBe(true);

      // Explicit local Restore clears deleted_at (and cascades only to subtasks trashed at the same timestamp)
      // and clears the stale tombstone fence!
      const restoreRes = await store.projectLocalLifecycle({
        taskIds: ['tsk_live'],
        action: 'restore',
      });
      expect(restoreRes.ok).toBe(true);
      expect((await store.readTask('tsk_live'))?.deleted_at).toBeUndefined();
      expect((await store.readTask('tsk_sub_live'))?.deleted_at).toBeUndefined();
      // Earlier separately-trashed subtask stays in Trash.
      expect((await store.readTask('tsk_sub_old_trash'))?.deleted_at).toBe(
        '2026-12-10T00:00:00.000Z',
      );
      expect((await search.searchTasks('Phoenix')).map((h) => h.taskId).sort()).toEqual([
        'tsk_live',
        'tsk_sub_live',
      ]);
      expect(await search.searchTasks('Phoenix', { inTrash: true })).toEqual([]);
      expect(env.core.fences.isIdFenced('tasks', 'tsk_live', beforeFenceToken)).toBe(false);
      expect(env.core.fences.isRefFenced('tasks', 't-10', beforeFenceToken)).toBe(false);
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId)).toEqual(['tsk_live']);

      // Calling Restore a second time must be idempotent and MUST NOT resurrect the
      // earlier separately-trashed subtask!
      const secondRestoreRes = await store.projectLocalLifecycle({
        taskIds: ['tsk_live'],
        action: 'restore',
      });
      expect(secondRestoreRes.ok).toBe(true);
      expect(secondRestoreRes.affectedIds).toEqual(['tsk_live']);
      expect((await store.readTask('tsk_sub_old_trash'))?.deleted_at).toBe(
        '2026-12-10T00:00:00.000Z',
      );
    });

    it('projects local Archive and idempotent Unarchive across bulk, archive view order, and FTS5', async () => {
      const { env, store, search, setHandler } = await setup();

      const existingArchived = makeTask({
        id: 'tsk_arch_old',
        task_number: 20,
        ref: 'T-20',
        title: 'Previously Archived Task',
        archived_at: '2026-12-15T00:00:00.000Z',
      });
      const earlierArchivedSub = makeTask({
        id: 'tsk_arch_sub_old',
        task_number: 23,
        ref: 'T-23',
        parent_id: 'tsk_to_archive',
        title: 'Earlier Archived Subtask',
        archived_at: '2026-12-12T00:00:00.000Z',
      });
      const sub = makeTask({
        id: 'tsk_arch_sub',
        task_number: 22,
        ref: 'T-22',
        parent_id: 'tsk_to_archive',
        title: 'Archive Subtask Cedar',
      });
      const toArchive = makeTask({
        id: 'tsk_to_archive',
        task_number: 21,
        ref: 'T-21',
        title: 'Archive Parent Cedar',
        subtasks: [sub, earlierArchivedSub],
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks') {
          if (url.searchParams.get('view') === 'archive') {
            return jsonResponse({
              items: [existingArchived],
              has_more: false,
              next_cursor: null,
              retention_days: 30,
            });
          }
          return jsonResponse({ items: [toArchive], has_more: false, next_cursor: null });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await store.fetchView({ view: 'all', timezone: 'UTC' });
      await store.fetchView({ view: 'today', timezone: 'UTC' });
      await store.fetchPaged({ view: 'archive', timezone: 'UTC' });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_to_archive',
        title: 'Archive Parent Cedar',
      });

      const archivedAt = '2026-12-22T12:00:00.000Z';
      const archRes = await store.projectLocalLifecycle({
        taskIds: ['tsk_to_archive'],
        action: 'archive',
        timestamp: archivedAt,
      });
      expect(archRes.ok).toBe(true);
      expect(archRes.affectedIds).toEqual(
        expect.arrayContaining(['tsk_to_archive', 'tsk_arch_sub']),
      );
      expect(archRes.affectedIds).not.toContain('tsk_arch_sub_old');

      // Removed from active views, prepended to archive page 1 view order (top-level only).
      expect(await store.readView('all')).toEqual([]);
      expect(await store.readView('today')).toEqual([]);
      const archivePage = await store.readArchivePage1();
      expect((archivePage.items ?? []).map((t) => t.id)).toEqual([
        'tsk_to_archive',
        'tsk_arch_old',
      ]);

      // Out of default search, visible under in:archive, readTask reflects archived_at, recents untouched.
      expect(await search.searchTasks('Cedar')).toEqual([]);
      expect(
        (await search.searchTasks('Cedar', { inArchive: true })).map((h) => h.taskId).sort(),
      ).toEqual(['tsk_arch_sub', 'tsk_to_archive']);
      expect((await store.readTask('tsk_to_archive'))?.archived_at).toBe(archivedAt);
      expect((await store.readTask('tsk_arch_sub'))?.archived_at).toBe(archivedAt);
      expect((await store.readTask('tsk_arch_sub_old'))?.archived_at).toBe(
        '2026-12-12T00:00:00.000Z',
      );
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId)).toEqual([
        'tsk_to_archive',
      ]);

      // Unarchive removes from archive view order and restores default searchability,
      // leaving earlier separately-archived subtask in Archive.
      const unarchRes = await store.projectLocalLifecycle({
        taskIds: ['tsk_to_archive'],
        action: 'unarchive',
      });
      expect(unarchRes.ok).toBe(true);
      expect((await store.readTask('tsk_to_archive'))?.archived_at).toBeUndefined();
      expect((await store.readTask('tsk_arch_sub'))?.archived_at).toBeUndefined();
      expect((await store.readTask('tsk_arch_sub_old'))?.archived_at).toBe(
        '2026-12-12T00:00:00.000Z',
      );
      expect(((await store.readArchivePage1()).items ?? []).map((t) => t.id)).toEqual([
        'tsk_arch_old',
      ]);
      expect((await search.searchTasks('Cedar')).map((h) => h.taskId).sort()).toEqual([
        'tsk_arch_sub',
        'tsk_to_archive',
      ]);
      expect(await search.searchTasks('Cedar', { inArchive: true })).toEqual([]);

      // Calling Unarchive a second time is idempotent and does NOT resurrect `tsk_arch_sub_old`.
      const secondUnarchRes = await store.projectLocalLifecycle({
        taskIds: ['tsk_to_archive'],
        action: 'unarchive',
      });
      expect(secondUnarchRes.ok).toBe(true);
      expect(secondUnarchRes.affectedIds).toEqual(['tsk_to_archive']);
      expect((await store.readTask('tsk_arch_sub_old'))?.archived_at).toBe(
        '2026-12-12T00:00:00.000Z',
      );
    });

    it('defaults restore to preserving archived_at and restoring archive view order, supports preserveArchived: false, and updates surviving parent payload when a single subtask is trashed', async () => {
      const { store, search } = await setup();

      const sub = makeTask({
        id: 'tsk_sub_only',
        task_number: 31,
        ref: 'T-31',
        parent_id: 'tsk_parent_alive',
        title: 'Single Subtask Spruce',
      });
      const parent = makeTask({
        id: 'tsk_parent_alive',
        task_number: 30,
        ref: 'T-30',
        title: 'Surviving Parent Spruce',
        subtasks: [sub],
      });
      const archivedTask = makeTask({
        id: 'tsk_arch_trash',
        task_number: 32,
        ref: 'T-32',
        title: 'Archived Then Trashed',
        archived_at: '2026-12-18T00:00:00.000Z',
      });

      await store.upsertCachedTasks([parent, archivedTask]);

      // Trash just the subtask: parent survives and its embedded subtask reflects deleted_at.
      const subTrashAt = '2026-12-23T09:00:00.000Z';
      await store.projectLocalLifecycle({
        taskIds: ['tsk_sub_only'],
        action: 'trash',
        timestamp: subTrashAt,
      });
      const parentAfter = await store.readTask('tsk_parent_alive');
      expect(parentAfter?.deleted_at).toBeUndefined();
      expect(parentAfter?.subtasks?.[0]?.deleted_at).toBe(subTrashAt);
      expect(await store.readSubtasks('tsk_parent_alive')).toEqual([]);

      // Trash the archived task (removing it from archive view order), then call default Restore:
      // default `restore` preserves `archived_at` AND restores its `archive` view-order entry!
      await store.projectLocalLifecycle({
        taskIds: ['tsk_arch_trash'],
        action: 'trash',
        timestamp: '2026-12-19T00:00:00.000Z',
      });
      expect(((await store.readArchivePage1()).items ?? []).map((t) => t.id)).toEqual([]);

      await store.projectLocalLifecycle({
        taskIds: ['tsk_arch_trash'],
        action: 'restore',
      });
      const afterDefaultRestore = await store.readTask('tsk_arch_trash');
      expect(afterDefaultRestore?.deleted_at).toBeUndefined();
      expect(afterDefaultRestore?.archived_at).toBe('2026-12-18T00:00:00.000Z');
      expect(((await store.readArchivePage1()).items ?? []).map((t) => t.id)).toEqual([
        'tsk_arch_trash',
      ]);
      expect(await search.searchTasks('Archived Then Trashed')).toEqual([]);
      expect(
        (await search.searchTasks('Archived Then Trashed', { inArchive: true })).map(
          (h) => h.taskId,
        ),
      ).toEqual(['tsk_arch_trash']);

      // Explicit `preserveArchived: false` clears both flags and removes from archive view order.
      await store.projectLocalLifecycle({
        taskIds: ['tsk_arch_trash'],
        action: 'restore',
        preserveArchived: false,
      });
      const afterFullRestore = await store.readTask('tsk_arch_trash');
      expect(afterFullRestore?.deleted_at).toBeUndefined();
      expect(afterFullRestore?.archived_at).toBeUndefined();
      expect(((await store.readArchivePage1()).items ?? []).map((t) => t.id)).toEqual([]);
      expect((await search.searchTasks('Archived Then Trashed')).map((h) => h.taskId)).toEqual([
        'tsk_arch_trash',
      ]);
    });

    it('restores tasks_cached_view_order on trash -> restore and archive -> unarchive in-session (preserving exact ordinal) and across a fresh store instance (cold restart fallback)', async () => {
      const tFirst = makeTask({
        id: 'tsk_vo_1',
        task_number: 81,
        ref: 'T-81',
        title: 'First View Order Task',
      });
      const tMiddle = makeTask({
        id: 'tsk_vo_2',
        task_number: 82,
        ref: 'T-82',
        title: 'Middle Due Today Task',
        due_date: '2026-12-20',
      });
      const tLast = makeTask({
        id: 'tsk_vo_3',
        task_number: 83,
        ref: 'T-83',
        title: 'Last View Order Task',
      });

      const { env, store, setHandler } = await setup();
      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks') {
          const view = url.searchParams.get('view');
          if (view === 'today') {
            return jsonResponse({ items: [tMiddle], has_more: false, next_cursor: null });
          }
          return jsonResponse({
            items: [tFirst, tMiddle, tLast],
            has_more: false,
            next_cursor: null,
          });
        }
        return jsonResponse({ items: [] });
      });

      await store.fetchView({ view: 'all', timezone: 'UTC' });
      await store.fetchView({ view: 'today', timezone: 'UTC' });
      expect((await store.readView('all')).map((t) => t.id)).toEqual([
        'tsk_vo_1',
        'tsk_vo_2',
        'tsk_vo_3',
      ]);
      expect((await store.readView('today')).map((t) => t.id)).toEqual(['tsk_vo_2']);

      // 1. In-session trash -> restore preserves exact ordinal (index 1) in 'all' AND 'today'.
      await store.projectLocalLifecycle({
        taskIds: ['tsk_vo_2'],
        action: 'trash',
        timestamp: '2026-12-20T10:00:00.000Z',
      });
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_vo_1', 'tsk_vo_3']);
      expect(await store.readView('today')).toEqual([]);

      await store.projectLocalLifecycle(
        {
          taskIds: ['tsk_vo_2'],
          action: 'restore',
        },
        { now: '2026-12-20T10:05:00.000Z' },
      );
      expect((await store.readView('all')).map((t) => t.id)).toEqual([
        'tsk_vo_1',
        'tsk_vo_2',
        'tsk_vo_3',
      ]);
      expect((await store.readView('today')).map((t) => t.id)).toEqual(['tsk_vo_2']);

      // 2. In-session archive -> unarchive preserves exact ordinal in 'all' AND 'today'.
      await store.projectLocalLifecycle({
        taskIds: ['tsk_vo_2'],
        action: 'archive',
        timestamp: '2026-12-20T10:10:00.000Z',
      });
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_vo_1', 'tsk_vo_3']);
      expect(await store.readView('today')).toEqual([]);

      await store.projectLocalLifecycle(
        {
          taskIds: ['tsk_vo_2'],
          action: 'unarchive',
        },
        { now: '2026-12-20T10:15:00.000Z' },
      );
      expect((await store.readView('all')).map((t) => t.id)).toEqual([
        'tsk_vo_1',
        'tsk_vo_2',
        'tsk_vo_3',
      ]);
      expect((await store.readView('today')).map((t) => t.id)).toEqual(['tsk_vo_2']);

      // 3. Cold restart fallback: trash & archive in original store, then restore & unarchive
      //    from a brand-new store instance backed by the same SQLite DB (empty session map).
      await store.projectLocalLifecycle({
        taskIds: ['tsk_vo_2'],
        action: 'trash',
        timestamp: '2026-12-20T11:00:00.000Z',
      });
      await store.projectLocalLifecycle({
        taskIds: ['tsk_vo_3'],
        action: 'archive',
        timestamp: '2026-12-20T11:00:00.000Z',
      });
      expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_vo_1']);
      expect(await store.readView('today')).toEqual([]);

      const restartedClient = createOutpostClient({
        baseUrl: env.scope.instanceUrl,
        auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
        fetch: globalThis.fetch,
      });
      const restartedStore = createTasksReadThroughStore({
        core: env.core,
        apiClient: restartedClient,
        backgroundApiClient: restartedClient,
      });
      await restartedStore.projectLocalLifecycle(
        { taskIds: ['tsk_vo_2'], action: 'restore' },
        { now: '2026-12-20T12:00:00.000Z' },
      );
      await restartedStore.projectLocalLifecycle(
        { taskIds: ['tsk_vo_3'], action: 'unarchive' },
        { now: '2026-12-20T12:00:00.000Z' },
      );

      const allAfterRestart = (await restartedStore.readView('all')).map((t) => t.id);
      expect(allAfterRestart).toContain('tsk_vo_1');
      expect(allAfterRestart).toContain('tsk_vo_2');
      expect(allAfterRestart).toContain('tsk_vo_3');
      expect((await restartedStore.readView('today')).map((t) => t.id)).toEqual(['tsk_vo_2']);
    });
  });

  describe('Slice 3: evictTasks (cascade, parent prune, recents-before-delete & tombstone fence)', () => {
    it('cascades to cached subtasks, deletes recent_opened_items strictly before bulk/FTS5 rows, removes view order, and synchronously fences against stale in-flight fetches', async () => {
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
        dbPath: `${env.tempDir}/evict-order-cache.db`,
        driver: recordingDriver,
      });

      const sub = makeTask({
        id: 'tsk_evict_sub',
        task_number: 41,
        ref: 'T-41',
        parent_id: 'tsk_evict_parent',
        title: 'Evict Cascade Child',
      });
      const parent = makeTask({
        id: 'tsk_evict_parent',
        task_number: 40,
        ref: 'T-40',
        title: 'Evict Cascade Parent',
        subtasks: [sub],
      });
      const survivor = makeTask({
        id: 'tsk_evict_survivor',
        task_number: 42,
        ref: 'T-42',
        title: 'Evict Survivor',
      });

      const inflightGate = createDeferred<Response>();
      let fetchCount = 0;
      const fetchImpl: typeof fetch = async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return jsonResponse({ items: [parent, survivor], has_more: false, next_cursor: null });
        }
        return inflightGate.promise;
      };

      const recCore = createStoreCoreBundle({
        ...env.ctx,
        storage: { cache: recCache, durable: null },
      });
      const apiClient = createOutpostClient({
        baseUrl: env.scope.instanceUrl,
        auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
        fetch: fetchImpl,
      });
      const store = createTasksReadThroughStore({
        core: recCore,
        apiClient,
        backgroundApiClient: apiClient,
      });
      const search = createOfflineSearchStore({ cache: recCache });

      try {
        await store.fetchView({ view: 'all', timezone: 'UTC' });
        await recordRecentOpenedItem(recCache, {
          pillar: 'tasks',
          itemId: 'tsk_evict_parent',
          title: 'Parent',
        });
        await recordRecentOpenedItem(recCache, {
          pillar: 'tasks',
          itemId: 'tsk_evict_sub',
          title: 'Child',
        });
        await recordRecentOpenedItem(recCache, {
          pillar: 'tasks',
          itemId: 'tsk_evict_survivor',
          title: 'Survivor',
        });

        // Start a stale in-flight fetchView BEFORE evictTasks runs.
        const staleFetchPromise = store.fetchView({ view: 'all', timezone: 'UTC' });

        sqlLog.length = 0;
        const evictRes = await store.evictTasks(['tsk_evict_parent']);
        expect(evictRes.ok).toBe(true);
        expect(evictRes.deletedIds).toEqual(
          expect.arrayContaining(['tsk_evict_parent', 'tsk_evict_sub']),
        );
        expect(evictRes.recentItemsRemoved).toBe(2);

        // Verify SQL order: recent_opened_items deleted STRICTLY BEFORE bulk and FTS5 rows.
        const recIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM recent_opened_items'));
        const bulkIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM tasks_cached_items'));
        const ftsIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM tasks_search_items'));
        expect(recIdx).toBeGreaterThanOrEqual(0);
        expect(recIdx).toBeLessThan(bulkIdx);
        expect(recIdx).toBeLessThan(ftsIdx);

        // Complete the stale in-flight fetch returning the deleted parent + child: fences block resurrection.
        inflightGate.resolve(
          jsonResponse({ items: [parent, survivor], has_more: false, next_cursor: null }),
        );
        await staleFetchPromise;

        expect(await store.readTask('tsk_evict_parent')).toBeNull();
        expect(await store.readTask('tsk_evict_sub')).toBeNull();
        expect((await store.readView('all')).map((t) => t.id)).toEqual(['tsk_evict_survivor']);
        expect(await search.searchTasks('Evict Cascade')).toEqual([]);
        expect((await listRecentOpenedItems(recCache)).map((r) => r.itemId)).toEqual([
          'tsk_evict_survivor',
        ]);
      } finally {
        await recCore.queue.teardown();
        await recCache.close();
      }
    });

    it('evictTasks by case-insensitive T- ref prunes deleted subtask from surviving parent payload and fences uncached single-digit refs', async () => {
      const { env, store, search } = await setup();

      const subDrop = makeTask({
        id: 'tsk_sub_drop',
        task_number: 7,
        ref: 'T-07',
        parent_id: 'tsk_parent_keep',
        title: 'Drop Subtask Ref',
      });
      const subKeep = makeTask({
        id: 'tsk_sub_keep',
        task_number: 8,
        ref: 'T-08',
        parent_id: 'tsk_parent_keep',
        title: 'Keep Subtask Ref',
      });
      const parent = makeTask({
        id: 'tsk_parent_keep',
        task_number: 6,
        ref: 'T-06',
        title: 'Parent Keeping Sibling',
        subtasks: [subDrop, subKeep],
      });

      await store.upsertCachedTasks([parent]);

      const preFenceToken = store.captureFenceToken();
      const res = await store.evictTasks(['t-7', 'T-9']);
      expect(res.ok).toBe(true);
      expect(res.deletedIds).toEqual(['tsk_sub_drop']);

      expect(await store.readTask('tsk_sub_drop')).toBeNull();
      expect(await store.readTask('T-07')).toBeNull();
      const survivingParent = await store.readTask('tsk_parent_keep');
      expect(survivingParent?.subtasks?.map((s) => s.id)).toEqual(['tsk_sub_keep']);
      expect(await search.searchTasks('Drop Subtask Ref')).toEqual([]);

      // Both padded and unpadded ref variants are fenced for cached AND uncached refs.
      expect(env.core.fences.isIdFenced('tasks', 'tsk_sub_drop', preFenceToken)).toBe(true);
      expect(env.core.fences.isRefFenced('tasks', 't-07', preFenceToken)).toBe(true);
      expect(env.core.fences.isRefFenced('tasks', 't-7', preFenceToken)).toBe(true);
      expect(env.core.fences.isRefFenced('tasks', 't-09', preFenceToken)).toBe(true);
      expect(env.core.fences.isRefFenced('tasks', 't-9', preFenceToken)).toBe(true);
    });

    it('evictTasks with includeTrashed discovers and evicts all locally cached trashed tasks (including FTS-only rows & recents) while preserving active and archived tasks', async () => {
      const { env, store, search } = await setup();

      const activeTask = makeTask({
        id: 'tsk_et_active',
        task_number: 71,
        ref: 'T-71',
        title: 'Active Survives Empty Trash',
      });
      const archivedTask = makeTask({
        id: 'tsk_et_archived',
        task_number: 72,
        ref: 'T-72',
        title: 'Archived Survives Empty Trash',
        archived_at: '2026-12-18T10:00:00Z',
      });
      const trashedTask = makeTask({
        id: 'tsk_et_trashed',
        task_number: 73,
        ref: 'T-73',
        title: 'Trashed Evicted By Empty Trash',
        deleted_at: '2026-12-19T10:00:00Z',
      });
      await store.upsertCachedTasks([activeTask, archivedTask, trashedTask]);
      await store.ingestSearchHits(
        [
          {
            taskId: 'tsk_et_fts_only',
            taskNumber: 74,
            ref: 'T-74',
            title: 'FtsOnlyTrashedToken',
            deletedAt: '2026-12-19T11:00:00Z',
          },
        ],
        { fenceToken: store.captureFenceToken() },
      );
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_et_trashed',
        title: 'Trashed Evicted By Empty Trash',
        subtitle: 'T-73',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_et_active',
        title: 'Active Survives Empty Trash',
        subtitle: 'T-71',
      });

      const preFenceToken = store.captureFenceToken();
      const res = await store.evictTasks([], { includeTrashed: true });
      expect(res.ok).toBe(true);
      expect(new Set(res.deletedIds)).toEqual(new Set(['tsk_et_trashed', 'tsk_et_fts_only']));
      expect(res.recentItemsRemoved).toBe(1);

      expect(await store.readTask('tsk_et_trashed')).toBeNull();
      expect(await store.readTask('tsk_et_fts_only')).toBeNull();
      expect(await search.searchTasks('Trashed Evicted', { inTrash: true })).toEqual([]);
      expect(await search.searchTasks('FtsOnlyTrashedToken', { inTrash: true })).toEqual([]);
      expect(env.core.fences.isIdFenced('tasks', 'tsk_et_trashed', preFenceToken)).toBe(true);
      expect(env.core.fences.isRefFenced('tasks', 't-73', preFenceToken)).toBe(true);
      expect(env.core.fences.isIdFenced('tasks', 'tsk_et_fts_only', preFenceToken)).toBe(true);
      expect(env.core.fences.isRefFenced('tasks', 't-74', preFenceToken)).toBe(true);

      // Active and archived tasks (and active recent) survive untouched.
      expect((await store.readTask('tsk_et_active'))?.id).toBe('tsk_et_active');
      expect((await store.readTask('tsk_et_archived'))?.id).toBe('tsk_et_archived');
      const recents = await listRecentOpenedItems(env.cache, { pillar: 'tasks' });
      expect(recents.map((r) => r.itemId)).toEqual(['tsk_et_active']);
    });

    it('evictTasks with onlyIfTrashed never evicts or fences a live cached task passed as a seed while still evicting trashed tasks', async () => {
      const { env, store, search } = await setup();

      const liveTask = makeTask({
        id: 'tsk_live',
        task_number: 75,
        ref: 'T-75',
        title: 'Live Task Protected From Empty Trash',
      });
      const trashedTask = makeTask({
        id: 'tsk_trashed_one',
        task_number: 76,
        ref: 'T-76',
        title: 'Trashed Task Evicted Safely',
        deleted_at: '2026-12-19T12:00:00Z',
      });
      await store.upsertCachedTasks([liveTask, trashedTask]);

      const preFenceToken = store.captureFenceToken();
      const res = await store.evictTasks(['tsk_live'], {
        includeTrashed: true,
        onlyIfTrashed: true,
      });
      expect(res.ok).toBe(true);
      expect(res.deletedIds).toEqual(['tsk_trashed_one']);

      // Live task is completely untouched in SQLite, FTS5, and fences.
      expect((await store.readTask('tsk_live'))?.id).toBe('tsk_live');
      expect((await search.searchTasks('Protected From Empty Trash')).map((h) => h.taskId)).toEqual(
        ['tsk_live'],
      );
      expect(env.core.fences.isIdFenced('tasks', 'tsk_live', preFenceToken)).toBe(false);
      expect(env.core.fences.isRefFenced('tasks', 't-75', preFenceToken)).toBe(false);

      // Trashed task was evicted and fenced.
      expect(await store.readTask('tsk_trashed_one')).toBeNull();
      expect(env.core.fences.isIdFenced('tasks', 'tsk_trashed_one', preFenceToken)).toBe(true);
    });
  });

  describe('Slice 4: ingestSearchHits (INSERT OR IGNORE, lifecycle preservation & tombstone fences)', () => {
    it('inserts new online Task search hits via INSERT OR IGNORE without overwriting richer cached rows and preserves deleted_at/archived_at', async () => {
      const { env, store, search } = await setup();

      // Seed a rich Task into both bulk and FTS5.
      const richTask = makeTask({
        id: 'tsk_rich',
        task_number: 5,
        ref: 'T-05',
        title: 'Rich Cached Task',
        description: 'Full detailed Markdown description with quarterly budget notes',
        tags: ['finance/q4', 'urgent'],
        is_blocked: true,
        waiting_on: [
          {
            kind: 'contact',
            target_id: 'cnt_alex',
            label: 'Alex Rivera',
            status: 'live',
          },
        ],
        etag: '"rich-v3"',
        version: 3,
        updated_at: '2026-12-20T18:00:00.000Z',
      });
      await store.upsertCachedTasks([richTask], {
        stageMetaById: { col_inbox: { name: 'Inbox', role: 'inbox' } },
      });

      const fenceToken = store.captureFenceToken();
      const res = await store.ingestSearchHits(
        [
          // Thin hit for already-cached rich task — must be IGNORED!
          {
            taskId: 'tsk_rich',
            taskNumber: 5,
            ref: 'T-05',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Thin Overwrite Attempt',
            description: '',
            priority: 'none',
            hasRecurrence: false,
            isBlocked: false,
            tags: [],
          },
          // Brand-new live hit with single-digit unpadded ref
          {
            taskId: 'tsk_hit_live',
            taskNumber: 7,
            ref: 'T-7',
            columnId: 'col_work',
            columnName: 'Work',
            columnRole: '',
            title: 'Online Hit Live Horizon',
            priority: 'high',
            dueDate: '2026-12-28',
            hasRecurrence: true,
            isBlocked: false,
            tags: ['work/launch'],
          },
          // Archived hit (in:archive)
          {
            taskId: 'tsk_hit_archive',
            taskNumber: 51,
            ref: 'T-51',
            columnId: 'col_done',
            columnName: 'Done',
            columnRole: 'done',
            title: 'Online Hit Archived Horizon',
            priority: 'none',
            archivedAt: '2026-12-18T10:00:00.000Z',
            hasRecurrence: false,
            isBlocked: false,
            tags: [],
          },
          // Trashed hit (in:trash)
          {
            taskId: 'tsk_hit_trash',
            taskNumber: 52,
            ref: 'T-52',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Online Hit Trashed Horizon',
            priority: 'low',
            deletedAt: '2026-12-19T10:00:00.000Z',
            hasRecurrence: false,
            isBlocked: false,
            tags: [],
          },
        ],
        { fenceToken },
      );

      expect(res.ok).toBe(true);
      expect(res.ingestedCount).toBe(3);
      expect(res.ignoredExistingCount).toBe(1);
      expect(res.droppedFencedCount).toBe(0);

      // Rich row in tasks_search_items was NOT overwritten!
      const richFtsRow = await env.cache.withDatabase((db) =>
        db.getFirst<{
          title: string;
          description: string;
          tags_json: string;
          waiting_on_text: string;
          etag: string | null;
        }>(
          'SELECT title, description, tags_json, waiting_on_text, etag FROM tasks_search_items WHERE task_id = ?',
          ['tsk_rich'],
        ),
      );
      expect(richFtsRow).toEqual({
        title: 'Rich Cached Task',
        description: 'Full detailed Markdown description with quarterly budget notes',
        tags_json: JSON.stringify(['finance/q4', 'urgent']),
        waiting_on_text: 'Alex Rivera',
        etag: '"rich-v3"',
      });

      // Default search finds live hit (and matches both T-07 and T-7), NOT archived/trashed hits.
      expect((await search.searchTasks('Horizon')).map((h) => h.taskId)).toEqual(['tsk_hit_live']);
      expect((await search.searchTasks('T-07')).map((h) => h.taskId)).toEqual(['tsk_hit_live']);
      expect((await search.searchTasks('T-7')).map((h) => h.taskId)).toEqual(['tsk_hit_live']);

      // Archived and trashed hits are discoverable via inArchive / inTrash and via readTask fallback.
      expect(
        (await search.searchTasks('Horizon', { inArchive: true })).map((h) => h.taskId),
      ).toEqual(['tsk_hit_archive']);
      expect((await search.searchTasks('Horizon', { inTrash: true })).map((h) => h.taskId)).toEqual(
        ['tsk_hit_trash'],
      );
      expect((await store.readTask('tsk_hit_archive'))?.archived_at).toBe(
        '2026-12-18T10:00:00.000Z',
      );
      expect((await store.readTask('tsk_hit_trash'))?.deleted_at).toBe('2026-12-19T10:00:00.000Z');
    });

    it('drops fenced hits (by ID, ref variant, or parentId) both before queueing and when fenced mid-FTS-lane, and cancels on cache rebuild', async () => {
      const { env, store, search } = await setup();

      const preFenceToken = store.captureFenceToken();
      env.core.fences.fenceId('tasks', 'tsk_fenced_id');
      env.core.fences.fenceRef('tasks', 't-08');
      env.core.fences.fenceId('tasks', 'tsk_fenced_parent');

      // Block the shared FTS lane so a mid-queue fence arrives before ingestSearchHits executes.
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
            taskId: 'tsk_fenced_id',
            ref: 'T-60',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Fenced By ID',
          },
          {
            taskId: 'tsk_fenced_ref',
            taskNumber: 8,
            ref: 'T-8',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Fenced By Ref',
          },
          {
            taskId: 'tsk_fenced_child',
            parentId: 'tsk_fenced_parent',
            ref: 'T-61',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Fenced By Parent',
          },
          {
            taskId: 'tsk_mid_queue_fenced',
            ref: 'T-62',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Fenced Mid Queue',
          },
          {
            taskId: 'tsk_survivor_hit',
            ref: 'T-63',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Survivor Online Hit',
          },
        ],
        { fenceToken: preFenceToken },
      );

      // Fence `tsk_mid_queue_fenced` AFTER ingestSearchHits was called while it waits on the FTS lane.
      env.core.fences.fenceId('tasks', 'tsk_mid_queue_fenced');
      releaseGate.resolve();
      await ftsBlocker;

      const res = await ingestPromise;
      expect(res.ok).toBe(true);
      expect(res.ingestedCount).toBe(1);
      expect(res.droppedFencedCount).toBe(4);
      expect((await search.searchTasks('Fenced')).map((h) => h.taskId)).toEqual([]);
      expect((await search.searchTasks('Survivor Online Hit')).map((h) => h.taskId)).toEqual([
        'tsk_survivor_hit',
      ]);

      // Stale rebuild generation cancels ingestSearchHits cleanly (via store.captureGeneration()).
      const genBefore = store.captureGeneration();
      expect(genBefore).toBe(env.core.queue.captureGeneration());
      await env.cache.rebuild();
      expect(store.captureGeneration()).toBeGreaterThan(genBefore);
      const staleGenRes = await store.ingestSearchHits(
        [
          {
            taskId: 'tsk_post_rebuild',
            ref: 'T-64',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Stale Gen Hit',
          },
        ],
        { fenceToken: store.captureFenceToken(), expectedGeneration: genBefore },
      );
      expect(staleGenRes.ok).toBe(false);
      expect(staleGenRes.skipped).toBe(true);
      expect(staleGenRes.stoppedReason).toBe('stale_generation');
      expect(await search.searchTasks('Stale Gen Hit')).toEqual([]);
    });
  });

  describe('Slice 5: Tasks reconcileSyncChanges delegate end-to-end with SyncReconcileCoordinator (#1685 matrix)', () => {
    it('handles permanent delete tombstones with subtask cascade, parent payload prune, recents-before-delete, markEpoch fencing, and hasLaterLiveUpsert protection', async () => {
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
        dbPath: `${env.tempDir}/reconcile-matrix-cache.db`,
        driver: recordingDriver,
      });

      const subDoomed = makeTask({
        id: 'tsk_sync_sub_doomed',
        task_number: 71,
        ref: 'T-71',
        parent_id: 'tsk_sync_parent',
        title: 'Sync Cascade Doomed Subtask',
      });
      const subLaterLive = makeTask({
        id: 'tsk_sync_sub_later_live',
        task_number: 72,
        ref: 'T-72',
        parent_id: 'tsk_sync_parent',
        title: 'Sync Child With Later Upsert',
      });
      const parentDoomed = makeTask({
        id: 'tsk_sync_parent',
        task_number: 70,
        ref: 'T-70',
        title: 'Sync Cascade Parent',
        subtasks: [subDoomed, subLaterLive],
      });
      const subPruned = makeTask({
        id: 'tsk_sync_sub_pruned',
        task_number: 74,
        ref: 'T-74',
        parent_id: 'tsk_sync_survivor_parent',
        title: 'Sync Pruned Subtask',
      });
      const subSurviving = makeTask({
        id: 'tsk_sync_sub_surviving',
        task_number: 75,
        ref: 'T-75',
        parent_id: 'tsk_sync_survivor_parent',
        title: 'Sync Surviving Subtask',
      });
      const survivorParent = makeTask({
        id: 'tsk_sync_survivor_parent',
        task_number: 73,
        ref: 'T-73',
        title: 'Sync Surviving Parent',
        subtasks: [subPruned, subSurviving],
      });

      const recCore = createStoreCoreBundle({
        ...env.ctx,
        storage: { cache: recCache, durable: null },
      });
      const apiClient = createOutpostClient({
        baseUrl: env.scope.instanceUrl,
        auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
        fetch: async () =>
          jsonResponse({
            items: [parentDoomed, survivorParent],
            has_more: false,
            next_cursor: null,
          }),
      });
      const store = createTasksReadThroughStore({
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
          tasks: store.reconcileSyncChanges,
        }),
      });

      try {
        await store.fetchView({ view: 'all', timezone: 'UTC' });
        for (const id of [
          'tsk_sync_parent',
          'tsk_sync_sub_doomed',
          'tsk_sync_sub_pruned',
          'tsk_sync_survivor_parent',
        ]) {
          await recordRecentOpenedItem(recCache, { pillar: 'tasks', itemId: id, title: id });
        }

        const preMarkToken = store.captureFenceToken();
        const changes: readonly StoreSyncChange[] = [
          { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_sync_parent', op: 'delete' },
          // Later live upsert in same batch protects `tsk_sync_sub_later_live` from being fenced!
          {
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_sync_sub_later_live',
            op: 'upsert',
            etag: '"later-v2"',
          },
          {
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_sync_sub_pruned',
            op: 'delete',
          },
        ];

        const mark = coordinator.markSyncTombstones(changes);
        const postMarkToken = store.captureFenceToken();

        sqlLog.length = 0;
        const result = await coordinator.reconcileSyncChanges(changes, { tombstoneMark: mark });
        expect(result.ok).toBe(true);
        expect(result.recentItemsRemoved).toBe(3);
        expect(result.tasksEvicted).toBeGreaterThan(0);

        // Verify recent_opened_items deleted strictly BEFORE bulk and FTS5 deletion.
        const recIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM recent_opened_items'));
        const bulkIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM tasks_cached_items'));
        const ftsIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM tasks_search_items'));
        expect(recIdx).toBeGreaterThanOrEqual(0);
        expect(recIdx).toBeLessThan(bulkIdx);
        expect(recIdx).toBeLessThan(ftsIdx);

        // Deleted parent + cascaded subtasks + deleted single subtask are gone from bulk, view order, FTS5, and recents.
        expect(await store.readTask('tsk_sync_parent')).toBeNull();
        expect(await store.readTask('tsk_sync_sub_doomed')).toBeNull();
        expect(await store.readTask('tsk_sync_sub_pruned')).toBeNull();
        expect((await store.readView('all')).map((t) => t.id)).toEqual([
          'tsk_sync_survivor_parent',
        ]);
        expect(await search.searchTasks('Sync Cascade')).toEqual([]);
        expect(await search.searchTasks('Sync Pruned Subtask')).toEqual([]);
        expect((await listRecentOpenedItems(recCache)).map((r) => r.itemId)).toEqual([
          'tsk_sync_survivor_parent',
        ]);

        // Surviving parent's embedded payload_json had `tsk_sync_sub_pruned` pruned cleanly.
        const surviving = await store.readTask('tsk_sync_survivor_parent');
        expect(surviving?.subtasks?.map((s) => s.id)).toEqual(['tsk_sync_sub_surviving']);

        // Fences recorded at `markEpoch`: stale pre-mark fetches blocked for parent, cascaded child & refs,
        // while post-mark refetches pass cleanly and `tsk_sync_sub_later_live` is NOT fenced!
        expect(recCore.fences.isIdFenced('tasks', 'tsk_sync_parent', preMarkToken)).toBe(true);
        expect(recCore.fences.isIdFenced('tasks', 'tsk_sync_sub_doomed', preMarkToken)).toBe(true);
        expect(recCore.fences.isRefFenced('tasks', 't-71', preMarkToken)).toBe(true);
        expect(recCore.fences.isIdFenced('tasks', 'tsk_sync_sub_pruned', preMarkToken)).toBe(true);

        expect(recCore.fences.isIdFenced('tasks', 'tsk_sync_parent', postMarkToken)).toBe(false);
        expect(recCore.fences.isIdFenced('tasks', 'tsk_sync_sub_doomed', postMarkToken)).toBe(
          false,
        );
        expect(recCore.fences.isRefFenced('tasks', 't-71', postMarkToken)).toBe(false);
        // `hasLaterLiveUpsert` prevented fencing `tsk_sync_sub_later_live` even for preMarkToken!
        expect(recCore.fences.isIdFenced('tasks', 'tsk_sync_sub_later_live', preMarkToken)).toBe(
          false,
        );
      } finally {
        await recCore.queue.teardown();
        await recCache.close();
      }
    });

    it('promotes Subtask to top-level (omitted/empty parent_id) across bulk + payload + old parent + FTS5 BEFORE same-batch parent delete cascade', async () => {
      const { env, store, search } = await setup();
      const coordinator = createSyncReconcileCoordinator({
        cache: env.core.cache,
        queue: env.core.queue,
        fences: env.core.fences,
        onDiskFull: env.core.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          tasks: store.reconcileSyncChanges,
        }),
      });

      const subPromotedSameEtag = makeTask({
        id: 'tsk_promo_same_etag',
        task_number: 81,
        ref: 'T-81',
        parent_id: 'tsk_old_parent',
        parent_title: 'Old Parent Title',
        title: 'Promoted Same ETag Falcon',
        etag: '"promo-1"',
      });
      const subPromotedNewEtag = makeTask({
        id: 'tsk_promo_new_etag',
        task_number: 82,
        ref: 'T-82',
        parent_id: 'tsk_old_parent',
        parent_title: 'Old Parent Title',
        title: 'Promoted New ETag Falcon',
        etag: '"promo-old"',
      });
      const subNotPromoted = makeTask({
        id: 'tsk_not_promoted',
        task_number: 83,
        ref: 'T-83',
        parent_id: 'tsk_old_parent',
        title: 'Doomed Sibling Falcon',
      });
      const oldParent = makeTask({
        id: 'tsk_old_parent',
        task_number: 80,
        ref: 'T-80',
        title: 'Old Parent Title',
        subtasks: [subPromotedSameEtag, subPromotedNewEtag, subNotPromoted],
      });

      // Also test reparenting from a surviving parent to another parent.
      const subMoved = makeTask({
        id: 'tsk_moved_sub',
        task_number: 85,
        ref: 'T-85',
        parent_id: 'tsk_surviving_old_parent',
        parent_title: 'Surviving Old Parent',
        title: 'Reparented Subtask',
        etag: '"moved-1"',
      });
      const survivingOldParent = makeTask({
        id: 'tsk_surviving_old_parent',
        task_number: 84,
        ref: 'T-84',
        title: 'Surviving Old Parent',
        subtasks: [subMoved],
      });

      await store.upsertCachedTasks([oldParent, survivingOldParent]);
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_promo_same_etag',
        title: 'Promoted Same ETag',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_promo_new_etag',
        title: 'Promoted New ETag',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_old_parent',
        title: 'Old Parent',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_not_promoted',
        title: 'Doomed Sibling',
      });

      const preToken = store.captureFenceToken();
      const res = await coordinator.reconcileSyncChanges([
        // Promoted to top level (omitted parent_id), same ETag -> FTS5 kept with parent_id = NULL!
        {
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_promo_same_etag',
          op: 'upsert',
          etag: '"promo-1"',
        },
        // Promoted to top level (empty string parent_id), new ETag -> bulk kept with parent_id = NULL, stale FTS5 evicted!
        {
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_promo_new_etag',
          parent_id: '',
          op: 'upsert',
          etag: '"promo-new"',
        },
        // Former parent deleted in SAME batch!
        {
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_old_parent',
          op: 'delete',
        },
        // Reparented from surviving old parent to new parent (no delete of old parent).
        {
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_moved_sub',
          parent_id: 'tsk_new_parent',
          op: 'upsert',
          etag: '"moved-1"',
        },
      ]);

      expect(res.ok).toBe(true);

      // Old parent & unpromoted sibling are deleted (along with their recents).
      expect(await store.readTask('tsk_old_parent')).toBeNull();
      expect(await store.readTask('tsk_not_promoted')).toBeNull();

      // BOTH promoted tasks survived in tasks_cached_items with parent_id cleared (both column & payload_json)!
      const promoSame = await store.readTask('tsk_promo_same_etag');
      expect(promoSame?.id).toBe('tsk_promo_same_etag');
      expect(promoSame?.parent_id).toBeUndefined();
      expect(promoSame?.parent_title).toBeUndefined();

      const promoNew = await store.readTask('tsk_promo_new_etag');
      expect(promoNew?.id).toBe('tsk_promo_new_etag');
      expect(promoNew?.parent_id).toBeUndefined();
      expect(promoNew?.parent_title).toBeUndefined();

      // Verify SQLite columns & payload_json directly.
      const bulkPromoRow = await env.cache.withDatabase((db) =>
        db.getFirst<{ parent_id: string | null; payload_json: string }>(
          'SELECT parent_id, payload_json FROM tasks_cached_items WHERE task_id = ?',
          ['tsk_promo_same_etag'],
        ),
      );
      expect(bulkPromoRow?.parent_id).toBeNull();
      expect(JSON.parse(bulkPromoRow!.payload_json).parent_id).toBeUndefined();

      // Same-ETag promoted task stayed in tasks_search_items with parent_id = NULL;
      // New-ETag promoted task had stale FTS5 evicted while bulk stayed intact.
      const ftsPromoSame = await env.cache.withDatabase((db) =>
        db.getFirst<{ parent_id: string | null; parent_title: string }>(
          'SELECT parent_id, parent_title FROM tasks_search_items WHERE task_id = ?',
          ['tsk_promo_same_etag'],
        ),
      );
      expect(ftsPromoSame).toEqual({ parent_id: null, parent_title: '' });
      expect((await search.searchTasks('Promoted Same ETag Falcon')).map((h) => h.taskId)).toEqual([
        'tsk_promo_same_etag',
      ]);
      expect(await search.searchTasks('Promoted New ETag Falcon')).toEqual([]);

      // Both promoted tasks' recent_opened_items survived and neither was fenced!
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId).sort()).toEqual([
        'tsk_promo_new_etag',
        'tsk_promo_same_etag',
      ]);
      expect(env.core.fences.isIdFenced('tasks', 'tsk_promo_same_etag', preToken)).toBe(false);
      expect(env.core.fences.isIdFenced('tasks', 'tsk_promo_new_etag', preToken)).toBe(false);

      // Reparented subtask updated parent_id and was pruned from surviving old parent's embedded subtasks.
      const movedTask = await store.readTask('tsk_moved_sub');
      expect(movedTask?.parent_id).toBe('tsk_new_parent');
      const survivingOld = await store.readTask('tsk_surviving_old_parent');
      expect(survivingOld?.subtasks).toEqual([]);
    });

    it('evicts stale FTS5 on ETag-mismatch upsert while preserving bulk row, view order, and recents (and keeps matching-ETag FTS5 intact)', async () => {
      const { env, store, search, setHandler } = await setup();
      const coordinator = createSyncReconcileCoordinator({
        cache: env.core.cache,
        queue: env.core.queue,
        fences: env.core.fences,
        onDiskFull: env.core.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          tasks: store.reconcileSyncChanges,
        }),
      });

      const tMismatch = makeTask({
        id: 'tsk_etag_mismatch',
        task_number: 90,
        ref: 'T-90',
        title: 'Mismatch ETag Task',
        etag: '"v1"',
      });
      const tMatch = makeTask({
        id: 'tsk_etag_match',
        task_number: 91,
        ref: 'T-91',
        title: 'Matching ETag Task',
        etag: '"v2"',
      });

      setHandler(() =>
        jsonResponse({ items: [tMismatch, tMatch], has_more: false, next_cursor: null }),
      );
      await store.fetchView({ view: 'all', timezone: 'UTC' });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_etag_mismatch',
        title: 'Mismatch',
      });

      const preToken = store.captureFenceToken();
      const res = await coordinator.reconcileSyncChanges([
        {
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_etag_mismatch',
          op: 'upsert',
          etag: '"v2-changed"',
        },
        {
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_etag_match',
          op: 'upsert',
          etag: '"v2"',
        },
      ]);

      expect(res.ok).toBe(true);
      expect(res.tasksEvicted).toBe(1);
      // Bulk row, view order, and recent_opened_items are preserved until refetch settles deleted_at/archived_at.
      expect((await store.readTask('tsk_etag_mismatch'))?.title).toBe('Mismatch ETag Task');
      expect((await store.readView('all')).map((t) => t.id)).toEqual([
        'tsk_etag_mismatch',
        'tsk_etag_match',
      ]);
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId)).toEqual([
        'tsk_etag_mismatch',
      ]);
      // Stale FTS5 row evicted for mismatched ETag; matching ETag stays searchable.
      expect(await search.searchTasks('Mismatch ETag Task')).toEqual([]);
      expect((await search.searchTasks('Matching ETag Task')).map((h) => h.taskId)).toEqual([
        'tsk_etag_match',
      ]);
      // No tombstone fence on upsert.
      expect(env.core.fences.isIdFenced('tasks', 'tsk_etag_mismatch', preToken)).toBe(false);
    });

    it('handles Stage (column / task_column / stage) delete tombstones by removing cached Stage and evicting stale FTS5 while keeping moved Tasks & recents intact', async () => {
      const { env, store, search, setHandler } = await setup();
      const coordinator = createSyncReconcileCoordinator({
        cache: env.core.cache,
        queue: env.core.queue,
        fences: env.core.fences,
        onDiskFull: env.core.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          tasks: store.reconcileSyncChanges,
        }),
      });

      const stages: TaskColumnResource[] = [
        makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
        makeStage({ id: 'col_doomed_1', name: 'Review', position: 'a1' }),
        makeStage({ id: 'col_doomed_2', name: 'Waiting', position: 'a2' }),
        makeStage({ id: 'col_doomed_3', name: 'Blocked', position: 'a3' }),
      ];
      const movedTask = makeTask({
        id: 'tsk_stage_moved',
        task_number: 100,
        ref: 'T-100',
        column_id: 'col_doomed_1',
        title: 'Moved From Deleted Stage',
        version: 1,
        etag: '"m-1"',
      });
      const keepTask = makeTask({
        id: 'tsk_stage_keep',
        task_number: 101,
        ref: 'T-101',
        column_id: 'col_inbox',
        title: 'Task In Inbox Stage',
        version: 1,
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/tasks/columns') {
          return jsonResponse({ items: stages });
        }
        return jsonResponse({ items: [movedTask, keepTask], has_more: false, next_cursor: null });
      });

      await store.fetchStages({ timezone: 'America/Denver' });
      await store.fetchView({
        view: 'all',
        timezone: 'America/Denver',
        stageMetaById: {
          col_inbox: { name: 'Inbox', role: 'inbox' },
          col_doomed_1: { name: 'Review' },
        },
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_stage_moved',
        title: 'Moved From Deleted Stage',
      });

      const preToken = store.captureFenceToken();
      const res = await coordinator.reconcileSyncChanges([
        { pillar: 'tasks', resource_type: 'column', resource_id: 'col_doomed_1', op: 'delete' },
        {
          pillar: 'tasks',
          resource_type: 'task_column',
          resource_id: 'col_doomed_2',
          op: 'delete',
        },
        { pillar: 'tasks', resource_type: 'stage', resource_id: 'col_doomed_3', op: 'delete' },
      ]);

      expect(res.ok).toBe(true);
      expect(res.tasksEvicted).toBe(1);
      expect(res.recentItemsRemoved).toBe(0);

      // Deleted Stages removed from cached Stages (while Inbox survives).
      expect((await store.readStages()).map((s) => s.id)).toEqual(['col_inbox']);
      // Stale Stage-bound FTS5 row evicted, while Inbox task stays searchable.
      expect(await search.searchTasks('Moved From Deleted Stage')).toEqual([]);
      expect((await search.searchTasks('Task In Inbox Stage')).map((h) => h.taskId)).toEqual([
        'tsk_stage_keep',
      ]);
      // Moved Task stays intact in tasks_cached_items, tasks_cached_view_order, and recent_opened_items, with NO fence!
      expect((await store.readTask('tsk_stage_moved'))?.id).toBe('tsk_stage_moved');
      expect((await store.readView('all')).map((t) => t.id)).toEqual([
        'tsk_stage_moved',
        'tsk_stage_keep',
      ]);
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId)).toEqual([
        'tsk_stage_moved',
      ]);
      expect(env.core.fences.isIdFenced('tasks', 'tsk_stage_moved', preToken)).toBe(false);

      // Subsequent upsert updates `column_id` cleanly across both bulk and FTS5.
      await store.upsertCachedTasks(
        [
          makeTask({
            id: 'tsk_stage_moved',
            task_number: 100,
            ref: 'T-100',
            column_id: 'col_inbox',
            title: 'Moved From Deleted Stage',
            version: 2,
            etag: '"m-2"',
          }),
        ],
        { stageMetaById: { col_inbox: { name: 'Inbox', role: 'inbox' } } },
      );
      expect((await store.readTask('tsk_stage_moved'))?.column_id).toBe('col_inbox');
      const reindexed = await search.searchTasks('Moved From Deleted Stage');
      expect(reindexed).toHaveLength(1);
      expect(reindexed[0]?.columnId).toBe('col_inbox');
      expect(reindexed[0]?.columnName).toBe('Inbox');

      // Also handles legacy pre-envelope `{ items, timezone, cachedAt }` cached Stages cleanly.
      await env.cache.setValue(TASKS_CACHED_STAGES_KEY, {
        timezone: 'UTC',
        items: [
          makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
          makeStage({ id: 'col_legacy_del', name: 'Legacy Stage' }),
        ],
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await coordinator.reconcileSyncChanges([
        { pillar: 'tasks', resource_type: 'column', resource_id: 'col_legacy_del', op: 'delete' },
      ]);
      expect((await store.readStages()).map((s) => s.id)).toEqual(['col_inbox']);

      // Defensively survives malformed/null entries in cached Stages without throwing or stalling sync.
      await env.cache.setValue(TASKS_CACHED_STAGES_KEY, {
        data: [
          null,
          'corrupt-entry',
          { name: 'Missing ID' },
          makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
          makeStage({ id: 'col_malformed_del', name: 'Malformed Sibling' }),
        ],
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      const malformedRes = await coordinator.reconcileSyncChanges([
        {
          pillar: 'tasks',
          resource_type: 'column',
          resource_id: 'col_malformed_del',
          op: 'delete',
        },
      ]);
      expect(malformedRes.ok).toBe(true);
      expect((await store.readStages()).map((s) => s.id)).toEqual(['col_inbox']);
    });

    it('contains transient non-disk-full SQLite write errors (database is locked) via onBackgroundError across all local projections and search-hit ingestion', async () => {
      const { env, store, backgroundErrors } = await setup();
      const busyErr = new Error('SQLITE_BUSY: database is locked');

      env.sqlite.failNextTransaction(busyErr);
      const upsertRes = await store.upsertCachedTasks([
        makeTask({ id: 'tsk_busy', task_number: 120, ref: 'T-120', title: 'Busy Task' }),
      ]);
      expect(upsertRes.ok).toBe(false);
      expect(upsertRes.skipped).toBe(false);
      expect(upsertRes.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const lifecycleRes = await store.projectLocalLifecycle({
        taskIds: ['tsk_busy'],
        action: 'trash',
      });
      expect(lifecycleRes.ok).toBe(false);
      expect(lifecycleRes.skipped).toBe(false);
      expect(lifecycleRes.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const evictRes = await store.evictTasks(['tsk_busy']);
      expect(evictRes.ok).toBe(false);
      expect(evictRes.skipped).toBe(false);
      expect(evictRes.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const viewOrderRes = await store.evictViewOrder('all');
      expect(viewOrderRes.ok).toBe(false);
      expect(viewOrderRes.skipped).toBe(false);
      expect(viewOrderRes.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const hitsRes = await store.ingestSearchHits(
        [{ taskId: 'tsk_busy_hit', ref: 'T-121', title: 'Busy Search Hit' }],
        { fenceToken: store.captureFenceToken() },
      );
      expect(hitsRes.ok).toBe(false);
      expect(hitsRes.skipped).toBe(false);
      expect(hitsRes.error).toBe(busyErr);

      expect(backgroundErrors).toEqual([busyErr, busyErr, busyErr, busyErr, busyErr]);
    });

    it('contains SQLITE_FULL cleanly across local projections, search-hit ingestion, and coordinator reconciliation without poisoning later writes', async () => {
      const { env, store } = await setup();
      const coordinator = createSyncReconcileCoordinator({
        cache: env.core.cache,
        queue: env.core.queue,
        fences: env.core.fences,
        onDiskFull: env.core.onDiskFull,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          tasks: store.reconcileSyncChanges,
        }),
      });

      const task = makeTask({ id: 'tsk_df', task_number: 110, ref: 'T-110', title: 'Disk Full' });
      await store.upsertCachedTasks([task]);

      // Trip SQLITE_FULL with a per-run DiskFullGuard.
      const diskFullErr = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
        errcode: 13,
      });
      const guard = createDiskFullGuard();
      env.sqlite.failNextTransaction(diskFullErr);
      const dfLifecycle = await store.projectLocalLifecycle(
        { taskIds: ['tsk_df'], action: 'trash' },
        { diskFullGuard: guard },
      );
      expect(dfLifecycle.ok).toBe(false);
      expect(dfLifecycle.skipped).toBe(true);
      expect(dfLifecycle.stoppedReason).toBe('disk_full');
      expect(guard.isDiskFull()).toBe(true);

      // Search-hit ingestion and coordinator reconciliation with the tripped guard skip cleanly.
      const dfHits = await store.ingestSearchHits(
        [{ taskId: 'tsk_df_hit', ref: 'T-111', title: 'Disk Full Hit' }],
        { fenceToken: store.captureFenceToken(), diskFullGuard: guard },
      );
      expect(dfHits.ok).toBe(false);
      expect(dfHits.skipped).toBe(true);
      expect(dfHits.stoppedReason).toBe('disk_full');

      const dfReconcile = await coordinator.reconcileSyncChanges(
        [{ pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_df', op: 'delete' }],
        { diskFullGuard: guard },
      );
      expect(dfReconcile.ok).toBe(false);
      expect(dfReconcile.skipped).toBe(true);
      expect(dfReconcile.stoppedReason).toBe('disk_full');

      // Once space returns, stateless writes (without the tripped per-run guard) recover cleanly.
      env.sqlite.clearFaults();
      const recovered = await store.projectLocalLifecycle({
        taskIds: ['tsk_df'],
        action: 'trash',
        timestamp: '2026-12-25T00:00:00.000Z',
      });
      expect(recovered.ok).toBe(true);
      expect((await store.readTask('tsk_df'))?.deleted_at).toBe('2026-12-25T00:00:00.000Z');
    });
  });
});
