import { SquareCheckBig } from 'lucide-react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import type { PillarSearchAdapter } from './search-adapter';
import { hasBarePositiveIntegerToken } from './search-operators';

export type TaskSearchHit = components['schemas']['TaskSearchHit'];
type TasksSearchQuery = NonNullable<operations['searchTasks']['parameters']['query']>;
type WorkspaceSearchQuery = NonNullable<operations['searchWorkspace']['parameters']['query']>;

export type TasksSearchView = 'board' | 'list' | 'today' | 'upcoming' | 'archive' | 'trash';

export interface TasksSearchParams {
  view?: TasksSearchView;
  tags?: string[];
}

const VALID_VIEWS: readonly TasksSearchView[] = ['board', 'list', 'today', 'upcoming', 'archive', 'trash'];

function parseTagList(raw: unknown): string[] | undefined {
  const parts = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const cleaned: string[] = [];
  for (const item of parts) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().replace(/^#/, '').toLowerCase();
    if (trimmed && !cleaned.includes(trimmed)) cleaned.push(trimmed);
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

export function validateTasksSearchParams(search: Record<string, unknown>): TasksSearchParams {
  const view = VALID_VIEWS.includes(search.view as TasksSearchView) ? (search.view as TasksSearchView) : undefined;
  const tags = parseTagList(search.tags);
  return {
    ...(view ? { view } : {}),
    ...(tags ? { tags } : {}),
  };
}

export async function searchTasksScopedRequest(
  query: TasksSearchQuery,
  signal: AbortSignal,
): Promise<{ items?: TaskSearchHit[] | null }> {
  return requireData(await apiClient.GET('/api/v1/tasks/search', { params: { query }, signal }));
}

export async function searchTasksUnscopedRequest(
  query: WorkspaceSearchQuery,
  signal: AbortSignal,
): Promise<{ items?: TaskSearchHit[] | null }> {
  const data = requireData(await apiClient.GET('/api/v1/search', { params: { query }, signal }));
  return { items: data.tasks };
}

function formatTaskDueLabel(dueDate: string | undefined, dueTime: string | undefined): string | undefined {
  if (!dueDate) return undefined;
  const parts = dueDate.split('-').map(Number);
  let dateLabel = dueDate;
  if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
    const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    if (!Number.isNaN(dt.getTime())) {
      dateLabel = new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      }).format(dt);
    }
  }
  return dueTime ? `Due ${dateLabel} ${dueTime}` : `Due ${dateLabel}`;
}

export interface TasksSearchAdapterDeps {
  searchScoped?: typeof searchTasksScopedRequest;
  searchUnscoped?: typeof searchTasksUnscopedRequest;
}

export function createTasksSearchAdapter(
  deps: TasksSearchAdapterDeps = {},
): PillarSearchAdapter<TaskSearchHit, TasksSearchParams> {
  const searchScopedFn = deps.searchScoped ?? searchTasksScopedRequest;
  const searchUnscopedFn = deps.searchUnscoped ?? searchTasksUnscopedRequest;

  return {
    pillar: 'tasks',
    label: 'Tasks',
    supportsFullResults: false,
    isEnabled: (capabilities) => {
      if (!capabilities) return false;
      if (capabilities.features.tasks !== undefined) return Boolean(capabilities.features.tasks);
      return Boolean(capabilities.features.calendar || capabilities.features.contacts);
    },
    validateSearch: validateTasksSearchParams,
    extractQuery: () => '',
    isResultsOpen: () => false,
    buildResultsNavigation: ({ rawQuery, replace }) => ({
      inputValue: rawQuery,
      expectedUrlQuery: '',
      keepPhoneOpen: Boolean(rawQuery.trim()),
      navigation: {
        to: '/tasks',
        search: {},
        replace,
        resetScroll: false,
      },
    }),
    buildClearNavigation: () => ({
      to: '/tasks',
      search: (previous) => validateTasksSearchParams(previous),
      replace: true,
      resetScroll: false,
    }),
    search: ({ query, limit, timezone, scoped }, signal) => {
      if (!scoped && hasBarePositiveIntegerToken(query)) {
        return searchUnscopedFn({ q: query, limit, timezone }, signal);
      }
      return searchScopedFn({ q: query, limit, timezone }, signal);
    },
    formatError: () => 'Could not search Tasks.',
    mapHits: (hits, { navigate }) => hits.map((hit) => {
      const parentSummary = hit.parent_ref || hit.parent_title
        ? `Subtask of ${[hit.parent_ref, hit.parent_title].filter(Boolean).join(' ')}`
        : undefined;
      const locationLabel = hit.deleted_at
        ? 'Trash'
        : hit.archived_at
          ? 'Archive'
          : hit.column_name;
      const dueLabel = formatTaskDueLabel(hit.due_date, hit.due_time);
      const path = [hit.ref, parentSummary, locationLabel, dueLabel].filter(Boolean).join(' · ');
      const targetRef = hit.parent_ref || hit.ref;
      const targetSearch: TasksSearchParams = hit.deleted_at
        ? { view: 'trash' }
        : hit.archived_at
          ? { view: 'archive' }
          : {};
      return {
        id: 'task-' + hit.id,
        label: hit.title,
        kind: 'result',
        pillar: 'tasks',
        icon: SquareCheckBig,
        path,
        highlight: hit.title_highlight.text ? hit.title_highlight : undefined,
        snippet: hit.excerpt,
        pinned: Boolean(hit.pinned),
        run: () => navigate({
          to: '/tasks/$taskRef',
          params: { taskRef: targetRef },
          search: targetSearch,
        }),
      };
    }),
  };
}

export const tasksSearchAdapter = createTasksSearchAdapter();
