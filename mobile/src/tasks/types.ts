import type { components } from '@outpost/api-client';

import { instantToWallClock, resolveTimeZone } from '../calendar-primitives/timezone';
import { isValidCivilDate } from '../calendar-primitives/wall-clock';

type SchemaTaskResource = components['schemas']['TaskResource'];
type SchemaTaskWaitingOnResource = components['schemas']['TaskWaitingOnResource'];
type SchemaTasksPageResource = components['schemas']['TaskPageResult'];
type SchemaCompleteTaskResource = components['schemas']['CompleteTaskResource'];

// TaskWaitingOnResource.kind keeps the v1.0.0 OpenAPI enum for oasdiff
// compatibility; servers advertising task_waiting_on_email also emit 'email'.
export type TaskWaitingOnKind = SchemaTaskWaitingOnResource['kind'] | 'email';
export type TaskWaitingOnResource = Omit<SchemaTaskWaitingOnResource, 'kind'> & {
  readonly kind: TaskWaitingOnKind;
};
export type TaskResource = Omit<SchemaTaskResource, 'waiting_on' | 'subtasks'> & {
  readonly waiting_on?: TaskWaitingOnResource[] | null;
  readonly subtasks?: TaskResource[] | null;
};
export type TaskColumnResource = components['schemas']['ColumnResource'];
export type TaskCountsResource = components['schemas']['CountsResource'];
export type TaskTagCountResource = components['schemas']['TaskTagCount'];
export type TasksPageResource = Omit<SchemaTasksPageResource, 'items'> & {
  readonly items?: TaskResource[] | null;
};
export type CompleteTaskResource = Omit<SchemaCompleteTaskResource, 'waiting_on' | 'subtasks'> & {
  readonly waiting_on?: TaskWaitingOnResource[] | null;
  readonly subtasks?: TaskResource[] | null;
};
export type BulkTasksResultResource = components['schemas']['BulkTasksResult'];
export type ArchiveDoneResultResource = components['schemas']['ArchiveDoneResult'];
export type TaskLinkResource = components['schemas']['TaskLinkResource'];
export type TaskFollowResource = components['schemas']['TaskFollow'];
export type TaskRecurrenceResource = components['schemas']['TaskRecurrence'];
export type TaskReminderResource = components['schemas']['TaskReminder'];
export type TaskReminderInputResource = components['schemas']['TaskReminderInput'];
export type ResolveTaskLinkResultResource = components['schemas']['ResolveTaskLinkResult'];
export type TaskPriority = TaskResource['priority'];
export type BulkTaskAction = 'move' | 'priority' | 'due_date' | 'tag' | 'archive' | 'delete';
export type TasksNavView = 'all' | 'today' | 'upcoming' | 'archive' | 'trash';

export type TasksStageMetaMap =
  | ReadonlyMap<string, { readonly name: string; readonly role?: string | null }>
  | Readonly<Record<string, { readonly name: string; readonly role?: string | null }>>;

export function todayDateKeyInTimeZone(timeZone: string, now: Date = new Date()): string {
  const zone = resolveTimeZone(timeZone);
  const wall = instantToWallClock(now.getTime(), zone);
  const day = wall.slice(0, 10);
  if (isValidCivilDate(day)) {
    return day;
  }
  return Number.isNaN(now.getTime()) ? '1970-01-01' : now.toISOString().slice(0, 10);
}
