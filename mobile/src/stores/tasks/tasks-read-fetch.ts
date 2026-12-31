import {
  isAPIError,
  LATEST_SEQ_HEADER,
  parseLatestSeq,
  requireData,
  type OutpostApiClient,
} from '@outpost/api-client';

import { isValidCivilDate } from '../../calendar-primitives/wall-clock';
import type { CacheOperationPriority } from '../../storage/cache-db';
import type { SqliteBindValue, SqliteQueryExecutor, SqliteTransaction } from '../../storage/types';
import { normalizeTagList } from '../../tags/normalize-tag-list';
import type {
  TaskColumnResource,
  TaskCountsResource,
  TaskPriority,
  TaskResource,
  TasksPageResource,
  TasksStageMetaMap,
  TaskTagCountResource,
} from '../../tasks/types';
import { readCacheValueEnvelope, writeCacheValueEnvelopeTx } from '../core/cache-values';
import type { StoreCoreBundle } from '../core/index';
import type {
  FenceToken,
  TombstoneFenceRegistry,
  TombstoneFenceTarget,
} from '../core/tombstone-fence';
import type {
  StoreFetchWriteOptions,
  StoreWriteOutcome,
  StoreWriteSkipReason,
} from '../core/types';
import type { StoreWriteBaseOptions, StoreWriteLaneScope } from '../core/write-queue';

export const DEFAULT_PAGED_TASKS_LIMIT = 50;
const TASKS_LIST_PAGE_LIMIT = 200;
const SQL_IN_CHUNK_LIMIT = 200;

export const TASKS_CACHED_STAGES_KEY = 'tasks:cached:stages';
export const TASKS_CACHED_COUNTS_KEY = 'tasks:cached:counts';
export const TASKS_CACHED_TAGS_KEY = 'tasks:cached:tags';
export const TASKS_CACHED_ARCHIVE_PAGE1_KEY = 'tasks:cached:archive:page1';

export type TasksActiveViewName = 'all' | 'today' | 'upcoming';
export type TasksPagedViewName = 'archive' | 'trash';
export type TasksCachedViewName = TasksActiveViewName | 'archive';
export type TasksStoreApiClientMode = 'foreground' | 'background';

export type TasksStoreCacheWriteOutcome = 'committed' | 'scheduled' | 'skipped' | 'failed';

export interface TasksStoreFetchResult<T> {
  readonly data: T;
  readonly latestSeq: string | null;
  /** `true` when the local SQLite cache write for this fetch committed cleanly. */
  readonly cacheCommitted: boolean;
  /** Detailed local SQLite write status for this fetch. */
  readonly cacheWriteOutcome: TasksStoreCacheWriteOutcome;
}

export interface TasksStoreFetchOptions extends StoreFetchWriteOptions {
  /** Selects interactive (`'foreground'`, default) or background (`'background'`) API client. */
  readonly client?: TasksStoreApiClientMode;
  /** Optional SQLite queue priority override for cache writes. */
  readonly priority?: CacheOperationPriority;
}

export interface ReadTasksViewOptions {
  readonly tags?: readonly string[];
  readonly limit?: number;
  readonly offset?: number;
}

export interface ReadTasksByStageOptions {
  readonly includeArchived?: boolean;
  readonly includeDeleted?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ReadSubtasksOptions {
  readonly includeDeleted?: boolean;
}

export interface ReadCalendarTasksRangeOptions {
  readonly from: string;
  readonly to: string;
}

export interface FetchTaskStagesOptions extends TasksStoreFetchOptions {
  readonly timezone: string;
}

export interface FetchTaskCountsOptions extends TasksStoreFetchOptions {
  readonly timezone: string;
}

export type FetchTaskTagsOptions = TasksStoreFetchOptions;

export interface FetchTasksViewOptions extends TasksStoreFetchOptions {
  readonly view: TasksActiveViewName;
  readonly timezone: string;
  readonly tags?: readonly string[];
  readonly stageMetaById?: TasksStageMetaMap;
}

export interface FetchPagedTasksOptions extends TasksStoreFetchOptions {
  readonly view: TasksPagedViewName;
  readonly timezone: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly stageMetaById?: TasksStageMetaMap;
}

export interface FetchTaskOptions extends TasksStoreFetchOptions {
  readonly idOrRef: string;
  readonly timezone?: string;
  readonly stageMetaById?: TasksStageMetaMap;
}

export interface FetchCalendarTasksRangeOptions extends TasksStoreFetchOptions {
  readonly from: string;
  readonly to: string;
  readonly timezone: string;
  readonly stageMetaById?: TasksStageMetaMap;
}

export interface TasksReadFetchDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface PreparedTaskWriteEntry {
  readonly task: TaskResource;
  readonly parentId: string | null;
  readonly parentTitle: string;
}

export interface EvictTasksInTxOptions {
  readonly seedIdsOrRefs: readonly string[];
  readonly fences: TombstoneFenceRegistry;
  readonly fenceEpoch?: FenceToken;
  readonly shouldFenceId?: (taskId: string) => boolean;
  readonly includeTrashed?: boolean;
  /**
   * When `true`, filters seed IDs/refs so any cached Task whose rows have
   * `deleted_at IS NULL` across `tasks_cached_items` and `tasks_search_items`
   * is skipped and never evicted or fenced (used by Empty Trash).
   */
  readonly onlyIfTrashed?: boolean;
}

export interface EvictTasksInTxResult {
  readonly deletedIds: readonly string[];
  readonly bulkDeleted: number;
  readonly ftsDeleted: number;
  readonly recentItemsRemoved: number;
}

interface RawTaskCachedRow {
  readonly task_id: string;
  readonly task_ref: string;
  readonly parent_id: string | null;
  readonly column_id: string;
  readonly position: string;
  readonly due_date: string | null;
  readonly start_date: string | null;
  readonly completed_at: string | null;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly tags_json: string;
  readonly payload_json: string;
  readonly etag: string | null;
  readonly updated_at: string;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

interface RawTaskSearchRow {
  readonly task_id: string;
  readonly task_number: number;
  readonly task_ref: string;
  readonly parent_id: string | null;
  readonly parent_title: string;
  readonly column_id: string;
  readonly title: string;
  readonly description: string;
  readonly priority: string;
  readonly due_date: string | null;
  readonly due_time: string | null;
  readonly start_date: string | null;
  readonly return_date: string | null;
  readonly completed_at: string | null;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly has_recurrence: number;
  readonly is_blocked: number;
  readonly tags_json: string;
  readonly etag: string | null;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

interface ExistingTaskFreshness {
  bulkVersion: number | null;
  bulkUpdatedAt: string;
  bulkSubtasks: readonly TaskResource[] | null;
  ftsUpdatedAt: string;
}

const EXPLICIT_TASK_REF_RE = /^t-0*(\d+)$/i;

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  const parsed = safeJsonParse<unknown>(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

export function nullableText(val: string | null | undefined): string | null {
  const trimmed = (val ?? '').trim();
  return trimmed ? trimmed : null;
}

export function dedupeStrings(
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

export function normalizeTaskTag(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().replace(/^#+/u, '').trim().toLowerCase();
}

export function normalizeTaskTags(
  tags: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const norm = normalizeTaskTag(raw);
    if (!norm || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function normalizeTaskPriority(raw: string | null | undefined): TaskPriority {
  const lower = (raw ?? '').trim().toLowerCase();
  if (lower === 'low' || lower === 'medium' || lower === 'high') {
    return lower;
  }
  return 'none';
}

export function isExplicitTaskRef(value: string): boolean {
  return EXPLICIT_TASK_REF_RE.test(value.trim());
}

/**
 * Formats canonical `task_number`, `task_ref`, and `task_ref_search` fields
 * matching `tasks_search_items` / `stores.search` FTS5 indexing rules.
 */
export function formatTaskRefPair(
  taskNumber: number | undefined,
  explicitRef: string | null | undefined,
): { readonly taskNumber: number; readonly taskRef: string; readonly taskRefSearch: string } {
  let num =
    typeof taskNumber === 'number' && Number.isSafeInteger(taskNumber) && taskNumber > 0
      ? taskNumber
      : 0;
  const trimmedRef = (explicitRef ?? '').trim();
  if (num === 0 && trimmedRef) {
    const match = EXPLICIT_TASK_REF_RE.exec(trimmedRef);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        num = parsed;
      }
    }
  }
  if (num > 0) {
    const canonical = trimmedRef || (num < 10 ? `T-0${num}` : `T-${num}`);
    const refSearch = num < 10 ? `${canonical} T-${num}` : canonical;
    return { taskNumber: num, taskRef: canonical, taskRefSearch: refSearch };
  }
  return { taskNumber: 0, taskRef: trimmedRef, taskRefSearch: trimmedRef };
}

/**
 * Returns normalized lowercase ref keys covering both padded (`t-07`) and
 * unpadded (`t-7`) forms for single-digit `T-` refs so lookups and fences
 * match consistently regardless of input casing or zero-padding.
 */
export function collectNormalizedTaskRefVariants(
  explicitRef: string | null | undefined,
  taskNumber?: number,
): readonly string[] {
  const variants = new Set<string>();
  const trimmed = (explicitRef ?? '').trim();
  if (trimmed) {
    const lower = trimmed.toLowerCase();
    variants.add(lower);
    const match = EXPLICIT_TASK_REF_RE.exec(trimmed);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        variants.add(`t-${parsed}`);
        if (parsed < 10) {
          variants.add(`t-0${parsed}`);
        }
      }
    }
  }
  if (typeof taskNumber === 'number' && Number.isSafeInteger(taskNumber) && taskNumber > 0) {
    variants.add(`t-${taskNumber}`);
    if (taskNumber < 10) {
      variants.add(`t-0${taskNumber}`);
    }
  }
  return [...variants];
}

function lookupStageMeta(
  stageMetaById: TasksStageMetaMap | undefined,
  columnId: string,
): { readonly name: string; readonly role: string } {
  if (!stageMetaById || !columnId) {
    return { name: '', role: '' };
  }
  const entry =
    stageMetaById instanceof Map
      ? stageMetaById.get(columnId)
      : (
          stageMetaById as Readonly<
            Record<string, { readonly name: string; readonly role?: string | null } | undefined>
          >
        )[columnId];
  return {
    name: (entry?.name ?? '').trim(),
    role: (entry?.role ?? '').trim(),
  };
}

function parseFiniteVersion(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return null;
}

function isTaskCountsResource(value: unknown): value is TaskCountsResource {
  return (
    isPlainRecord(value) &&
    ('today_count' in value ||
      'due_today_count' in value ||
      'overdue_count' in value ||
      'upcoming_count' in value)
  );
}

function normalizeOptionalLimit(limit: number | undefined): number | null {
  if (limit === undefined || !Number.isFinite(limit)) {
    return null;
  }
  return Math.max(0, Math.floor(limit));
}

function normalizeOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset) || offset <= 0) {
    return 0;
  }
  return Math.floor(offset);
}

function taskTagsMatchSelected(
  tags: readonly string[] | null | undefined,
  normalizedSelected: readonly string[],
): boolean {
  if (!tags || tags.length === 0) {
    return false;
  }
  for (const rawTag of tags) {
    const taskTag = normalizeTaskTag(rawTag);
    if (!taskTag) {
      continue;
    }
    for (const wanted of normalizedSelected) {
      if (taskTag === wanted || taskTag.startsWith(`${wanted}/`)) {
        return true;
      }
    }
  }
  return false;
}

function payloadSubtasksMatchSelected(
  payload: unknown,
  normalizedSelected: readonly string[],
  visited = new Set<unknown>(),
): boolean {
  if (!payload || typeof payload !== 'object' || visited.has(payload)) {
    return false;
  }
  visited.add(payload);
  const rawSubtasks = (payload as { readonly subtasks?: unknown }).subtasks;
  if (!Array.isArray(rawSubtasks) || rawSubtasks.length === 0) {
    return false;
  }
  for (const sub of rawSubtasks) {
    if (!sub || typeof sub !== 'object') {
      continue;
    }
    const subTags = (sub as { readonly tags?: unknown }).tags;
    if (
      Array.isArray(subTags) &&
      taskTagsMatchSelected(
        subTags.filter((entry): entry is string => typeof entry === 'string'),
        normalizedSelected,
      )
    ) {
      return true;
    }
    if (payloadSubtasksMatchSelected(sub, normalizedSelected, visited)) {
      return true;
    }
  }
  return false;
}

export function pruneDeletedSubtasksFromPayload(
  payload: unknown,
  deletedIds: ReadonlySet<string>,
): { readonly payload: unknown; readonly changed: boolean } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { payload, changed: false };
  }
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.subtasks) || record.subtasks.length === 0) {
    return { payload, changed: false };
  }
  let changed = false;
  const nextSubtasks: unknown[] = [];
  for (const rawSub of record.subtasks) {
    if (rawSub && typeof rawSub === 'object') {
      const subId = (rawSub as { readonly id?: unknown }).id;
      if (typeof subId === 'string' && deletedIds.has(subId)) {
        changed = true;
        continue;
      }
      const nested = pruneDeletedSubtasksFromPayload(rawSub, deletedIds);
      if (nested.changed) {
        changed = true;
        nextSubtasks.push(nested.payload);
        continue;
      }
    }
    nextSubtasks.push(rawSub);
  }
  if (!changed) {
    return { payload, changed: false };
  }
  return {
    payload: { ...record, subtasks: nextSubtasks },
    changed: true,
  };
}

function hydrateTaskPayloadFromCachedRow(row: RawTaskCachedRow): TaskResource | null {
  const payload = safeJsonParse<TaskResource>(row.payload_json);
  if (!payload || typeof payload !== 'object' || typeof payload.id !== 'string') {
    return null;
  }
  // Keep lifecycle timestamps and parent linkage aligned with indexed columns
  // in case a local projection or sync reparent updated columns in place.
  const payloadDeleted = payload.deleted_at ?? null;
  const payloadArchived = payload.archived_at ?? null;
  const payloadParentId = nullableText(payload.parent_id);
  const rowParentId = nullableText(row.parent_id);
  if (
    payloadDeleted === row.deleted_at &&
    payloadArchived === row.archived_at &&
    payloadParentId === rowParentId
  ) {
    return payload;
  }
  const next: Record<string, unknown> = { ...payload };
  if (row.deleted_at) {
    next.deleted_at = row.deleted_at;
  } else {
    delete next.deleted_at;
  }
  if (row.archived_at) {
    next.archived_at = row.archived_at;
  } else {
    delete next.archived_at;
  }
  if (rowParentId) {
    next.parent_id = rowParentId;
  } else {
    delete next.parent_id;
  }
  return next as unknown as TaskResource;
}

function mapSearchRowToTaskResource(row: RawTaskSearchRow, fallbackRef?: string): TaskResource {
  const tags = parseJsonStringArray(row.tags_json);
  return {
    id: row.task_id,
    task_number: row.task_number,
    ref: row.task_ref || fallbackRef || row.task_id,
    column_id: row.column_id,
    ...(row.parent_id ? { parent_id: row.parent_id } : {}),
    ...(row.parent_title ? { parent_title: row.parent_title } : {}),
    title: row.title,
    description: row.description,
    priority: normalizeTaskPriority(row.priority),
    position: '0',
    ...(row.due_date ? { due_date: row.due_date } : {}),
    ...(row.due_time ? { due_time: row.due_time } : {}),
    ...(row.start_date ? { start_date: row.start_date } : {}),
    ...(row.return_date ? { return_date: row.return_date } : {}),
    ...(row.completed_at ? { completed_at: row.completed_at } : {}),
    ...(row.archived_at ? { archived_at: row.archived_at } : {}),
    ...(row.deleted_at ? { deleted_at: row.deleted_at } : {}),
    has_recurrence: row.has_recurrence === 1,
    is_blocked: row.is_blocked === 1,
    ...(tags.length > 0 ? { tags } : {}),
    created_at: row.updated_at || '',
    updated_at: row.updated_at || '',
    version: 1,
    etag: row.etag ?? '',
  };
}

export function isTaskFencedForToken(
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

export function isTaskOrParentFencedForToken(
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

export function buildSupersedeTargetsForTask(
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

export function pruneFencedSubtasksRecursive(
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

function shouldApplyTaskUpdate(
  candidateVersion: number | null,
  candidateUpdatedAt: string,
  existing: ExistingTaskFreshness | undefined,
): boolean {
  if (!existing) {
    return true;
  }

  const ftsStrictlyNewerThanBulk =
    existing.ftsUpdatedAt !== '' &&
    (existing.bulkUpdatedAt === '' ||
      compareIsoTimestamps(existing.ftsUpdatedAt, existing.bulkUpdatedAt) > 0);

  // When FTS is strictly newer than bulk, require candidate `updated_at >= ftsUpdatedAt`
  // even if candidate `version` exceeds the older bulk row's `version`, so neither table
  // regresses behind the fresher FTS state.
  if (
    ftsStrictlyNewerThanBulk &&
    candidateUpdatedAt !== '' &&
    compareIsoTimestamps(candidateUpdatedAt, existing.ftsUpdatedAt) < 0
  ) {
    return false;
  }

  const existingUpdatedAt =
    existing.bulkUpdatedAt === ''
      ? existing.ftsUpdatedAt
      : existing.ftsUpdatedAt === ''
        ? existing.bulkUpdatedAt
        : compareIsoTimestamps(existing.bulkUpdatedAt, existing.ftsUpdatedAt) >= 0
          ? existing.bulkUpdatedAt
          : existing.ftsUpdatedAt;

  // Single combined freshness check: compare numeric `version` when present on
  // both sides, falling back to numeric ISO `updated_at` across both tables.
  if (candidateVersion !== null && existing.bulkVersion !== null) {
    if (candidateVersion < existing.bulkVersion) {
      return false;
    }
    if (candidateVersion > existing.bulkVersion) {
      return true;
    }
    if (candidateUpdatedAt !== '' && existingUpdatedAt !== '') {
      return compareIsoTimestamps(candidateUpdatedAt, existingUpdatedAt) >= 0;
    }
    return true;
  }

  if (candidateUpdatedAt !== '' && existingUpdatedAt !== '') {
    return compareIsoTimestamps(candidateUpdatedAt, existingUpdatedAt) >= 0;
  }
  return true;
}

/**
 * Prepares unfenced top-level + nested subtask entries from raw API Task resources,
 * deduplicating by `task.id` while preferring fresher entries and top-level payloads.
 */
export function prepareUnfencedTaskEntries(
  tasks: readonly TaskResource[],
  fences: TombstoneFenceRegistry,
  fetchToken: FenceToken,
): {
  readonly entries: readonly PreparedTaskWriteEntry[];
  readonly orderedTopLevelIds: readonly string[];
  readonly supersedeTargets: readonly TombstoneFenceTarget[];
} {
  const byId = new Map<string, PreparedTaskWriteEntry>();
  const orderedTopLevelIds: string[] = [];
  const seenOrder = new Set<string>();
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
    if (!seenOrder.has(taskId)) {
      seenOrder.add(taskId);
      orderedTopLevelIds.push(taskId);
    }
  }

  const entries = [...byId.values()];
  const supersedeTargets: TombstoneFenceTarget[] = [];
  for (const entry of entries) {
    for (const target of buildSupersedeTargetsForTask(entry.task)) {
      supersedeTargets.push(target);
    }
  }

  return { entries, orderedTopLevelIds, supersedeTargets };
}

/**
 * Atomically upserts prepared Tasks into BOTH `tasks_cached_items` and
 * `tasks_search_items` inside the caller's active `tx` (which MUST already own
 * the shared FTS lane via `useFtsLane: true`), applying ONE combined freshness
 * predicate (`version` when present, else `updated_at`) across both tables.
 */
export async function upsertTasksBulkAndFtsInTx(
  tx: SqliteTransaction,
  entries: readonly PreparedTaskWriteEntry[],
  options: {
    readonly now: string;
    readonly stageMetaById?: TasksStageMetaMap;
    readonly bypassFreshnessCheck?: boolean;
  },
): Promise<{ readonly writtenCount: number; readonly skippedStaleCount: number }> {
  if (entries.length === 0) {
    return { writtenCount: 0, skippedStaleCount: 0 };
  }

  const existingById = new Map<string, ExistingTaskFreshness>();

  if (!options.bypassFreshnessCheck) {
    const uniqueIds = dedupeStrings(entries.map((entry) => entry.task.id));
    for (let i = 0; i < uniqueIds.length; i += SQL_IN_CHUNK_LIMIT) {
      const slice = uniqueIds.slice(i, i + SQL_IN_CHUNK_LIMIT);
      const placeholders = slice.map(() => '?').join(', ');

      const bulkRows = await tx.getAll<{
        readonly task_id: string;
        readonly updated_at: string;
        readonly payload_valid: number;
        readonly payload_version: number | null;
        readonly payload_subtasks_json: string | null;
      }>(
        `SELECT
           task_id,
           updated_at,
           json_valid(payload_json) AS payload_valid,
           CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.version') END AS payload_version,
           CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.subtasks') END AS payload_subtasks_json
         FROM tasks_cached_items
         WHERE task_id IN (${placeholders})`,
        slice,
      );
      for (const row of bulkRows) {
        if (row.payload_valid !== 1) {
          // Treat corrupt `payload_json` as absent so the next fetch self-heals it cleanly.
          existingById.set(row.task_id, {
            bulkVersion: null,
            bulkUpdatedAt: '',
            bulkSubtasks: null,
            ftsUpdatedAt: '',
          });
          continue;
        }
        const parsedSubtasks = safeJsonParse<unknown>(row.payload_subtasks_json);
        const bulkSubtasks =
          Array.isArray(parsedSubtasks) && parsedSubtasks.length > 0
            ? (parsedSubtasks as readonly TaskResource[])
            : null;
        existingById.set(row.task_id, {
          bulkVersion: parseFiniteVersion(row.payload_version),
          bulkUpdatedAt: (row.updated_at ?? '').trim(),
          bulkSubtasks,
          ftsUpdatedAt: '',
        });
      }

      const ftsRows = await tx.getAll<{
        readonly task_id: string;
        readonly updated_at: string;
      }>(
        `SELECT task_id, updated_at
         FROM tasks_search_items
         WHERE task_id IN (${placeholders})`,
        slice,
      );
      for (const row of ftsRows) {
        const current = existingById.get(row.task_id);
        const ftsUpdatedAt = (row.updated_at ?? '').trim();
        if (current) {
          current.ftsUpdatedAt = ftsUpdatedAt;
        } else {
          existingById.set(row.task_id, {
            bulkVersion: null,
            bulkUpdatedAt: '',
            bulkSubtasks: null,
            ftsUpdatedAt,
          });
        }
      }
    }
  }

  let writtenCount = 0;
  let skippedStaleCount = 0;

  for (const entry of entries) {
    const { task } = entry;
    const taskId = task.id.trim();
    if (!taskId) {
      continue;
    }

    const candidateVersion = parseFiniteVersion(task.version);
    const candidateUpdatedAt = (task.updated_at ?? '').trim();
    const existing = existingById.get(taskId);

    if (
      !options.bypassFreshnessCheck &&
      !shouldApplyTaskUpdate(candidateVersion, candidateUpdatedAt, existing)
    ) {
      skippedStaleCount += 1;
      continue;
    }

    // Preserve previously cached embedded `subtasks` when a non-embedding
    // endpoint (e.g. Today/Upcoming/Calendar) refreshes the same version without
    // sending `subtasks`.
    const effectiveTask: TaskResource =
      task.subtasks === undefined &&
      existing !== undefined &&
      existing.bulkSubtasks !== null &&
      existing.bulkSubtasks.length > 0 &&
      candidateVersion !== null &&
      existing.bulkVersion !== null &&
      candidateVersion === existing.bulkVersion
        ? { ...task, subtasks: [...existing.bulkSubtasks] }
        : task;

    const { taskNumber, taskRef, taskRefSearch } = formatTaskRefPair(
      effectiveTask.task_number,
      effectiveTask.ref,
    );
    const taskRefLower = taskRef.toLowerCase();
    const parentId = entry.parentId;
    const parentTitle = entry.parentTitle;
    const columnId = (effectiveTask.column_id ?? '').trim();
    const colMeta = lookupStageMeta(options.stageMetaById, columnId);
    const position = (effectiveTask.position ?? '').trim();
    const dueDate = nullableText(effectiveTask.due_date);
    const dueTime = nullableText(effectiveTask.due_time);
    const startDate = nullableText(effectiveTask.start_date);
    const returnDate = nullableText(effectiveTask.return_date);
    const completedAt = nullableText(effectiveTask.completed_at);
    const archivedAt = nullableText(effectiveTask.archived_at);
    const deletedAt = nullableText(effectiveTask.deleted_at);
    const tags = normalizeTaskTags(effectiveTask.tags);
    const tagsJson = JSON.stringify(tags);
    const waitingLabels = (effectiveTask.waiting_on ?? []).map(
      (item) => item.label?.trim() || item.task_ref?.trim() || item.target_id?.trim() || '',
    );
    const waitingOn = dedupeStrings(waitingLabels);
    const isBlocked = effectiveTask.is_blocked ?? waitingOn.length > 0;
    const etag = nullableText(effectiveTask.etag);

    await tx.run(
      `INSERT INTO tasks_cached_items (
        task_id,
        task_ref,
        task_ref_lower,
        parent_id,
        column_id,
        position,
        due_date,
        start_date,
        completed_at,
        archived_at,
        deleted_at,
        tags_json,
        payload_json,
        etag,
        updated_at,
        cached_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        task_ref = excluded.task_ref,
        task_ref_lower = excluded.task_ref_lower,
        parent_id = excluded.parent_id,
        column_id = excluded.column_id,
        position = excluded.position,
        due_date = excluded.due_date,
        start_date = excluded.start_date,
        completed_at = excluded.completed_at,
        archived_at = excluded.archived_at,
        deleted_at = excluded.deleted_at,
        tags_json = excluded.tags_json,
        payload_json = excluded.payload_json,
        etag = excluded.etag,
        updated_at = excluded.updated_at,
        cached_at = excluded.cached_at`,
      [
        taskId,
        taskRef,
        taskRefLower,
        parentId,
        columnId,
        position,
        dueDate,
        startDate,
        completedAt,
        archivedAt,
        deletedAt,
        tagsJson,
        JSON.stringify(effectiveTask),
        etag,
        candidateUpdatedAt,
        options.now,
      ],
    );

    await tx.run(
      `INSERT INTO tasks_search_items (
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        task_number = excluded.task_number,
        task_ref = excluded.task_ref,
        task_ref_search = excluded.task_ref_search,
        parent_id = excluded.parent_id,
        parent_title = CASE
          WHEN excluded.parent_title <> '' THEN excluded.parent_title
          WHEN COALESCE(tasks_search_items.parent_id, '') = COALESCE(excluded.parent_id, '')
            THEN tasks_search_items.parent_title
          ELSE ''
        END,
        column_id = excluded.column_id,
        column_name = CASE
          WHEN excluded.column_name <> '' THEN excluded.column_name
          WHEN tasks_search_items.column_id = excluded.column_id
            THEN tasks_search_items.column_name
          ELSE ''
        END,
        column_role = CASE
          WHEN excluded.column_role <> '' THEN excluded.column_role
          WHEN tasks_search_items.column_id = excluded.column_id
            THEN tasks_search_items.column_role
          ELSE ''
        END,
        title = excluded.title,
        description = excluded.description,
        priority = excluded.priority,
        due_date = excluded.due_date,
        due_time = excluded.due_time,
        start_date = excluded.start_date,
        return_date = excluded.return_date,
        completed_at = excluded.completed_at,
        archived_at = excluded.archived_at,
        deleted_at = excluded.deleted_at,
        has_recurrence = excluded.has_recurrence,
        is_blocked = excluded.is_blocked,
        tags_json = excluded.tags_json,
        tags_text = excluded.tags_text,
        waiting_on_json = excluded.waiting_on_json,
        waiting_on_text = excluded.waiting_on_text,
        etag = excluded.etag,
        updated_at = excluded.updated_at,
        indexed_at = excluded.indexed_at`,
      [
        taskId,
        taskNumber,
        taskRef,
        taskRefSearch,
        parentId,
        parentTitle,
        columnId,
        colMeta.name,
        colMeta.role,
        (effectiveTask.title ?? '').trim(),
        (effectiveTask.description ?? '').trim(),
        normalizeTaskPriority(effectiveTask.priority),
        dueDate,
        dueTime,
        startDate,
        returnDate,
        completedAt,
        archivedAt,
        deletedAt,
        effectiveTask.has_recurrence ? 1 : 0,
        isBlocked ? 1 : 0,
        tagsJson,
        tags.join(' '),
        JSON.stringify(waitingOn),
        waitingOn.join('\n'),
        etag,
        candidateUpdatedAt,
        options.now,
      ],
    );

    existingById.set(taskId, {
      bulkVersion: candidateVersion,
      bulkUpdatedAt: candidateUpdatedAt,
      bulkSubtasks:
        Array.isArray(effectiveTask.subtasks) && effectiveTask.subtasks.length > 0
          ? effectiveTask.subtasks
          : null,
      ftsUpdatedAt: candidateUpdatedAt,
    });
    writtenCount += 1;
  }

  return { writtenCount, skippedStaleCount };
}

async function replaceTaskViewOrderInTx(
  tx: SqliteTransaction,
  viewName: TasksCachedViewName,
  orderedTaskIds: readonly string[],
  now: string,
): Promise<void> {
  await tx.run('DELETE FROM tasks_cached_view_order WHERE view_name = ?', [viewName]);
  for (let ordinal = 0; ordinal < orderedTaskIds.length; ordinal += 1) {
    await tx.run(
      `INSERT INTO tasks_cached_view_order (view_name, task_id, ordinal, cached_at)
       VALUES (?, ?, ?, ?)`,
      [viewName, orderedTaskIds[ordinal]!, ordinal, now],
    );
  }
}

/**
 * Atomically evicts Tasks (and recursively cascaded Subtasks) from
 * `recent_opened_items` (strictly BEFORE row deletion), `tasks_cached_view_order`,
 * `tasks_cached_items`, and `tasks_search_items`, prunes deleted Subtask IDs
 * from surviving parents' `payload_json.subtasks`, and records tombstone fences
 * for all discovered IDs and refs at `options.fenceEpoch`.
 */
export async function evictTasksInTx(
  tx: SqliteTransaction,
  options: EvictTasksInTxOptions,
): Promise<EvictTasksInTxResult> {
  const cleanSeeds = dedupeStrings(options.seedIdsOrRefs);
  const includeTrashed = Boolean(options.includeTrashed);
  const onlyIfTrashed = Boolean(options.onlyIfTrashed);
  if (cleanSeeds.length === 0 && !includeTrashed) {
    return { deletedIds: [], bulkDeleted: 0, ftsDeleted: 0, recentItemsRemoved: 0 };
  }

  const toDelete = new Set<string>();
  const refsByTaskId = new Map<string, Set<string>>();
  const survivingParents = new Set<string>();

  const recordRefForTask = (taskId: string, rawRef: string | null | undefined) => {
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

  // 1a. Optionally discover all locally cached trashed tasks (used by Empty Trash).
  if (includeTrashed) {
    const bulkTrashed = await tx.getAll<{
      readonly task_id: string;
      readonly task_ref: string;
      readonly parent_id: string | null;
    }>(
      `SELECT task_id, task_ref, parent_id
       FROM tasks_cached_items
       WHERE deleted_at IS NOT NULL`,
    );
    for (const row of bulkTrashed) {
      toDelete.add(row.task_id);
      recordRefForTask(row.task_id, row.task_ref);
      if (row.parent_id && row.parent_id.trim()) {
        survivingParents.add(row.parent_id.trim());
      }
    }

    const ftsTrashed = await tx.getAll<{
      readonly task_id: string;
      readonly task_ref: string;
      readonly parent_id: string | null;
    }>(
      `SELECT task_id, task_ref, parent_id
       FROM tasks_search_items
       WHERE deleted_at IS NOT NULL`,
    );
    for (const row of ftsTrashed) {
      toDelete.add(row.task_id);
      recordRefForTask(row.task_id, row.task_ref);
      if (row.parent_id && row.parent_id.trim()) {
        survivingParents.add(row.parent_id.trim());
      }
    }
  }

  // 1b. Resolve seeds (IDs or case-insensitive T- refs) against both tables.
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
    }>(
      `SELECT task_id, task_ref, parent_id, deleted_at
       FROM tasks_cached_items
       WHERE task_id = ? OR task_ref_lower IN (${refPlaceholders})`,
      [seed, ...refVariants],
    );

    const ftsMatches = await tx.getAll<{
      readonly task_id: string;
      readonly task_ref: string;
      readonly parent_id: string | null;
      readonly deleted_at: string | null;
    }>(
      `SELECT task_id, task_ref, parent_id, deleted_at
       FROM tasks_search_items
       WHERE task_id = ? OR LOWER(task_ref) IN (${refPlaceholders})`,
      [seed, ...refVariants],
    );

    if (onlyIfTrashed) {
      // Group matches by task_id so a cached task is only evicted if at least one
      // table records `deleted_at IS NOT NULL`. Any live cached task (`deleted_at IS NULL`
      // across both tables) is skipped and never evicted or fenced.
      const trashedIdsForSeed = new Set<string>();
      for (const row of bulkMatches) {
        if (row.deleted_at !== null) {
          trashedIdsForSeed.add(row.task_id);
        }
      }
      for (const row of ftsMatches) {
        if (row.deleted_at !== null) {
          trashedIdsForSeed.add(row.task_id);
        }
      }
      for (const row of [...bulkMatches, ...ftsMatches]) {
        if (!trashedIdsForSeed.has(row.task_id)) {
          continue;
        }
        toDelete.add(row.task_id);
        recordRefForTask(row.task_id, row.task_ref);
        if (row.parent_id && row.parent_id.trim()) {
          survivingParents.add(row.parent_id.trim());
        }
      }
      if (bulkMatches.length === 0 && ftsMatches.length === 0 && !isExplicitTaskRef(seed)) {
        toDelete.add(seed);
      }
    } else {
      for (const row of bulkMatches) {
        toDelete.add(row.task_id);
        recordRefForTask(row.task_id, row.task_ref);
        if (row.parent_id && row.parent_id.trim()) {
          survivingParents.add(row.parent_id.trim());
        }
      }
      for (const row of ftsMatches) {
        toDelete.add(row.task_id);
        recordRefForTask(row.task_id, row.task_ref);
        if (row.parent_id && row.parent_id.trim()) {
          survivingParents.add(row.parent_id.trim());
        }
      }
      if (bulkMatches.length === 0 && ftsMatches.length === 0 && !isExplicitTaskRef(seed)) {
        toDelete.add(seed);
      }
    }
  }

  // 2. Recursively cascade to cached child Subtasks across both tables.
  let frontier = [...toDelete];
  while (frontier.length > 0) {
    const nextFrontier: string[] = [];
    for (let i = 0; i < frontier.length; i += SQL_IN_CHUNK_LIMIT) {
      const slice = frontier.slice(i, i + SQL_IN_CHUNK_LIMIT);
      const placeholders = slice.map(() => '?').join(', ');

      const bulkChildren = await tx.getAll<{
        readonly task_id: string;
        readonly task_ref: string;
      }>(
        `SELECT task_id, task_ref
         FROM tasks_cached_items
         WHERE parent_id IN (${placeholders})`,
        slice,
      );
      for (const child of bulkChildren) {
        recordRefForTask(child.task_id, child.task_ref);
        if (!toDelete.has(child.task_id)) {
          toDelete.add(child.task_id);
          nextFrontier.push(child.task_id);
        }
      }

      const ftsChildren = await tx.getAll<{
        readonly task_id: string;
        readonly task_ref: string;
      }>(
        `SELECT task_id, task_ref
         FROM tasks_search_items
         WHERE parent_id IN (${placeholders})`,
        slice,
      );
      for (const child of ftsChildren) {
        recordRefForTask(child.task_id, child.task_ref);
        if (!toDelete.has(child.task_id)) {
          toDelete.add(child.task_id);
          nextFrontier.push(child.task_id);
        }
      }
    }
    frontier = nextFrontier;
  }

  const allDeleteIds = [...toDelete];

  // 3. Fence all discovered IDs (and ONLY refs belonging to those IDs) at the captured epoch.
  if (options.fenceEpoch !== undefined && options.fenceEpoch > 0) {
    const idsToFence = options.shouldFenceId
      ? allDeleteIds.filter((id) => options.shouldFenceId!(id))
      : allDeleteIds;
    if (idsToFence.length > 0) {
      options.fences.fenceIds('tasks', idsToFence, { atEpoch: options.fenceEpoch });
      for (const taskId of idsToFence) {
        const refs = refsByTaskId.get(taskId);
        if (!refs) {
          continue;
        }
        for (const rawRef of refs) {
          for (const variant of collectNormalizedTaskRefVariants(rawRef)) {
            options.fences.fenceRef('tasks', variant, { atEpoch: options.fenceEpoch });
          }
        }
      }
    }
  }

  if (allDeleteIds.length === 0) {
    return { deletedIds: [], bulkDeleted: 0, ftsDeleted: 0, recentItemsRemoved: 0 };
  }

  // 4. Delete `recent_opened_items` STRICTLY BEFORE row deletion.
  let recentItemsRemoved = 0;
  let bulkDeleted = 0;
  let ftsDeleted = 0;

  for (let i = 0; i < allDeleteIds.length; i += SQL_IN_CHUNK_LIMIT) {
    const slice = allDeleteIds.slice(i, i + SQL_IN_CHUNK_LIMIT);
    const placeholders = slice.map(() => '?').join(', ');

    const rec = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'tasks' AND item_id IN (${placeholders})`,
      slice,
    );
    recentItemsRemoved += rec.changes;

    await tx.run(`DELETE FROM tasks_cached_view_order WHERE task_id IN (${placeholders})`, slice);

    const delBulk = await tx.run(
      `DELETE FROM tasks_cached_items WHERE task_id IN (${placeholders})`,
      slice,
    );
    bulkDeleted += delBulk.changes;

    const delFts = await tx.run(
      `DELETE FROM tasks_search_items WHERE task_id IN (${placeholders})`,
      slice,
    );
    ftsDeleted += delFts.changes;
  }

  // 5. Prune deleted Subtask IDs from surviving parents' embedded `subtasks` array.
  for (const parentId of survivingParents) {
    if (toDelete.has(parentId)) {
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
    const pruned = pruneDeletedSubtasksFromPayload(parsed, toDelete);
    if (pruned.changed) {
      await tx.run('UPDATE tasks_cached_items SET payload_json = ? WHERE task_id = ?', [
        JSON.stringify(pruned.payload),
        parentId,
      ]);
    }
  }

  return {
    deletedIds: allDeleteIds,
    bulkDeleted,
    ftsDeleted,
    recentItemsRemoved,
  };
}

function recordFenceForNotFoundIdOrRef(
  fences: TombstoneFenceRegistry,
  cleanIdOrRef: string,
): FenceToken {
  if (isExplicitTaskRef(cleanIdOrRef)) {
    const variants = collectNormalizedTaskRefVariants(cleanIdOrRef);
    const first = variants[0] ?? cleanIdOrRef.toLowerCase();
    const epoch = fences.fenceRef('tasks', first);
    for (let i = 1; i < variants.length; i += 1) {
      fences.fenceRef('tasks', variants[i]!, { atEpoch: epoch });
    }
    return epoch;
  }
  return fences.fenceId('tasks', cleanIdOrRef);
}

function extractLatestSeq(response: Response | undefined): bigint | undefined {
  return parseLatestSeq(response?.headers?.get(LATEST_SEQ_HEADER));
}

function mergePageLatestSeq(
  currentMin: bigint | undefined,
  nextSeq: bigint | undefined,
): bigint | undefined {
  if (nextSeq === undefined) {
    return currentMin;
  }
  if (currentMin === undefined) {
    return nextSeq;
  }
  return nextSeq < currentMin ? nextSeq : currentMin;
}

function formatLatestSeq(seq: bigint | undefined): string | null {
  return seq !== undefined ? seq.toString() : null;
}

function selectApiClient(
  deps: TasksReadFetchDeps,
  clientMode: TasksStoreApiClientMode | undefined,
): OutpostApiClient {
  return clientMode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

function resolveWritePriority(
  options: TasksStoreFetchOptions | undefined,
  defaultForegroundPriority: CacheOperationPriority = 'background',
): CacheOperationPriority {
  if (options?.priority) {
    return options.priority;
  }
  return options?.client === 'background' ? 'background' : defaultForegroundPriority;
}

function ensureTrashDeletedAt(task: TaskResource, fallbackDeletedAt: string): TaskResource {
  const nextSubtasks =
    Array.isArray(task.subtasks) && task.subtasks.length > 0
      ? task.subtasks.map((sub) => ensureTrashDeletedAt(sub, fallbackDeletedAt))
      : task.subtasks;
  if (task.deleted_at && nextSubtasks === task.subtasks) {
    return task;
  }
  return {
    ...task,
    deleted_at: task.deleted_at || fallbackDeletedAt,
    ...(nextSubtasks !== undefined ? { subtasks: nextSubtasks } : {}),
  };
}

interface TasksCacheWriteStepStatus {
  readonly committed: boolean;
  readonly skipReason?: StoreWriteSkipReason;
}

async function writeTasksChunkedWithFences(params: {
  readonly scope: StoreWriteLaneScope;
  readonly fences: TombstoneFenceRegistry;
  readonly fetchToken: FenceToken;
  readonly rawTasks: readonly TaskResource[];
  readonly now: string;
  readonly stageMetaById?: TasksStageMetaMap;
  readonly replaceViewOrder?: {
    readonly viewName: TasksCachedViewName;
    readonly archiveMeta?: { readonly timezone: string; readonly retentionDays: number };
  };
}): Promise<TasksCacheWriteStepStatus> {
  const { scope, fences, fetchToken, rawTasks, now, stageMetaById, replaceViewOrder } = params;

  const initialPrepared = prepareUnfencedTaskEntries(rawTasks, fences, fetchToken);

  if (initialPrepared.entries.length === 0) {
    if (!replaceViewOrder) {
      return { committed: rawTasks.length === 0 };
    }
    // If the server returned non-empty tasks and EVERY task was dropped by fences
    // (for example, after >2,048 fences tripped `evictedFloorEpoch`), preserve the
    // existing cached view order rather than wiping it to empty.
    if (rawTasks.length > 0) {
      return { committed: false };
    }
    const emptyTxOutcome = await scope.runTransaction(async (tx) => {
      await replaceTaskViewOrderInTx(tx, replaceViewOrder.viewName, [], now);
      if (replaceViewOrder.archiveMeta) {
        await writeCacheValueEnvelopeTx(
          tx,
          TASKS_CACHED_ARCHIVE_PAGE1_KEY,
          { retention_days: replaceViewOrder.archiveMeta.retentionDays },
          { meta: { timezone: replaceViewOrder.archiveMeta.timezone }, now },
        );
      }
    });
    return emptyTxOutcome.ok
      ? { committed: true }
      : { committed: false, skipReason: emptyTxOutcome.reason };
  }

  const topLevelById = new Map<string, TaskResource>();
  for (const task of rawTasks) {
    const id = task?.id?.trim();
    if (id) {
      topLevelById.set(id, task);
    }
  }

  const committedTargets: TombstoneFenceTarget[] = [];

  const chunkedOutcome = await scope.runChunked({
    items: initialPrepared.entries,
    writeChunk: async (tx, chunk, meta) => {
      // Re-check fences inside EVERY transaction so synchronous fences arriving
      // while queued or between chunks are always respected (including parent fences
      // blocking orphaned subtasks).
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

      if (unfencedChunk.length > 0) {
        await upsertTasksBulkAndFtsInTx(tx, unfencedChunk, { now, stageMetaById });
        for (const entry of unfencedChunk) {
          for (const target of buildSupersedeTargetsForTask(entry.task)) {
            committedTargets.push(target);
          }
        }
      }

      if (replaceViewOrder && meta.isLastChunk) {
        const unfencedOrderIds: string[] = [];
        for (const id of initialPrepared.orderedTopLevelIds) {
          const rawTask = topLevelById.get(id);
          if (rawTask && isTaskOrParentFencedForToken(fences, rawTask, fetchToken)) {
            continue;
          }
          if (fences.isIdFenced('tasks', id, fetchToken)) {
            continue;
          }
          unfencedOrderIds.push(id);
        }
        // Only replace view order when the server returned an empty view or at least
        // one incoming task survived fencing (never wipe cached view order on fence overflow).
        if (rawTasks.length === 0 || unfencedOrderIds.length > 0) {
          await replaceTaskViewOrderInTx(tx, replaceViewOrder.viewName, unfencedOrderIds, now);
          if (replaceViewOrder.archiveMeta) {
            await writeCacheValueEnvelopeTx(
              tx,
              TASKS_CACHED_ARCHIVE_PAGE1_KEY,
              { retention_days: replaceViewOrder.archiveMeta.retentionDays },
              { meta: { timezone: replaceViewOrder.archiveMeta.timezone }, now },
            );
          }
        }
      }
    },
  });

  if (chunkedOutcome.ok && committedTargets.length > 0) {
    fences.supersedeEntities('tasks', committedTargets, fetchToken);
  }
  return chunkedOutcome.ok
    ? { committed: true }
    : {
        committed: false,
        ...(chunkedOutcome.stoppedReason ? { skipReason: chunkedOutcome.stoppedReason } : {}),
      };
}

/* -------------------------------------------------------------------------- */
/* Local Frame-1 SQLite Reads                                                 */
/* -------------------------------------------------------------------------- */

export async function readTaskStagesFromStore(
  deps: Pick<TasksReadFetchDeps, 'core'>,
): Promise<readonly TaskColumnResource[]> {
  const result = await readCacheValueEnvelope<readonly TaskColumnResource[]>(
    deps.core.cache,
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
  return result?.value ?? [];
}

export async function readTaskCountsFromStore(
  deps: Pick<TasksReadFetchDeps, 'core'>,
): Promise<TaskCountsResource | null> {
  const result = await readCacheValueEnvelope<TaskCountsResource>(
    deps.core.cache,
    TASKS_CACHED_COUNTS_KEY,
    {
      validate: isTaskCountsResource,
      fromLegacy: (raw) => {
        if (isPlainRecord(raw) && isTaskCountsResource(raw.data)) {
          return {
            value: raw.data,
            cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
            meta: typeof raw.timezone === 'string' ? { timezone: raw.timezone } : null,
          };
        }
        return undefined;
      },
    },
  );
  return result?.value ?? null;
}

export async function readTaskTagsFromStore(
  deps: Pick<TasksReadFetchDeps, 'core'>,
): Promise<readonly TaskTagCountResource[]> {
  const result = await readCacheValueEnvelope<readonly TaskTagCountResource[]>(
    deps.core.cache,
    TASKS_CACHED_TAGS_KEY,
    {
      validate: (value): value is readonly TaskTagCountResource[] => Array.isArray(value),
      fromLegacy: (raw) => {
        if (isPlainRecord(raw) && Array.isArray(raw.items)) {
          return {
            value: raw.items as readonly TaskTagCountResource[],
            cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
          };
        }
        return undefined;
      },
    },
  );
  return result?.value ?? [];
}

async function queryViewTasksFromDb(
  db: SqliteQueryExecutor,
  viewName: TasksCachedViewName,
  options?: ReadTasksViewOptions,
): Promise<readonly TaskResource[]> {
  const normalizedTags = normalizeTaskTags(options?.tags);
  const limit = normalizeOptionalLimit(options?.limit);
  const offset = normalizeOffset(options?.offset);
  const useSqlPagination = normalizedTags.length === 0 && limit !== null;
  const params: SqliteBindValue[] = [viewName];
  const limitSql = useSqlPagination ? 'LIMIT ? OFFSET ?' : '';
  if (useSqlPagination && limit !== null) {
    params.push(limit, offset);
  }

  const lifecycleClause =
    viewName === 'archive'
      ? 'AND t.archived_at IS NOT NULL AND t.deleted_at IS NULL'
      : 'AND t.deleted_at IS NULL AND t.archived_at IS NULL';

  const rows = await db.getAll<RawTaskCachedRow>(
    `SELECT t.task_id, t.task_ref, t.parent_id, t.column_id, t.position, t.due_date,
            t.start_date, t.completed_at, t.archived_at, t.deleted_at, t.tags_json,
            t.payload_json, t.etag, t.updated_at, t.cached_at
     FROM tasks_cached_view_order vo
     JOIN tasks_cached_items t ON t.task_id = vo.task_id
     WHERE vo.view_name = ? ${lifecycleClause}
     ORDER BY vo.ordinal ASC, vo.task_id ASC
     ${limitSql}`,
    params,
  );

  const out: TaskResource[] = [];
  for (const row of rows) {
    const task = hydrateTaskPayloadFromCachedRow(row);
    if (!task) {
      continue;
    }
    if (normalizedTags.length > 0) {
      const rowTags = parseJsonStringArray(row.tags_json);
      const matches =
        taskTagsMatchSelected(rowTags, normalizedTags) ||
        taskTagsMatchSelected(task.tags, normalizedTags) ||
        payloadSubtasksMatchSelected(task, normalizedTags);
      if (!matches) {
        continue;
      }
    }
    out.push(task);
  }

  if (!useSqlPagination && (offset > 0 || limit !== null)) {
    return limit !== null ? out.slice(offset, offset + limit) : out.slice(offset);
  }
  return out;
}

export async function readTasksViewFromStore(
  deps: Pick<TasksReadFetchDeps, 'core'>,
  view: TasksActiveViewName,
  options?: ReadTasksViewOptions,
): Promise<readonly TaskResource[]> {
  return deps.core.cache
    .withDatabase((db) => queryViewTasksFromDb(db, view, options))
    .catch(() => []);
}

export async function readTasksArchivePage1FromStore(
  deps: Pick<TasksReadFetchDeps, 'core'>,
): Promise<TasksPageResource> {
  const items = await deps.core.cache
    .withDatabase((db) => queryViewTasksFromDb(db, 'archive'))
    .catch(() => []);

  const metaEnvelope = await readCacheValueEnvelope<{ readonly retention_days: number }>(
    deps.core.cache,
    TASKS_CACHED_ARCHIVE_PAGE1_KEY,
    {
      validate: (value): value is { readonly retention_days: number } =>
        isPlainRecord(value) &&
        typeof value.retention_days === 'number' &&
        Number.isFinite(value.retention_days) &&
        value.retention_days > 0,
      fromLegacy: (raw) => {
        if (!isPlainRecord(raw)) {
          return undefined;
        }
        const direct = raw.retention_days;
        if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) {
          return {
            value: { retention_days: direct },
            cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
          };
        }
        if (
          isPlainRecord(raw.page) &&
          typeof raw.page.retention_days === 'number' &&
          Number.isFinite(raw.page.retention_days) &&
          raw.page.retention_days > 0
        ) {
          return {
            value: { retention_days: raw.page.retention_days },
            cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
          };
        }
        return undefined;
      },
    },
  );

  const retentionDays = metaEnvelope?.value.retention_days;
  return {
    items: [...items],
    has_more: false,
    next_cursor: null,
    ...(retentionDays !== undefined ? { retention_days: retentionDays } : {}),
  };
}

async function reconcileBulkLifecycleWithNewerSearchRow(
  db: SqliteQueryExecutor,
  bulkRow: RawTaskCachedRow,
  hydrated: TaskResource,
): Promise<TaskResource> {
  const searchRow = await db.getFirst<{
    readonly archived_at: string | null;
    readonly deleted_at: string | null;
    readonly updated_at: string;
    readonly [key: string]: unknown;
  }>(
    `SELECT archived_at, deleted_at, updated_at
     FROM tasks_search_items
     WHERE task_id = ?
     LIMIT 1`,
    [bulkRow.task_id],
  );
  if (!searchRow) {
    return hydrated;
  }
  const bulkUpdatedAt = bulkRow.updated_at || hydrated.updated_at || '';
  const searchUpdatedAt = searchRow.updated_at || '';
  if (!searchUpdatedAt) {
    return hydrated;
  }
  if (bulkUpdatedAt && compareIsoTimestamps(searchUpdatedAt, bulkUpdatedAt) <= 0) {
    return hydrated;
  }
  if (!searchRow.deleted_at && !searchRow.archived_at) {
    return hydrated;
  }
  const next: Record<string, unknown> = { ...hydrated };
  if (searchRow.deleted_at) {
    next.deleted_at = searchRow.deleted_at;
  }
  if (searchRow.archived_at) {
    next.archived_at = searchRow.archived_at;
  }
  return next as unknown as TaskResource;
}

export async function readTaskFromStore(
  deps: Pick<TasksReadFetchDeps, 'core'>,
  idOrRef: string,
): Promise<TaskResource | null> {
  const trimmed = idOrRef.trim();
  if (!trimmed) {
    return null;
  }
  const refVariants = isExplicitTaskRef(trimmed)
    ? collectNormalizedTaskRefVariants(trimmed)
    : [trimmed.toLowerCase()];
  const refPlaceholders = refVariants.map(() => '?').join(', ');

  return deps.core.cache
    .withDatabase(async (db) => {
      // 1. Prefer full-fidelity row from `tasks_cached_items` (PK first, then ref index),
      //    reconciling against a strictly newer `tasks_search_items` lifecycle timestamp
      //    so pre-upgrade mismatched rows never surface a trashed/archived Task as active.
      const bulkById = await db.getFirst<RawTaskCachedRow>(
        `SELECT task_id, task_ref, parent_id, column_id, position, due_date, start_date,
                completed_at, archived_at, deleted_at, tags_json, payload_json, etag,
                updated_at, cached_at
         FROM tasks_cached_items
         WHERE task_id = ?`,
        [trimmed],
      );
      if (bulkById) {
        const hydrated = hydrateTaskPayloadFromCachedRow(bulkById);
        if (hydrated) {
          return reconcileBulkLifecycleWithNewerSearchRow(db, bulkById, hydrated);
        }
      }

      const bulkByRef = await db.getFirst<RawTaskCachedRow>(
        `SELECT task_id, task_ref, parent_id, column_id, position, due_date, start_date,
                completed_at, archived_at, deleted_at, tags_json, payload_json, etag,
                updated_at, cached_at
         FROM tasks_cached_items
         WHERE task_ref_lower IN (${refPlaceholders})
         ORDER BY task_id ASC
         LIMIT 1`,
        refVariants,
      );
      if (bulkByRef) {
        const hydrated = hydrateTaskPayloadFromCachedRow(bulkByRef);
        if (hydrated) {
          return reconcileBulkLifecycleWithNewerSearchRow(db, bulkByRef, hydrated);
        }
      }

      // 2. Fall back to `tasks_search_items` (preserving `deleted_at`/`archived_at` for offline routing).
      const searchById = await db.getFirst<RawTaskSearchRow>(
        `SELECT task_id, task_number, task_ref, parent_id, parent_title, column_id, title,
                description, priority, due_date, due_time, start_date, return_date,
                completed_at, archived_at, deleted_at, has_recurrence, is_blocked,
                tags_json, etag, updated_at
         FROM tasks_search_items
         WHERE task_id = ?
         LIMIT 1`,
        [trimmed],
      );
      if (searchById) {
        return mapSearchRowToTaskResource(searchById, trimmed);
      }

      const searchByRef = await db.getFirst<RawTaskSearchRow>(
        `SELECT task_id, task_number, task_ref, parent_id, parent_title, column_id, title,
                description, priority, due_date, due_time, start_date, return_date,
                completed_at, archived_at, deleted_at, has_recurrence, is_blocked,
                tags_json, etag, updated_at
         FROM tasks_search_items
         WHERE LOWER(task_ref) IN (${refPlaceholders})
         ORDER BY task_id ASC
         LIMIT 1`,
        refVariants,
      );
      if (searchByRef) {
        return mapSearchRowToTaskResource(searchByRef, trimmed);
      }

      return null;
    })
    .catch(() => null);
}

export async function readSubtasksFromStore(
  deps: Pick<TasksReadFetchDeps, 'core'>,
  parentId: string,
  options?: ReadSubtasksOptions,
): Promise<readonly TaskResource[]> {
  const trimmedParent = parentId.trim();
  if (!trimmedParent) {
    return [];
  }
  const deletedClause = options?.includeDeleted ? '' : 'AND deleted_at IS NULL';
  return deps.core.cache
    .withDatabase(async (db) => {
      const rows = await db.getAll<RawTaskCachedRow>(
        `SELECT task_id, task_ref, parent_id, column_id, position, due_date, start_date,
                completed_at, archived_at, deleted_at, tags_json, payload_json, etag,
                updated_at, cached_at
         FROM tasks_cached_items
         WHERE parent_id = ? ${deletedClause}
         ORDER BY position ASC, task_id ASC`,
        [trimmedParent],
      );
      const out: TaskResource[] = [];
      for (const row of rows) {
        const hydrated = hydrateTaskPayloadFromCachedRow(row);
        if (hydrated) {
          out.push(hydrated);
        }
      }
      return out;
    })
    .catch(() => []);
}

export async function readTasksByStageFromStore(
  deps: Pick<TasksReadFetchDeps, 'core'>,
  columnId: string,
  options?: ReadTasksByStageOptions,
): Promise<readonly TaskResource[]> {
  const trimmedColumn = columnId.trim();
  if (!trimmedColumn) {
    return [];
  }
  const whereClauses: string[] = ['column_id = ?'];
  const params: SqliteBindValue[] = [trimmedColumn];
  if (!options?.includeArchived) {
    whereClauses.push('archived_at IS NULL');
  }
  if (!options?.includeDeleted) {
    whereClauses.push('deleted_at IS NULL');
  }
  const limit = normalizeOptionalLimit(options?.limit);
  const offset = normalizeOffset(options?.offset);
  const limitSql = limit !== null ? 'LIMIT ? OFFSET ?' : '';
  if (limit !== null) {
    params.push(limit, offset);
  }

  return deps.core.cache
    .withDatabase(async (db) => {
      const rows = await db.getAll<RawTaskCachedRow>(
        `SELECT task_id, task_ref, parent_id, column_id, position, due_date, start_date,
                completed_at, archived_at, deleted_at, tags_json, payload_json, etag,
                updated_at, cached_at
         FROM tasks_cached_items
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY position ASC, task_id ASC
         ${limitSql}`,
        params,
      );
      const out: TaskResource[] = [];
      for (const row of rows) {
        const hydrated = hydrateTaskPayloadFromCachedRow(row);
        if (hydrated) {
          out.push(hydrated);
        }
      }
      return out;
    })
    .catch(() => []);
}

export async function readCalendarRangeFromStore(
  deps: Pick<TasksReadFetchDeps, 'core'>,
  options: ReadCalendarTasksRangeOptions,
): Promise<readonly TaskResource[]> {
  if (
    !isValidCivilDate(options.from) ||
    !isValidCivilDate(options.to) ||
    options.from > options.to
  ) {
    return [];
  }

  return deps.core.cache
    .withDatabase(async (db) => {
      const seen = new Set<string>();
      const out: TaskResource[] = [];

      const bulkRows = await db.getAll<RawTaskCachedRow>(
        `SELECT task_id, task_ref, parent_id, column_id, position, due_date, start_date,
                completed_at, archived_at, deleted_at, tags_json, payload_json, etag,
                updated_at, cached_at
         FROM tasks_cached_items
         WHERE due_date IS NOT NULL
           AND due_date >= ?
           AND due_date <= ?
           AND deleted_at IS NULL
           AND archived_at IS NULL
         ORDER BY due_date ASC, task_id ASC`,
        [options.from, options.to],
      );
      for (const row of bulkRows) {
        const hydrated = hydrateTaskPayloadFromCachedRow(row);
        if (hydrated && !seen.has(hydrated.id)) {
          seen.add(hydrated.id);
          out.push(hydrated);
        }
      }

      const searchRows = await db.getAll<RawTaskSearchRow>(
        `SELECT task_id, task_number, task_ref, parent_id, parent_title, column_id, title,
                description, priority, due_date, due_time, start_date, return_date,
                completed_at, archived_at, deleted_at, has_recurrence, is_blocked,
                tags_json, etag, updated_at
         FROM tasks_search_items
         WHERE due_date IS NOT NULL
           AND due_date >= ?
           AND due_date <= ?
           AND deleted_at IS NULL
           AND archived_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM tasks_cached_items c WHERE c.task_id = tasks_search_items.task_id
           )
         ORDER BY due_date ASC, task_id ASC`,
        [options.from, options.to],
      );
      for (const row of searchRows) {
        if (seen.has(row.task_id)) {
          continue;
        }
        seen.add(row.task_id);
        out.push(mapSearchRowToTaskResource(row));
      }

      out.sort((a, b) => {
        const aDue = a.due_date ?? '';
        const bDue = b.due_date ?? '';
        return aDue === bDue ? a.id.localeCompare(b.id) : aDue.localeCompare(bDue);
      });

      return out;
    })
    .catch(() => []);
}

/* -------------------------------------------------------------------------- */
/* Instance Fetch-and-Cache Operations                                        */
/* -------------------------------------------------------------------------- */

export type PersistCacheWriteResult<T> =
  | { readonly kind: 'scheduled' }
  | { readonly kind: 'completed'; readonly outcome: StoreWriteOutcome<T> }
  | { readonly kind: 'error'; readonly error: unknown };

/**
 * Schedules or awaits a local cache write while containing non-disk-full SQLite
 * errors (such as transient `database is locked`) so live server responses and
 * caller projections are never rejected by transient local cache write failures.
 */
export async function persistCacheWriteSafely<T = void>(
  deps: Pick<TasksReadFetchDeps, 'core' | 'onBackgroundError'>,
  laneKey: string,
  background: boolean | undefined,
  task: (scope: StoreWriteLaneScope) => Promise<T>,
  opOptions: StoreWriteBaseOptions,
): Promise<PersistCacheWriteResult<T>> {
  const { queue } = deps.core;
  if (background) {
    queue.schedule(laneKey, task, opOptions);
    return { kind: 'scheduled' };
  }
  try {
    const outcome = await queue.enqueue(laneKey, task, opOptions);
    return { kind: 'completed', outcome };
  } catch (error) {
    deps.onBackgroundError?.(error);
    return { kind: 'error', error };
  }
}

function resolvePersistedWriteStatus(
  persisted: PersistCacheWriteResult<TasksCacheWriteStepStatus>,
): {
  readonly cacheCommitted: boolean;
  readonly cacheWriteOutcome: TasksStoreCacheWriteOutcome;
} {
  if (persisted.kind === 'scheduled') {
    return { cacheCommitted: false, cacheWriteOutcome: 'scheduled' };
  }
  if (persisted.kind === 'error') {
    return { cacheCommitted: false, cacheWriteOutcome: 'failed' };
  }
  if (!persisted.outcome.ok) {
    return { cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }
  if (persisted.outcome.value.committed) {
    return { cacheCommitted: true, cacheWriteOutcome: 'committed' };
  }
  return { cacheCommitted: false, cacheWriteOutcome: 'skipped' };
}

export async function fetchTaskStagesInStore(
  deps: TasksReadFetchDeps,
  options: FetchTaskStagesOptions,
): Promise<TasksStoreFetchResult<readonly TaskColumnResource[]>> {
  const { queue } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const apiClient = selectApiClient(deps, options.client);

  const response = await apiClient.GET('/api/v1/tasks/columns', {
    signal: options.signal,
    params: { query: { timezone: options.timezone } },
  });
  const data = requireData(response);
  const items = data.items ?? [];
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));
  const now = options.now ?? new Date().toISOString();

  const persisted = await persistCacheWriteSafely<TasksCacheWriteStepStatus>(
    deps,
    'tasks:stages',
    options.backgroundCacheWrite,
    async (scope) => {
      const outcome = await scope.runTransaction((tx) =>
        writeCacheValueEnvelopeTx(tx, TASKS_CACHED_STAGES_KEY, items, {
          meta: { timezone: options.timezone },
          now,
        }),
      );
      return outcome.ok ? { committed: true } : { committed: false, skipReason: outcome.reason };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    },
  );

  return { data: items, latestSeq, ...resolvePersistedWriteStatus(persisted) };
}

export async function fetchTaskCountsInStore(
  deps: TasksReadFetchDeps,
  options: FetchTaskCountsOptions,
): Promise<TasksStoreFetchResult<TaskCountsResource>> {
  const { queue } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const apiClient = selectApiClient(deps, options.client);

  const response = await apiClient.GET('/api/v1/tasks/counts', {
    signal: options.signal,
    params: { query: { timezone: options.timezone } },
  });
  const counts = requireData(response);
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));
  const now = options.now ?? new Date().toISOString();

  const persisted = await persistCacheWriteSafely<TasksCacheWriteStepStatus>(
    deps,
    'tasks:counts',
    options.backgroundCacheWrite,
    async (scope) => {
      const outcome = await scope.runTransaction((tx) =>
        writeCacheValueEnvelopeTx(tx, TASKS_CACHED_COUNTS_KEY, counts, {
          meta: { timezone: options.timezone },
          now,
        }),
      );
      return outcome.ok ? { committed: true } : { committed: false, skipReason: outcome.reason };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    },
  );

  return { data: counts, latestSeq, ...resolvePersistedWriteStatus(persisted) };
}

export async function fetchTaskTagsInStore(
  deps: TasksReadFetchDeps,
  options?: FetchTaskTagsOptions,
): Promise<TasksStoreFetchResult<readonly TaskTagCountResource[]>> {
  const { queue } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const apiClient = selectApiClient(deps, options?.client);

  const response = await apiClient.GET('/api/v1/tasks/tags', {
    signal: options?.signal,
  });
  const data = requireData(response);
  const items = data.items ?? [];
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));
  const now = options?.now ?? new Date().toISOString();

  const persisted = await persistCacheWriteSafely<TasksCacheWriteStepStatus>(
    deps,
    'tasks:tags',
    options?.backgroundCacheWrite,
    async (scope) => {
      const outcome = await scope.runTransaction((tx) =>
        writeCacheValueEnvelopeTx(tx, TASKS_CACHED_TAGS_KEY, items, { now }),
      );
      return outcome.ok ? { committed: true } : { committed: false, skipReason: outcome.reason };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  return { data: items, latestSeq, ...resolvePersistedWriteStatus(persisted) };
}

export async function fetchTasksViewInStore(
  deps: TasksReadFetchDeps,
  options: FetchTasksViewOptions,
): Promise<TasksStoreFetchResult<readonly TaskResource[]>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fetchToken = fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const apiView = options.view === 'all' ? 'board' : options.view;
  const tagFilter = normalizeTagList(options.tags);
  const seen = new Set<string>();
  const items: TaskResource[] = [];
  let after: string | undefined;
  let minSeq: bigint | undefined;

  for (;;) {
    const response = await apiClient.GET('/api/v1/tasks', {
      signal: options.signal,
      params: {
        query: {
          view: apiView,
          timezone: options.timezone,
          limit: TASKS_LIST_PAGE_LIMIT,
          ...(tagFilter.length > 0 ? { tag: tagFilter } : {}),
          ...(after ? { after } : {}),
        },
      },
    });
    const page = requireData(response);
    minSeq = mergePageLatestSeq(minSeq, extractLatestSeq(response.response));
    for (const item of page.items ?? []) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
    if (!page.has_more || !page.next_cursor) {
      break;
    }
    after = page.next_cursor;
  }

  const now = options.now ?? new Date().toISOString();
  const isUnfiltered = tagFilter.length === 0;
  const laneKey = isUnfiltered ? `tasks:view:${options.view}` : 'tasks:items';

  if (isUnfiltered || items.length > 0) {
    const persisted = await persistCacheWriteSafely<TasksCacheWriteStepStatus>(
      deps,
      laneKey,
      options.backgroundCacheWrite,
      (scope) =>
        writeTasksChunkedWithFences({
          scope,
          fences,
          fetchToken,
          rawTasks: items,
          now,
          stageMetaById: options.stageMetaById,
          ...(isUnfiltered ? { replaceViewOrder: { viewName: options.view } } : {}),
        }),
      {
        expectedGeneration,
        priority: resolveWritePriority(options, 'background'),
        signal: options.signal,
        diskFullGuard: options.diskFullGuard,
        useFtsLane: true,
      },
    );
    return {
      data: items,
      latestSeq: formatLatestSeq(minSeq),
      ...resolvePersistedWriteStatus(persisted),
    };
  }

  return {
    data: items,
    latestSeq: formatLatestSeq(minSeq),
    cacheCommitted: true,
    cacheWriteOutcome: 'committed',
  };
}

export async function fetchPagedTasksInStore(
  deps: TasksReadFetchDeps,
  options: FetchPagedTasksOptions,
): Promise<TasksStoreFetchResult<TasksPageResource>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fetchToken = fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);
  const limit = options.limit ?? DEFAULT_PAGED_TASKS_LIMIT;

  const response = await apiClient.GET('/api/v1/tasks', {
    signal: options.signal,
    params: {
      query: {
        view: options.view,
        timezone: options.timezone,
        limit,
        ...(options.cursor ? { after: options.cursor } : {}),
      },
    },
  });
  const page = requireData(response);
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));
  const rawItems = page.items ?? [];
  const normalizedPage: TasksPageResource = {
    items: rawItems,
    has_more: Boolean(page.has_more),
    next_cursor: page.next_cursor ?? null,
    ...(typeof page.retention_days === 'number' && page.retention_days > 0
      ? { retention_days: page.retention_days }
      : {}),
  };

  const now = options.now ?? new Date().toISOString();
  const isArchivePage1 = options.view === 'archive' && !options.cursor;
  const laneKey = isArchivePage1 ? 'tasks:view:archive' : 'tasks:items';
  const itemsToCache =
    options.view === 'trash' ? rawItems.map((task) => ensureTrashDeletedAt(task, now)) : rawItems;

  if (isArchivePage1 || itemsToCache.length > 0) {
    const persisted = await persistCacheWriteSafely<TasksCacheWriteStepStatus>(
      deps,
      laneKey,
      options.backgroundCacheWrite,
      (scope) =>
        writeTasksChunkedWithFences({
          scope,
          fences,
          fetchToken,
          rawTasks: itemsToCache,
          now,
          stageMetaById: options.stageMetaById,
          ...(isArchivePage1
            ? {
                replaceViewOrder: {
                  viewName: 'archive',
                  ...(normalizedPage.retention_days !== undefined
                    ? {
                        archiveMeta: {
                          timezone: options.timezone,
                          retentionDays: normalizedPage.retention_days,
                        },
                      }
                    : {}),
                },
              }
            : {}),
        }),
      {
        expectedGeneration,
        priority: resolveWritePriority(options, 'background'),
        signal: options.signal,
        diskFullGuard: options.diskFullGuard,
        useFtsLane: true,
      },
    );
    return { data: normalizedPage, latestSeq, ...resolvePersistedWriteStatus(persisted) };
  }

  return {
    data: normalizedPage,
    latestSeq,
    cacheCommitted: true,
    cacheWriteOutcome: 'committed',
  };
}

export async function fetchTaskInStore(
  deps: TasksReadFetchDeps,
  options: FetchTaskOptions,
): Promise<TasksStoreFetchResult<TaskResource>> {
  const { queue, fences } = deps.core;
  const cleanIdOrRef = options.idOrRef.trim();
  const expectedGeneration = queue.captureGeneration();
  const fetchToken = fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  let task: TaskResource;
  let latestSeq: string | null;
  try {
    const response = await apiClient.GET('/api/v1/tasks/{id}', {
      signal: options.signal,
      params: {
        path: { id: cleanIdOrRef },
        ...(options.timezone ? { query: { timezone: options.timezone } } : {}),
      },
    });
    task = requireData(response);
    latestSeq = formatLatestSeq(extractLatestSeq(response.response));
  } catch (err) {
    if (isAPIError(err) && err.status === 404 && cleanIdOrRef) {
      // Synchronously fence BEFORE enqueueing eviction so any concurrent in-flight
      // fetch captured prior to this 404 is blocked from resurrecting the Task.
      const fenceEpoch = recordFenceForNotFoundIdOrRef(fences, cleanIdOrRef);
      await persistCacheWriteSafely(
        deps,
        'tasks:evict',
        options.backgroundCacheWrite,
        async (scope) => {
          await scope.runTransaction((tx) =>
            evictTasksInTx(tx, {
              seedIdsOrRefs: [cleanIdOrRef],
              fences,
              fenceEpoch,
            }),
          );
        },
        {
          expectedGeneration,
          priority: resolveWritePriority(options, 'normal'),
          diskFullGuard: options.diskFullGuard,
          useFtsLane: true,
        },
      );
    }
    throw err;
  }

  const now = options.now ?? new Date().toISOString();
  const persisted = await persistCacheWriteSafely<TasksCacheWriteStepStatus>(
    deps,
    `tasks:detail:${task.id}`,
    options.backgroundCacheWrite,
    (scope) =>
      writeTasksChunkedWithFences({
        scope,
        fences,
        fetchToken,
        rawTasks: [task],
        now,
        stageMetaById: options.stageMetaById,
      }),
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'normal'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  return { data: task, latestSeq, ...resolvePersistedWriteStatus(persisted) };
}

export async function fetchCalendarRangeInStore(
  deps: TasksReadFetchDeps,
  options: FetchCalendarTasksRangeOptions,
): Promise<TasksStoreFetchResult<readonly TaskResource[]>> {
  if (
    !isValidCivilDate(options.from) ||
    !isValidCivilDate(options.to) ||
    options.from > options.to
  ) {
    return { data: [], latestSeq: null, cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fetchToken = fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const seen = new Set<string>();
  const items: TaskResource[] = [];
  let after: string | undefined;
  let minSeq: bigint | undefined;

  for (;;) {
    const response = await apiClient.GET('/api/v1/tasks', {
      signal: options.signal,
      params: {
        query: {
          due_from: options.from,
          due_to: options.to,
          timezone: options.timezone,
          limit: TASKS_LIST_PAGE_LIMIT,
          ...(after ? { after } : {}),
        },
      },
    });
    const page = requireData(response);
    minSeq = mergePageLatestSeq(minSeq, extractLatestSeq(response.response));
    for (const item of page.items ?? []) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
    if (!page.has_more || !page.next_cursor) {
      break;
    }
    after = page.next_cursor;
  }

  if (items.length > 0 && !options.signal?.aborted) {
    const now = options.now ?? new Date().toISOString();
    const persisted = await persistCacheWriteSafely<TasksCacheWriteStepStatus>(
      deps,
      'tasks:calendar-range',
      options.backgroundCacheWrite,
      (scope) =>
        writeTasksChunkedWithFences({
          scope,
          fences,
          fetchToken,
          rawTasks: items,
          now,
          stageMetaById: options.stageMetaById,
        }),
      {
        expectedGeneration,
        priority: resolveWritePriority(options, 'background'),
        signal: options.signal,
        diskFullGuard: options.diskFullGuard,
        useFtsLane: true,
      },
    );
    return {
      data: items,
      latestSeq: formatLatestSeq(minSeq),
      ...resolvePersistedWriteStatus(persisted),
    };
  }

  const skippedOnAbort = Boolean(options.signal?.aborted);
  return {
    data: items,
    latestSeq: formatLatestSeq(minSeq),
    cacheCommitted: !skippedOnAbort,
    cacheWriteOutcome: skippedOnAbort ? 'skipped' : 'committed',
  };
}
