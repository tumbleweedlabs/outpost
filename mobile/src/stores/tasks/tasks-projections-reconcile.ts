import type { CacheOperationPriority } from '../../storage/cache-db';
import type { DiskFullGuard } from '../../storage/disk-full';
import type { SqliteBindValue, SqliteTransaction } from '../../storage/types';
import type { TaskColumnResource, TaskResource, TasksStageMetaMap } from '../../tasks/types';
import { readCacheValueEnvelopeTx, writeCacheValueEnvelopeTx } from '../core/cache-values';
import type { StoreCoreBundle } from '../core/index';
import type {
  StoreSyncReconcileDelegate,
  StoreSyncReconcileDelegateContext,
  StoreSyncReconcileDelegateResult,
} from '../core/reconcile-coordinator';
import type {
  FenceToken,
  TombstoneFenceRegistry,
  TombstoneFenceTarget,
} from '../core/tombstone-fence';
import type { StoreSyncChange, StoreWriteSkipReason } from '../core/types';
import {
  collectNormalizedTaskRefVariants,
  evictTasksInTx,
  formatTaskRefPair,
  isExplicitTaskRef,
  normalizeTaskPriority,
  normalizeTaskTags,
  type PreparedTaskWriteEntry,
  pruneDeletedSubtasksFromPayload,
  TASKS_CACHED_STAGES_KEY,
  type TasksCachedViewName,
  upsertTasksBulkAndFtsInTx,
} from './tasks-read-fetch';

const SQL_IN_CHUNK_LIMIT = 200;

export interface TasksProjectionsReconcileDeps {
  readonly core: StoreCoreBundle;
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface UpsertCachedTasksOptions {
  readonly stageMetaById?: TasksStageMetaMap;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly backgroundCacheWrite?: boolean;
  readonly now?: string;
  /**
   * Optional pre-captured fence token. When omitted, a fresh monotonic token is
   * captured immediately so explicit local projections supersede older fences.
   */
  readonly fetchToken?: FenceToken;
  /**
   * When `true`, skips the combined version/`updated_at` freshness gate (useful
   * when projecting explicit local optimistic/server-confirmed edits).
   */
  readonly bypassFreshnessCheck?: boolean;
}

export interface UpsertCachedTasksResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly writtenCount: number;
  readonly skippedStaleCount: number;
}

export interface EvictTaskViewOrderOptions {
  /** Optional subset of task IDs to remove from the selected view(s). */
  readonly taskIds?: readonly string[];
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface EvictTaskViewOrderResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly removedCount: number;
}

export type TaskLocalLifecycleAction = 'trash' | 'archive' | 'unarchive' | 'restore';

export interface ProjectTaskLocalLifecycleInput {
  /** Task IDs or case-insensitive `T-` refs to project locally. */
  readonly taskIds: readonly string[];
  readonly action: TaskLocalLifecycleAction;
  /** Optional ISO timestamp written to `deleted_at` / `archived_at` (defaults to current time). */
  readonly timestamp?: string;
  /** When `true` (default), cascades the lifecycle update to matching cached child Subtasks. */
  readonly cascadeSubtasks?: boolean;
  /**
   * Only applies when `action === 'restore'`. When `true`, clears only `deleted_at`
   * while keeping any existing `archived_at` timestamp (defaults to `false`, clearing both).
   */
  readonly preserveArchived?: boolean;
}

export interface ProjectTaskLocalLifecycleOptions {
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface ProjectTaskLocalLifecycleResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly affectedIds: readonly string[];
  readonly bulkUpdated: number;
  readonly ftsUpdated: number;
}

export interface EvictTasksOptions {
  /** When `true` (default), synchronously fences evicted IDs, refs, and discovered Subtasks. */
  readonly fence?: boolean;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface EvictTasksResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly deletedIds: readonly string[];
  readonly bulkDeleted: number;
  readonly ftsDeleted: number;
  readonly recentItemsRemoved: number;
}

/**
 * Structural input shape for online Unified Search Task hits (compatible with
 * `UnifiedTaskResultItem` without importing screen modules into `stores/`).
 */
export interface TaskOnlineSearchHitInput {
  readonly taskId: string;
  readonly taskNumber?: number;
  readonly ref?: string | null;
  readonly parentId?: string | null;
  readonly parentTitle?: string | null;
  readonly columnId?: string | null;
  readonly columnName?: string | null;
  readonly columnRole?: string | null;
  readonly title: string;
  readonly description?: string | null;
  readonly priority?: string | null;
  readonly dueDate?: string | null;
  readonly dueTime?: string | null;
  readonly startDate?: string | null;
  readonly returnDate?: string | null;
  readonly completedAt?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
  readonly hasRecurrence?: boolean;
  readonly isBlocked?: boolean;
  readonly tags?: readonly string[];
}

export interface IngestTaskSearchHitsOptions {
  /**
   * Monotonic fence token captured via `stores.tasks.captureFenceToken()` strictly
   * BEFORE starting the online search request so hits deleted or 404-fenced during
   * the request are dropped rather than resurrected into `tasks_search_items`.
   */
  readonly fenceToken?: FenceToken;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface IngestTaskSearchHitsResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly ingestedCount: number;
  readonly ignoredExistingCount: number;
  readonly droppedFencedCount: number;
}

function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function nullableText(val: string | null | undefined): string | null {
  const trimmed = (val ?? '').trim();
  return trimmed ? trimmed : null;
}

function dedupeStrings(
  values: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseFiniteVersion(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return null;
}

function compareIsoTimestamps(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs)) {
    if (aMs < bMs) {
      return -1;
    }
    if (aMs > bMs) {
      return 1;
    }
    return 0;
  }
  return a < b ? -1 : 1;
}

function isTaskFencedForToken(
  fences: TombstoneFenceRegistry,
  task: Pick<TaskResource, 'id' | 'ref' | 'task_number'>,
  fetchToken: FenceToken,
): boolean {
  if (fences.isEntityFenced('tasks', { id: task.id, ref: task.ref }, fetchToken)) {
    return true;
  }
  const refVariants = collectNormalizedTaskRefVariants(task.ref, task.task_number);
  for (const variant of refVariants) {
    if (fences.isRefFenced('tasks', variant, fetchToken)) {
      return true;
    }
  }
  return false;
}

function isTaskOrParentFencedForToken(
  fences: TombstoneFenceRegistry,
  task: Pick<TaskResource, 'id' | 'ref' | 'task_number' | 'parent_id'>,
  fetchToken: FenceToken,
): boolean {
  if (isTaskFencedForToken(fences, task, fetchToken)) {
    return true;
  }
  const parentId = nullableText(task.parent_id);
  return parentId !== null && fences.isIdFenced('tasks', parentId, fetchToken);
}

function buildSupersedeTargetsForTask(
  task: Pick<TaskResource, 'id' | 'ref' | 'task_number'>,
): readonly TombstoneFenceTarget[] {
  const refVariants = collectNormalizedTaskRefVariants(task.ref, task.task_number);
  if (refVariants.length === 0) {
    return [{ id: task.id }];
  }
  const targets: TombstoneFenceTarget[] = [{ id: task.id, ref: refVariants[0] }];
  for (let i = 1; i < refVariants.length; i += 1) {
    targets.push({ ref: refVariants[i] });
  }
  return targets;
}

function pruneFencedSubtasksRecursive(
  task: TaskResource,
  fences: TombstoneFenceRegistry,
  fetchToken: FenceToken,
  collectedSubtasks: PreparedTaskWriteEntry[],
  visitedIds: Set<string>,
): TaskResource {
  const rawSubtasks = task.subtasks;
  if (!Array.isArray(rawSubtasks) || rawSubtasks.length === 0) {
    return task;
  }
  let changed = false;
  const keptSubtasks: TaskResource[] = [];
  for (const rawSub of rawSubtasks) {
    const subId = rawSub?.id?.trim();
    if (!subId) {
      continue;
    }
    if (isTaskFencedForToken(fences, rawSub, fetchToken)) {
      changed = true;
      continue;
    }
    const prunedSub = pruneFencedSubtasksRecursive(
      rawSub,
      fences,
      fetchToken,
      collectedSubtasks,
      visitedIds,
    );
    if (prunedSub !== rawSub) {
      changed = true;
    }
    keptSubtasks.push(prunedSub);
    if (!visitedIds.has(subId)) {
      visitedIds.add(subId);
      collectedSubtasks.push({
        task: prunedSub,
        parentId: nullableText(prunedSub.parent_id) ?? task.id,
        parentTitle: (prunedSub.parent_title ?? task.title ?? '').trim(),
      });
    }
  }
  if (!changed) {
    return task;
  }
  return { ...task, subtasks: keptSubtasks };
}

function prepareUnfencedTaskEntries(
  tasks: readonly TaskResource[],
  fences: TombstoneFenceRegistry,
  fetchToken: FenceToken,
): readonly PreparedTaskWriteEntry[] {
  const byId = new Map<string, PreparedTaskWriteEntry>();
  const visitedSubtaskIds = new Set<string>();

  const registerEntry = (entry: PreparedTaskWriteEntry, preferOnTie: boolean) => {
    const id = entry.task.id.trim();
    if (!id) {
      return;
    }
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, entry);
      return;
    }
    const candVer = parseFiniteVersion(entry.task.version);
    const existVer = parseFiniteVersion(existing.task.version);
    const candUpdated = (entry.task.updated_at ?? '').trim();
    const existUpdated = (existing.task.updated_at ?? '').trim();
    if (candVer !== null && existVer !== null) {
      if (candVer > existVer) {
        byId.set(id, entry);
        return;
      }
      if (candVer < existVer) {
        return;
      }
    }
    if (candUpdated !== '' && existUpdated !== '') {
      const cmp = compareIsoTimestamps(candUpdated, existUpdated);
      if (cmp > 0) {
        byId.set(id, entry);
        return;
      }
      if (cmp < 0) {
        return;
      }
    }
    if (preferOnTie) {
      byId.set(id, entry);
    }
  };

  for (const rawTask of tasks) {
    const taskId = rawTask?.id?.trim();
    if (!taskId) {
      continue;
    }
    if (isTaskOrParentFencedForToken(fences, rawTask, fetchToken)) {
      continue;
    }
    const nestedSubtasks: PreparedTaskWriteEntry[] = [];
    const prunedTask = pruneFencedSubtasksRecursive(
      rawTask,
      fences,
      fetchToken,
      nestedSubtasks,
      visitedSubtaskIds,
    );
    for (const subEntry of nestedSubtasks) {
      registerEntry(subEntry, false);
    }
    registerEntry(
      {
        task: prunedTask,
        parentId: nullableText(prunedTask.parent_id),
        parentTitle: (prunedTask.parent_title ?? '').trim(),
      },
      true,
    );
  }

  return [...byId.values()];
}

/**
 * Atomically projects Tasks (and nested Subtasks) into both `tasks_cached_items`
 * and `tasks_search_items` inside the store write queue + shared FTS5 lane.
 */
export async function upsertCachedTasksInStore(
  deps: TasksProjectionsReconcileDeps,
  tasks: readonly TaskResource[],
  options?: UpsertCachedTasksOptions,
): Promise<UpsertCachedTasksResult> {
  if (tasks.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
      skippedStaleCount: 0,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fetchToken = options?.fetchToken ?? fences.captureFetchToken();
  const now = options?.now ?? new Date().toISOString();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';

  const entries = prepareUnfencedTaskEntries(tasks, fences, fetchToken);
  if (entries.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
      skippedStaleCount: 0,
    };
  }

  const runUpsert = async (
    scope: Parameters<Parameters<typeof queue.enqueue>[1]>[0],
  ): Promise<UpsertCachedTasksResult> => {
    const committedTargets: TombstoneFenceTarget[] = [];
    const chunkCounts: { readonly written: number; readonly skippedStale: number }[] = [];

    const chunked = await scope.runChunked({
      items: entries,
      writeChunk: async (tx, chunk) => {
        const unfencedChunk: PreparedTaskWriteEntry[] = [];
        for (const entry of chunk) {
          if (
            isTaskFencedForToken(fences, entry.task, fetchToken) ||
            (entry.parentId !== null && fences.isIdFenced('tasks', entry.parentId, fetchToken))
          ) {
            continue;
          }
          const prunedTask = pruneFencedSubtasksRecursive(
            entry.task,
            fences,
            fetchToken,
            [],
            new Set<string>(),
          );
          unfencedChunk.push({
            task: prunedTask,
            parentId: entry.parentId,
            parentTitle: entry.parentTitle,
          });
        }

        if (unfencedChunk.length === 0) {
          chunkCounts.push({ written: 0, skippedStale: 0 });
          return;
        }

        const res = await upsertTasksBulkAndFtsInTx(tx, unfencedChunk, {
          now,
          stageMetaById: options?.stageMetaById,
          bypassFreshnessCheck: options?.bypassFreshnessCheck,
        });
        chunkCounts.push({ written: res.writtenCount, skippedStale: res.skippedStaleCount });
        for (const entry of unfencedChunk) {
          for (const target of buildSupersedeTargetsForTask(entry.task)) {
            committedTargets.push(target);
          }
        }
      },
    });

    let writtenCount = 0;
    let skippedStaleCount = 0;
    for (let i = 0; i < chunked.chunksCommitted && i < chunkCounts.length; i += 1) {
      writtenCount += chunkCounts[i]!.written;
      skippedStaleCount += chunkCounts[i]!.skippedStale;
    }

    if (chunked.ok && committedTargets.length > 0) {
      fences.supersedeEntities('tasks', committedTargets, fetchToken);
    }

    return {
      ok: chunked.ok,
      skipped: !chunked.ok,
      stoppedReason: chunked.stoppedReason,
      ...(chunked.error !== undefined ? { error: chunked.error } : {}),
      writtenCount,
      skippedStaleCount,
    };
  };

  const opOptions = {
    expectedGeneration,
    priority,
    signal: options?.signal,
    diskFullGuard: options?.diskFullGuard,
    useFtsLane: true,
  };

  if (options?.backgroundCacheWrite) {
    queue.schedule('tasks:items', runUpsert, opOptions);
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
      skippedStaleCount: 0,
    };
  }

  const outcome = await queue.enqueue('tasks:items', runUpsert, opOptions);
  if (!outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      writtenCount: 0,
      skippedStaleCount: 0,
    };
  }
  return outcome.value;
}

/**
 * Removes rows from `tasks_cached_view_order` for one or more cached views
 * (or all views when `views` is omitted), optionally narrowed to `options.taskIds`,
 * without touching `tasks_cached_items` or `tasks_search_items`.
 */
export async function evictTaskViewOrderInStore(
  deps: TasksProjectionsReconcileDeps,
  views?: TasksCachedViewName | readonly TasksCachedViewName[],
  options?: EvictTaskViewOrderOptions,
): Promise<EvictTaskViewOrderResult> {
  const { queue } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';

  const viewList: readonly TasksCachedViewName[] | null =
    views === undefined ? null : typeof views === 'string' ? [views] : [...new Set(views)];
  if (viewList !== null && viewList.length === 0) {
    return { ok: true, skipped: false, stoppedReason: null, removedCount: 0 };
  }

  const taskIds = options?.taskIds !== undefined ? dedupeStrings(options.taskIds) : null;
  if (taskIds !== null && taskIds.length === 0) {
    return { ok: true, skipped: false, stoppedReason: null, removedCount: 0 };
  }

  const outcome = await queue.runTransaction(
    async (tx) => {
      if (taskIds === null) {
        if (viewList === null) {
          const res = await tx.run('DELETE FROM tasks_cached_view_order');
          return res.changes;
        }
        const viewPlaceholders = viewList.map(() => '?').join(', ');
        const res = await tx.run(
          `DELETE FROM tasks_cached_view_order WHERE view_name IN (${viewPlaceholders})`,
          [...viewList],
        );
        return res.changes;
      }

      let removed = 0;
      for (let i = 0; i < taskIds.length; i += SQL_IN_CHUNK_LIMIT) {
        const slice = taskIds.slice(i, i + SQL_IN_CHUNK_LIMIT);
        const idPlaceholders = slice.map(() => '?').join(', ');
        if (viewList === null) {
          const res = await tx.run(
            `DELETE FROM tasks_cached_view_order WHERE task_id IN (${idPlaceholders})`,
            slice,
          );
          removed += res.changes;
        } else {
          const viewPlaceholders = viewList.map(() => '?').join(', ');
          const params: SqliteBindValue[] = [...viewList, ...slice];
          const res = await tx.run(
            `DELETE FROM tasks_cached_view_order
             WHERE view_name IN (${viewPlaceholders})
               AND task_id IN (${idPlaceholders})`,
            params,
          );
          removed += res.changes;
        }
      }
      return removed;
    },
    {
      laneKey: 'tasks:view-order',
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      removedCount: 0,
    };
  }
  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    removedCount: outcome.value,
  };
}

function applyLifecycleToPayloadRecord(
  payload: unknown,
  patch: {
    readonly setDeletedAt?: string | null;
    readonly setArchivedAt?: string | null;
  },
): { readonly payload: unknown; readonly changed: boolean } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { payload, changed: false };
  }
  const record = { ...(payload as Record<string, unknown>) };
  let changed = false;

  if (patch.setDeletedAt !== undefined) {
    const prev = typeof record.deleted_at === 'string' ? record.deleted_at : null;
    if (prev !== patch.setDeletedAt) {
      changed = true;
      if (patch.setDeletedAt === null) {
        delete record.deleted_at;
      } else {
        record.deleted_at = patch.setDeletedAt;
      }
    }
  }
  if (patch.setArchivedAt !== undefined) {
    const prev = typeof record.archived_at === 'string' ? record.archived_at : null;
    if (prev !== patch.setArchivedAt) {
      changed = true;
      if (patch.setArchivedAt === null) {
        delete record.archived_at;
      } else {
        record.archived_at = patch.setArchivedAt;
      }
    }
  }

  return { payload: changed ? record : payload, changed };
}

function updateEmbeddedSubtasksLifecycleInPayload(
  payload: unknown,
  affectedIds: ReadonlySet<string>,
  patch: {
    readonly setDeletedAt?: string | null;
    readonly setArchivedAt?: string | null;
  },
): { readonly payload: unknown; readonly changed: boolean } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { payload, changed: false };
  }
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.subtasks) || record.subtasks.length === 0) {
    return { payload, changed: false };
  }
  let changed = false;
  const nextSubtasks = record.subtasks.map((rawSub) => {
    if (!rawSub || typeof rawSub !== 'object' || Array.isArray(rawSub)) {
      return rawSub;
    }
    const subId = (rawSub as { readonly id?: unknown }).id;
    let current: unknown = rawSub;
    if (typeof subId === 'string' && affectedIds.has(subId)) {
      const updated = applyLifecycleToPayloadRecord(current, patch);
      if (updated.changed) {
        changed = true;
        current = updated.payload;
      }
    }
    const nested = updateEmbeddedSubtasksLifecycleInPayload(current, affectedIds, patch);
    if (nested.changed) {
      changed = true;
      current = nested.payload;
    }
    return current;
  });

  if (!changed) {
    return { payload, changed: false };
  }
  return { payload: { ...record, subtasks: nextSubtasks }, changed: true };
}

interface DiscoveredTaskLifecycleMeta {
  readonly taskId: string;
  parentId: string | null;
  deletedAt: string | null;
  archivedAt: string | null;
  inBulk: boolean;
}

async function prependIdsToArchiveViewOrderTx(
  tx: SqliteTransaction,
  topLevelIds: readonly string[],
  now: string,
): Promise<void> {
  if (topLevelIds.length === 0) {
    return;
  }
  const existingRows = await tx.getAll<{ readonly task_id: string }>(
    `SELECT task_id
     FROM tasks_cached_view_order
     WHERE view_name = 'archive'
     ORDER BY ordinal ASC, task_id ASC`,
  );
  const prependSet = new Set(topLevelIds);
  const merged = [
    ...topLevelIds,
    ...existingRows.map((row) => row.task_id).filter((id) => !prependSet.has(id)),
  ];
  await tx.run("DELETE FROM tasks_cached_view_order WHERE view_name = 'archive'");
  for (let ordinal = 0; ordinal < merged.length; ordinal += 1) {
    await tx.run(
      `INSERT INTO tasks_cached_view_order (view_name, task_id, ordinal, cached_at)
       VALUES ('archive', ?, ?, ?)`,
      [merged[ordinal]!, ordinal, now],
    );
  }
}

/**
 * Projects a local lifecycle transition (`trash`, `archive`, `unarchive`, `restore`)
 * atomically in place across `tasks_cached_items` (columns + `payload_json`),
 * `tasks_search_items`, and `tasks_cached_view_order` inside one SQLite transaction
 * on the shared FTS5 lane. Leaves `recent_opened_items` untouched, never engages a
 * tombstone fence, and clears any stale tombstone fence on explicit `restore`/`unarchive`.
 */
export async function projectTaskLocalLifecycleInStore(
  deps: TasksProjectionsReconcileDeps,
  input: ProjectTaskLocalLifecycleInput,
  options?: ProjectTaskLocalLifecycleOptions,
): Promise<ProjectTaskLocalLifecycleResult> {
  const cleanSeeds = dedupeStrings(input.taskIds);
  if (cleanSeeds.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      affectedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const now = input.timestamp ?? options?.now ?? new Date().toISOString();
  const cascadeSubtasks = input.cascadeSubtasks !== false;
  const preserveArchived = Boolean(input.preserveArchived);

  const lifecyclePatch: {
    readonly setDeletedAt?: string | null;
    readonly setArchivedAt?: string | null;
  } =
    input.action === 'trash'
      ? { setDeletedAt: now }
      : input.action === 'archive'
        ? { setArchivedAt: now, setDeletedAt: null }
        : input.action === 'unarchive'
          ? { setArchivedAt: null }
          : preserveArchived
            ? { setDeletedAt: null }
            : { setDeletedAt: null, setArchivedAt: null };

  const outcome = await queue.runTransaction(
    async (tx) => {
      const metaById = new Map<string, DiscoveredTaskLifecycleMeta>();
      const refsByTaskId = new Map<string, Set<string>>();
      const orderedSeedIds: string[] = [];
      const seenSeedIds = new Set<string>();
      const survivingParents = new Set<string>();

      const recordRef = (taskId: string, rawRef: string | null | undefined) => {
        const trimmed = (rawRef ?? '').trim();
        if (!trimmed) {
          return;
        }
        let set = refsByTaskId.get(taskId);
        if (!set) {
          set = new Set<string>();
          refsByTaskId.set(taskId, set);
        }
        set.add(trimmed);
      };

      const recordMeta = (row: {
        readonly task_id: string;
        readonly task_ref: string;
        readonly parent_id: string | null;
        readonly deleted_at: string | null;
        readonly archived_at: string | null;
        readonly fromBulk: boolean;
      }) => {
        recordRef(row.task_id, row.task_ref);
        const parentId = nullableText(row.parent_id);
        if (parentId) {
          survivingParents.add(parentId);
        }
        const existing = metaById.get(row.task_id);
        if (!existing) {
          metaById.set(row.task_id, {
            taskId: row.task_id,
            parentId,
            deletedAt: row.deleted_at,
            archivedAt: row.archived_at,
            inBulk: row.fromBulk,
          });
          return;
        }
        if (row.fromBulk) {
          existing.inBulk = true;
          existing.parentId = parentId ?? existing.parentId;
          existing.deletedAt = row.deleted_at ?? existing.deletedAt;
          existing.archivedAt = row.archived_at ?? existing.archivedAt;
        } else {
          existing.parentId = existing.parentId ?? parentId;
          existing.deletedAt = existing.deletedAt ?? row.deleted_at;
          existing.archivedAt = existing.archivedAt ?? row.archived_at;
        }
      };

      // 1. Resolve seeds (IDs or case-insensitive T- refs) against both tables.
      for (const seed of cleanSeeds) {
        const refVariants = isExplicitTaskRef(seed)
          ? collectNormalizedTaskRefVariants(seed)
          : [seed.toLowerCase()];
        const refPlaceholders = refVariants.map(() => '?').join(', ');

        const bulkMatches = await tx.getAll<{
          readonly task_id: string;
          readonly task_ref: string;
          readonly parent_id: string | null;
          readonly deleted_at: string | null;
          readonly archived_at: string | null;
        }>(
          `SELECT task_id, task_ref, parent_id, deleted_at, archived_at
           FROM tasks_cached_items
           WHERE task_id = ? OR task_ref_lower IN (${refPlaceholders})`,
          [seed, ...refVariants],
        );
        for (const row of bulkMatches) {
          recordMeta({ ...row, fromBulk: true });
          if (!seenSeedIds.has(row.task_id)) {
            seenSeedIds.add(row.task_id);
            orderedSeedIds.push(row.task_id);
          }
        }

        const ftsMatches = await tx.getAll<{
          readonly task_id: string;
          readonly task_ref: string;
          readonly parent_id: string | null;
          readonly deleted_at: string | null;
          readonly archived_at: string | null;
        }>(
          `SELECT task_id, task_ref, parent_id, deleted_at, archived_at
           FROM tasks_search_items
           WHERE task_id = ? OR LOWER(task_ref) IN (${refPlaceholders})`,
          [seed, ...refVariants],
        );
        for (const row of ftsMatches) {
          recordMeta({ ...row, fromBulk: false });
          if (!seenSeedIds.has(row.task_id)) {
            seenSeedIds.add(row.task_id);
            orderedSeedIds.push(row.task_id);
          }
        }

        if (bulkMatches.length === 0 && ftsMatches.length === 0 && !isExplicitTaskRef(seed)) {
          if (!seenSeedIds.has(seed)) {
            seenSeedIds.add(seed);
            orderedSeedIds.push(seed);
          }
        }
      }

      // 2. Optionally cascade to matching cached child Subtasks.
      const affectedSet = new Set<string>(orderedSeedIds);
      if (cascadeSubtasks && orderedSeedIds.length > 0) {
        let frontier = [...orderedSeedIds];
        while (frontier.length > 0) {
          const nextFrontier: string[] = [];
          for (let i = 0; i < frontier.length; i += SQL_IN_CHUNK_LIMIT) {
            const slice = frontier.slice(i, i + SQL_IN_CHUNK_LIMIT);
            const placeholders = slice.map(() => '?').join(', ');

            const bulkChildren = await tx.getAll<{
              readonly task_id: string;
              readonly task_ref: string;
              readonly parent_id: string | null;
              readonly deleted_at: string | null;
              readonly archived_at: string | null;
            }>(
              `SELECT task_id, task_ref, parent_id, deleted_at, archived_at
               FROM tasks_cached_items
               WHERE parent_id IN (${placeholders})`,
              slice,
            );
            const ftsChildren = await tx.getAll<{
              readonly task_id: string;
              readonly task_ref: string;
              readonly parent_id: string | null;
              readonly deleted_at: string | null;
              readonly archived_at: string | null;
            }>(
              `SELECT task_id, task_ref, parent_id, deleted_at, archived_at
               FROM tasks_search_items
               WHERE parent_id IN (${placeholders})`,
              slice,
            );

            const childCandidates = new Map<
              string,
              {
                readonly task_id: string;
                readonly task_ref: string;
                readonly parent_id: string | null;
                readonly deleted_at: string | null;
                readonly archived_at: string | null;
                readonly fromBulk: boolean;
              }
            >();
            for (const child of ftsChildren) {
              childCandidates.set(child.task_id, { ...child, fromBulk: false });
            }
            for (const child of bulkChildren) {
              childCandidates.set(child.task_id, { ...child, fromBulk: true });
            }

            for (const child of childCandidates.values()) {
              if (affectedSet.has(child.task_id)) {
                continue;
              }
              const parentMeta = child.parent_id ? metaById.get(child.parent_id) : undefined;
              let shouldInclude = false;
              if (input.action === 'trash') {
                // Only cascade to subtasks not already in Trash.
                shouldInclude = child.deleted_at === null;
              } else if (input.action === 'archive') {
                // Only cascade to active (non-deleted, non-archived) subtasks.
                shouldInclude = child.deleted_at === null && child.archived_at === null;
              } else if (input.action === 'unarchive') {
                if (child.deleted_at === null && child.archived_at !== null) {
                  shouldInclude =
                    parentMeta?.archivedAt === null ||
                    parentMeta?.archivedAt === undefined ||
                    child.archived_at === parentMeta.archivedAt;
                }
              } else {
                // 'restore': restore subtasks trashed alongside the parent (matching deleted_at),
                // or archived alongside the parent when clearing archived_at.
                if (parentMeta?.deletedAt) {
                  shouldInclude = child.deleted_at === parentMeta.deletedAt;
                } else if (!preserveArchived && parentMeta?.archivedAt) {
                  shouldInclude =
                    child.deleted_at === null && child.archived_at === parentMeta.archivedAt;
                } else {
                  shouldInclude =
                    child.deleted_at !== null || (!preserveArchived && child.archived_at !== null);
                }
              }

              if (!shouldInclude) {
                continue;
              }
              recordMeta(child);
              affectedSet.add(child.task_id);
              nextFrontier.push(child.task_id);
            }
          }
          frontier = nextFrontier;
        }
      }

      const affectedIds = [...affectedSet];
      let bulkUpdated = 0;
      let ftsUpdated = 0;

      // 3. Update `tasks_cached_items` (columns + payload_json) & `tasks_search_items` in place.
      for (let i = 0; i < affectedIds.length; i += SQL_IN_CHUNK_LIMIT) {
        const slice = affectedIds.slice(i, i + SQL_IN_CHUNK_LIMIT);
        const placeholders = slice.map(() => '?').join(', ');

        const bulkRows = await tx.getAll<{
          readonly task_id: string;
          readonly deleted_at: string | null;
          readonly archived_at: string | null;
          readonly payload_json: string;
        }>(
          `SELECT task_id, deleted_at, archived_at, payload_json
           FROM tasks_cached_items
           WHERE task_id IN (${placeholders})`,
          slice,
        );

        for (const row of bulkRows) {
          const nextDeletedAt =
            lifecyclePatch.setDeletedAt !== undefined
              ? lifecyclePatch.setDeletedAt
              : row.deleted_at;
          const nextArchivedAt =
            lifecyclePatch.setArchivedAt !== undefined
              ? lifecyclePatch.setArchivedAt
              : row.archived_at;

          let nextPayloadJson = row.payload_json;
          const parsed = safeJsonParse<unknown>(row.payload_json);
          if (parsed !== null) {
            const updatedPayload = applyLifecycleToPayloadRecord(parsed, lifecyclePatch);
            const updatedWithSubs = updateEmbeddedSubtasksLifecycleInPayload(
              updatedPayload.payload,
              affectedSet,
              lifecyclePatch,
            );
            if (updatedPayload.changed || updatedWithSubs.changed) {
              nextPayloadJson = JSON.stringify(updatedWithSubs.payload);
            }
          }

          const res = await tx.run(
            `UPDATE tasks_cached_items
             SET deleted_at = ?, archived_at = ?, payload_json = ?, cached_at = ?
             WHERE task_id = ?`,
            [nextDeletedAt, nextArchivedAt, nextPayloadJson, now, row.task_id],
          );
          bulkUpdated += res.changes;
        }

        const ftsSetClauses: string[] = [];
        const ftsParams: SqliteBindValue[] = [];
        if (lifecyclePatch.setDeletedAt !== undefined) {
          ftsSetClauses.push('deleted_at = ?');
          ftsParams.push(lifecyclePatch.setDeletedAt);
        }
        if (lifecyclePatch.setArchivedAt !== undefined) {
          ftsSetClauses.push('archived_at = ?');
          ftsParams.push(lifecyclePatch.setArchivedAt);
        }
        ftsSetClauses.push('indexed_at = ?');
        ftsParams.push(now);
        ftsParams.push(...slice);

        const ftsRes = await tx.run(
          `UPDATE tasks_search_items
           SET ${ftsSetClauses.join(', ')}
           WHERE task_id IN (${placeholders})`,
          ftsParams,
        );
        ftsUpdated += ftsRes.changes;

        // 4. Update `tasks_cached_view_order` for active/archive views.
        if (input.action === 'trash') {
          await tx.run(
            `DELETE FROM tasks_cached_view_order
             WHERE view_name IN ('all', 'today', 'upcoming', 'archive')
               AND task_id IN (${placeholders})`,
            slice,
          );
        } else if (input.action === 'archive') {
          await tx.run(
            `DELETE FROM tasks_cached_view_order
             WHERE view_name IN ('all', 'today', 'upcoming')
               AND task_id IN (${placeholders})`,
            slice,
          );
        } else if (input.action === 'unarchive' || !preserveArchived) {
          await tx.run(
            `DELETE FROM tasks_cached_view_order
             WHERE view_name = 'archive'
               AND task_id IN (${placeholders})`,
            slice,
          );
        }
      }

      // 5. On Archive, prepend top-level cached seed tasks into `archive` view order.
      if (input.action === 'archive') {
        const topLevelArchivedSeedIds = orderedSeedIds.filter((id) => {
          const meta = metaById.get(id);
          return meta !== undefined && meta.inBulk && meta.parentId === null;
        });
        if (topLevelArchivedSeedIds.length > 0) {
          await prependIdsToArchiveViewOrderTx(tx, topLevelArchivedSeedIds, now);
        }
      }

      // 6. Keep surviving parents' embedded `payload_json.subtasks` aligned when a subtask
      //    was projected individually.
      for (const parentId of survivingParents) {
        if (affectedSet.has(parentId)) {
          continue;
        }
        const parentRow = await tx.getFirst<{ readonly payload_json: string }>(
          'SELECT payload_json FROM tasks_cached_items WHERE task_id = ?',
          [parentId],
        );
        if (!parentRow) {
          continue;
        }
        const parsed = safeJsonParse<unknown>(parentRow.payload_json);
        const updated = updateEmbeddedSubtasksLifecycleInPayload(
          parsed,
          affectedSet,
          lifecyclePatch,
        );
        if (updated.changed) {
          await tx.run('UPDATE tasks_cached_items SET payload_json = ? WHERE task_id = ?', [
            JSON.stringify(updated.payload),
            parentId,
          ]);
        }
      }

      return {
        affectedIds,
        bulkUpdated,
        ftsUpdated,
        refsByTaskId,
      };
    },
    {
      laneKey: 'tasks:lifecycle',
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      affectedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
    };
  }

  // On explicit local Restore or Unarchive, clear any stale tombstone fences for
  // all seed IDs/refs and all discovered affected IDs/refs.
  if (input.action === 'restore' || input.action === 'unarchive') {
    for (const seed of cleanSeeds) {
      if (isExplicitTaskRef(seed)) {
        for (const variant of collectNormalizedTaskRefVariants(seed)) {
          fences.clearRef('tasks', variant);
        }
      } else {
        fences.clearId('tasks', seed);
      }
    }
    for (const taskId of outcome.value.affectedIds) {
      fences.clearId('tasks', taskId);
      const refs = outcome.value.refsByTaskId.get(taskId);
      if (refs) {
        for (const rawRef of refs) {
          for (const variant of collectNormalizedTaskRefVariants(rawRef)) {
            fences.clearRef('tasks', variant);
          }
        }
      }
    }
  }

  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    affectedIds: outcome.value.affectedIds,
    bulkUpdated: outcome.value.bulkUpdated,
    ftsUpdated: outcome.value.ftsUpdated,
  };
}

function recordSynchronousEvictionFences(
  fences: TombstoneFenceRegistry,
  cleanSeeds: readonly string[],
): FenceToken {
  const sharedEpoch = fences.captureFetchToken();
  for (const seed of cleanSeeds) {
    if (isExplicitTaskRef(seed)) {
      for (const variant of collectNormalizedTaskRefVariants(seed)) {
        fences.fenceRef('tasks', variant, { atEpoch: sharedEpoch });
      }
    } else {
      fences.fenceId('tasks', seed, { atEpoch: sharedEpoch });
    }
  }
  return sharedEpoch;
}

/**
 * Permanently evicts Tasks (and recursively cascaded Subtasks) from
 * `recent_opened_items` (strictly before row deletion), `tasks_cached_view_order`,
 * `tasks_cached_items`, and `tasks_search_items`, pruning deleted Subtasks from
 * surviving parents' `payload_json.subtasks` and engaging synchronous tombstone
 * fences before queueing so concurrent in-flight fetches cannot resurrect them.
 */
export async function evictTasksInStore(
  deps: TasksProjectionsReconcileDeps,
  idsOrRefs: readonly string[],
  options?: EvictTasksOptions,
): Promise<EvictTasksResult> {
  const cleanSeeds = dedupeStrings(idsOrRefs);
  if (cleanSeeds.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
    };
  }

  if (options?.signal?.aborted) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: 'aborted',
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
    };
  }

  const { cache, queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  if (queue.isTearingDown()) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: 'teardown',
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
    };
  }
  if (cache.getRebuildGeneration() !== expectedGeneration) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: 'stale_generation',
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
    };
  }
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const shouldFence = options?.fence !== false;

  // Fence synchronously BEFORE async queueing so concurrent in-flight fetches
  // captured before this eviction cannot resurrect the deleted Task(s).
  const fenceEpoch = shouldFence ? recordSynchronousEvictionFences(fences, cleanSeeds) : undefined;

  const outcome = await queue.runTransaction(
    (tx) =>
      evictTasksInTx(tx, {
        seedIdsOrRefs: cleanSeeds,
        fences,
        ...(fenceEpoch !== undefined ? { fenceEpoch } : {}),
      }),
    {
      laneKey: 'tasks:evict',
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
    };
  }

  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    deletedIds: outcome.value.deletedIds,
    bulkDeleted: outcome.value.bulkDeleted,
    ftsDeleted: outcome.value.ftsDeleted,
    recentItemsRemoved: outcome.value.recentItemsRemoved,
  };
}

function isSearchHitFencedForToken(
  fences: TombstoneFenceRegistry,
  hit: Pick<TaskOnlineSearchHitInput, 'taskId' | 'ref' | 'taskNumber' | 'parentId'>,
  fenceToken: FenceToken,
): boolean {
  if (fences.isEntityFenced('tasks', { id: hit.taskId, ref: hit.ref }, fenceToken)) {
    return true;
  }
  const refVariants = collectNormalizedTaskRefVariants(hit.ref, hit.taskNumber);
  for (const variant of refVariants) {
    if (fences.isRefFenced('tasks', variant, fenceToken)) {
      return true;
    }
  }
  const parentId = nullableText(hit.parentId);
  return parentId !== null && fences.isIdFenced('tasks', parentId, fenceToken);
}

function formatSearchHitRefPair(
  taskNumber: number | undefined,
  explicitRef: string | null | undefined,
): { readonly taskNumber: number; readonly taskRef: string; readonly taskRefSearch: string } {
  const pair = formatTaskRefPair(taskNumber, explicitRef);
  if (pair.taskNumber > 0 && pair.taskNumber < 10) {
    const padded = `T-0${pair.taskNumber}`;
    const unpadded = `T-${pair.taskNumber}`;
    return {
      taskNumber: pair.taskNumber,
      taskRef: padded,
      taskRefSearch: `${padded} ${unpadded}`,
    };
  }
  return pair;
}

/**
 * Ingests thin online Unified Search Task hits into `tasks_search_items` via
 * `INSERT OR IGNORE` inside the store write queue + shared FTS5 lane so richer
 * cached Task descriptions, Tags, or Waiting On fields are NEVER overwritten,
 * `deleted_at`/`archived_at` are preserved for `in:trash`/`in:archive`, and
 * any hit fenced against `fenceToken` (by ID, ref variant, or `parentId`) is dropped.
 */
export async function ingestTaskSearchHitsInStore(
  deps: TasksProjectionsReconcileDeps,
  hits: readonly TaskOnlineSearchHitInput[],
  options?: IngestTaskSearchHitsOptions,
): Promise<IngestTaskSearchHitsResult> {
  const deduped: TaskOnlineSearchHitInput[] = [];
  const seenIds = new Set<string>();
  for (const hit of hits) {
    const taskId = hit?.taskId?.trim();
    if (!taskId || seenIds.has(taskId)) {
      continue;
    }
    seenIds.add(taskId);
    deduped.push({ ...hit, taskId });
  }

  if (deduped.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      ingestedCount: 0,
      ignoredExistingCount: 0,
      droppedFencedCount: 0,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options?.fenceToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options?.priority ?? 'background';
  const indexedAt = options?.now ?? new Date().toISOString();

  const outcome = await queue.enqueue(
    'tasks:search-hits',
    async (scope): Promise<IngestTaskSearchHitsResult> => {
      const preSkip = scope.getSkipReason();
      if (preSkip) {
        return {
          ok: false,
          skipped: true,
          stoppedReason: preSkip,
          ingestedCount: 0,
          ignoredExistingCount: 0,
          droppedFencedCount: 0,
        };
      }

      let preDroppedFenced = 0;
      const candidates: TaskOnlineSearchHitInput[] = [];
      for (const hit of deduped) {
        if (isSearchHitFencedForToken(fences, hit, fenceToken)) {
          preDroppedFenced += 1;
          continue;
        }
        candidates.push(hit);
      }

      if (candidates.length === 0) {
        return {
          ok: true,
          skipped: false,
          stoppedReason: null,
          ingestedCount: 0,
          ignoredExistingCount: 0,
          droppedFencedCount: preDroppedFenced,
        };
      }

      const chunkStats: {
        readonly ingested: number;
        readonly ignoredExisting: number;
        readonly droppedFenced: number;
      }[] = [];

      const chunked = await scope.runChunked({
        items: candidates,
        writeChunk: async (tx, chunk) => {
          let ingested = 0;
          let ignoredExisting = 0;
          let droppedFenced = 0;

          for (const hit of chunk) {
            // Re-check fences inside EVERY transaction so synchronous fences arriving
            // while queued or between chunks drop stale search hits safely.
            if (isSearchHitFencedForToken(fences, hit, fenceToken)) {
              droppedFenced += 1;
              continue;
            }

            const { taskNumber, taskRef, taskRefSearch } = formatSearchHitRefPair(
              hit.taskNumber,
              hit.ref,
            );
            const tags = normalizeTaskTags(hit.tags);
            const res = await tx.run(
              `INSERT OR IGNORE INTO tasks_search_items (
                task_id,
                task_number,
                task_ref,
                task_ref_search,
                parent_id,
                parent_title,
                column_id,
                column_name,
                column_role,
                title,
                description,
                priority,
                due_date,
                due_time,
                start_date,
                return_date,
                completed_at,
                archived_at,
                deleted_at,
                has_recurrence,
                is_blocked,
                tags_json,
                tags_text,
                waiting_on_json,
                waiting_on_text,
                etag,
                updated_at,
                indexed_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '', NULL, '', ?)`,
              [
                hit.taskId,
                taskNumber,
                taskRef,
                taskRefSearch,
                nullableText(hit.parentId),
                (hit.parentTitle ?? '').trim(),
                (hit.columnId ?? '').trim(),
                (hit.columnName ?? '').trim(),
                (hit.columnRole ?? '').trim(),
                (hit.title ?? '').trim(),
                (hit.description ?? '').trim(),
                normalizeTaskPriority(hit.priority),
                nullableText(hit.dueDate),
                nullableText(hit.dueTime),
                nullableText(hit.startDate),
                nullableText(hit.returnDate),
                nullableText(hit.completedAt),
                nullableText(hit.archivedAt),
                nullableText(hit.deletedAt),
                hit.hasRecurrence ? 1 : 0,
                hit.isBlocked ? 1 : 0,
                JSON.stringify(tags),
                tags.join(' '),
                indexedAt,
              ],
            );
            if (res.changes > 0) {
              ingested += res.changes;
            } else {
              ignoredExisting += 1;
            }
          }

          chunkStats.push({ ingested, ignoredExisting, droppedFenced });
        },
      });

      let ingestedCount = 0;
      let ignoredExistingCount = 0;
      let droppedFencedCount = preDroppedFenced;
      for (let i = 0; i < chunked.chunksCommitted && i < chunkStats.length; i += 1) {
        ingestedCount += chunkStats[i]!.ingested;
        ignoredExistingCount += chunkStats[i]!.ignoredExisting;
        droppedFencedCount += chunkStats[i]!.droppedFenced;
      }

      return {
        ok: chunked.ok,
        skipped: !chunked.ok,
        stoppedReason: chunked.stoppedReason,
        ...(chunked.error !== undefined ? { error: chunked.error } : {}),
        ingestedCount,
        ignoredExistingCount,
        droppedFencedCount,
      };
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: outcome.reason,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ingestedCount: 0,
      ignoredExistingCount: 0,
      droppedFencedCount: 0,
    };
  }
  return outcome.value;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTaskStageResourceType(resourceType: string): boolean {
  return resourceType === 'column' || resourceType === 'task_column' || resourceType === 'stage';
}

function applyParentIdToPayloadRecord(
  payload: unknown,
  nextParentId: string | null,
): { readonly payload: unknown; readonly changed: boolean } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { payload, changed: false };
  }
  const record = { ...(payload as Record<string, unknown>) };
  const prevParentId = nullableText(typeof record.parent_id === 'string' ? record.parent_id : null);
  const hasParentTitle = record.parent_title !== undefined;
  if (prevParentId === nextParentId && (!hasParentTitle || nextParentId !== null)) {
    return { payload, changed: false };
  }
  if (nextParentId === null) {
    delete record.parent_id;
    delete record.parent_title;
  } else {
    record.parent_id = nextParentId;
    delete record.parent_title;
  }
  return { payload: record, changed: true };
}

async function pruneSubtaskFromOldParentInTx(
  tx: SqliteTransaction,
  oldParentId: string,
  subtaskId: string,
): Promise<void> {
  const parentRow = await tx.getFirst<{ readonly payload_json: string }>(
    'SELECT payload_json FROM tasks_cached_items WHERE task_id = ?',
    [oldParentId],
  );
  if (!parentRow) {
    return;
  }
  const parsed = safeJsonParse<unknown>(parentRow.payload_json);
  const pruned = pruneDeletedSubtasksFromPayload(parsed, new Set([subtaskId]));
  if (pruned.changed) {
    await tx.run('UPDATE tasks_cached_items SET payload_json = ? WHERE task_id = ?', [
      JSON.stringify(pruned.payload),
      oldParentId,
    ]);
  }
}

async function removeStageFromCachedStagesInTx(
  tx: SqliteTransaction,
  stageId: string,
): Promise<void> {
  const envelope = await readCacheValueEnvelopeTx<readonly TaskColumnResource[]>(
    tx,
    TASKS_CACHED_STAGES_KEY,
    {
      validate: (value): value is readonly TaskColumnResource[] => Array.isArray(value),
      fromLegacy: (raw) => {
        if (isPlainRecord(raw) && Array.isArray(raw.items)) {
          return {
            value: raw.items as readonly TaskColumnResource[],
            cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
            meta: typeof raw.timezone === 'string' ? { timezone: raw.timezone } : null,
          };
        }
        return undefined;
      },
    },
  );
  if (!envelope) {
    return;
  }
  const filtered = envelope.value.filter((stage) => stage.id !== stageId);
  if (filtered.length === envelope.value.length) {
    return;
  }
  await writeCacheValueEnvelopeTx(tx, TASKS_CACHED_STAGES_KEY, filtered, {
    ...(envelope.meta ? { meta: envelope.meta } : {}),
  });
}

/**
 * Tasks delta-sync reconciliation delegate (`SyncReconcileStoreDelegates['tasks']`)
 * executed atomically inside `createSyncReconcileCoordinator`'s bounded SQLite
 * chunk transaction and shared FTS5 write lane.
 *
 * Implements the full `#1685` Tasks cache operation matrix:
 * - Permanent `delete` tombstone: cascades cached Subtasks, prunes surviving parent
 *   `payload_json.subtasks`, deletes `recent_opened_items` before row deletion,
 *   clears view-order/bulk/FTS5 rows, and fences discovered IDs + refs at
 *   `context.markEpoch` (skipping any ID protected by `context.hasLaterLiveUpsert`).
 * - `upsert` with omitted/empty `parent_id` (or reparent): updates `parent_id`
 *   (clearing `parent_id = NULL` on promotion) on BOTH `tasks_cached_items`
 *   (column + `payload_json`, pruning from the old parent's embedded `subtasks`)
 *   AND `tasks_search_items` **before** any same-batch parent delete cascade runs.
 * - `upsert` with ETag mismatch: evicts stale `tasks_search_items` row while
 *   preserving `tasks_cached_items`, view order, and `recent_opened_items` until
 *   refetch settles `deleted_at`/`archived_at`.
 * - Stage (`column` / `task_column` / `stage`) `delete` tombstone: removes the
 *   Stage from cached Stages (`cache_values`) and evicts stale Stage-bound
 *   `tasks_search_items` rows while leaving moved Tasks in `tasks_cached_items`,
 *   `tasks_cached_view_order`, and `recent_opened_items` completely intact.
 */
export async function reconcileTasksSyncChangeInTx(
  change: StoreSyncChange,
  context: StoreSyncReconcileDelegateContext,
): Promise<StoreSyncReconcileDelegateResult | void> {
  if (change.pillar.trim().toLowerCase() !== 'tasks') {
    return;
  }
  const resourceId = change.resource_id.trim();
  if (!resourceId) {
    return;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  const op = change.op.trim().toLowerCase();
  const { tx } = context;

  if (resourceType === 'task') {
    if (op === 'delete') {
      const evicted = await evictTasksInTx(tx, {
        seedIdsOrRefs: [resourceId],
        fences: context.fences,
        fenceEpoch: context.markEpoch,
        shouldFenceId: (id) => !context.hasLaterLiveUpsert('tasks', id),
      });
      return {
        evicted: evicted.bulkDeleted + evicted.ftsDeleted,
        recentItemsRemoved: evicted.recentItemsRemoved,
      };
    }

    if (op === 'upsert') {
      const incomingParentId = nullableText(change.parent_id);
      const etag = (change.etag ?? '').trim();

      const bulkRow = await tx.getFirst<{
        readonly parent_id: string | null;
        readonly payload_json: string;
      }>('SELECT parent_id, payload_json FROM tasks_cached_items WHERE task_id = ?', [resourceId]);
      const ftsRow = await tx.getFirst<{ readonly parent_id: string | null }>(
        'SELECT parent_id FROM tasks_search_items WHERE task_id = ?',
        [resourceId],
      );

      const oldParentIds = new Set<string>();
      const bulkParentId = nullableText(bulkRow?.parent_id);
      const ftsParentId = nullableText(ftsRow?.parent_id);

      if (bulkRow && bulkParentId !== incomingParentId) {
        if (bulkParentId) {
          oldParentIds.add(bulkParentId);
        }
        let nextPayloadJson = bulkRow.payload_json;
        const parsed = safeJsonParse<unknown>(bulkRow.payload_json);
        if (parsed !== null) {
          const updated = applyParentIdToPayloadRecord(parsed, incomingParentId);
          if (updated.changed) {
            nextPayloadJson = JSON.stringify(updated.payload);
          }
        }
        await tx.run(
          'UPDATE tasks_cached_items SET parent_id = ?, payload_json = ? WHERE task_id = ?',
          [incomingParentId, nextPayloadJson, resourceId],
        );
      }

      if (ftsRow && ftsParentId !== incomingParentId) {
        if (ftsParentId) {
          oldParentIds.add(ftsParentId);
        }
        await tx.run(
          "UPDATE tasks_search_items SET parent_id = ?, parent_title = '' WHERE task_id = ?",
          [incomingParentId, resourceId],
        );
      }

      for (const oldParentId of oldParentIds) {
        await pruneSubtaskFromOldParentInTx(tx, oldParentId, resourceId);
      }

      let evicted = 0;
      if (etag) {
        const delStale = await tx.run(
          "DELETE FROM tasks_search_items WHERE task_id = ? AND COALESCE(etag, '') <> ?",
          [resourceId, etag],
        );
        evicted += delStale.changes;
      }

      return { evicted, recentItemsRemoved: 0 };
    }
    return;
  }

  if (isTaskStageResourceType(resourceType) && op === 'delete') {
    await removeStageFromCachedStagesInTx(tx, resourceId);
    const delFts = await tx.run('DELETE FROM tasks_search_items WHERE column_id = ?', [resourceId]);
    return { evicted: delFts.changes, recentItemsRemoved: 0 };
  }
}

export function createTasksSyncReconcileDelegate(): StoreSyncReconcileDelegate {
  return reconcileTasksSyncChangeInTx;
}
