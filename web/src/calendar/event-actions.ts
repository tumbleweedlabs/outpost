import {
  defineContextMenuActions,
  type ContextMenuEntry,
} from '../components/ui/context-menu-rules';
import { type CalendarEvent, type CalendarResource } from './dates';
import { findMeetingLink, linkHost, type EventLinkSources, type MeetingLink } from './links';
import { getWritableCalendars } from './shared-rules';

/** Initial action triggered when opening EventDialog directly (double-click, Delete key, or right-click). */
export type EventStartAction = 'edit' | 'duplicate' | 'delete';

export interface CalendarEventActionRules {
  readOnly: boolean;
  recurring: boolean;
  hasWritableCalendar: boolean;
  canOpen: boolean;
  canEdit: boolean;
  canDuplicate: boolean;
  canDelete: boolean;
  canMove: boolean;
  moveTargets: CalendarResource[];
  /** Label used inside EventDialog and its ⋯ menu (e.g. "Duplicate event", "Duplicate series", "Copy to Calendar"). */
  duplicateLabel: string;
  /** Compact label used inside the right-click context menu ("Duplicate", "Duplicate series", "Copy to Calendar"). */
  duplicateShortLabel: string;
  exportLabel: string;
  meetingLink?: MeetingLink;
  joinHost?: string;
}

export interface CalendarEventMenuTarget {
  rules: CalendarEventActionRules;
  busy: boolean;
  onOpen: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onAddToTasksNew: () => void;
  onAddToTasksExisting: () => void;
  onDelete: () => void;
}

export interface CalendarSlotMenuTarget {
  canCreate: boolean;
  busy: boolean;
  onCreate: () => void;
}

function isCalendarEventReadOnly(
  calendarID: string,
  calendars: readonly CalendarResource[],
): boolean {
  return !calendars.some((calendar) => calendar.id === calendarID && !calendar.read_only);
}

/** Shared duplicate / copy wording for writable, read-only, and recurring events. */
export function duplicateActionLabel(
  { readOnly, recurring }: { readOnly: boolean; recurring: boolean },
  style: 'dialog' | 'short' = 'dialog',
): string {
  if (readOnly) {
    return recurring ? 'Copy series to Calendar' : 'Copy to Calendar';
  }
  if (recurring) {
    return 'Duplicate series';
  }
  return style === 'short' ? 'Duplicate' : 'Duplicate event';
}

/** Shared export wording for plain and recurring events. */
export function exportActionLabel(recurring: boolean): string {
  return recurring ? 'Export series' : 'Export event';
}

/**
 * Computes the complete set of action rules, labels, and meeting-link metadata
 * for a Calendar event so EventDialog and the right-click ContextMenu never diverge.
 */
export function getCalendarEventActionRules({
  event,
  calendars,
  stale = false,
  pending = false,
  linkSources,
}: {
  event: Pick<CalendarEvent, 'calendar_id' | 'recurring'>;
  calendars: readonly CalendarResource[];
  stale?: boolean;
  pending?: boolean;
  linkSources?: EventLinkSources;
}): CalendarEventActionRules {
  const writable = getWritableCalendars(calendars);
  const readOnly = isCalendarEventReadOnly(event.calendar_id, calendars);
  const recurring = event.recurring;
  const hasWritableCalendar = writable.length > 0;
  const moveTargets = writable.filter((calendar) => calendar.id !== event.calendar_id);
  const meetingLink = linkSources ? findMeetingLink(linkSources) : undefined;
  const joinHost = meetingLink ? linkHost(meetingLink.href) : undefined;

  return {
    readOnly,
    recurring,
    hasWritableCalendar,
    canOpen: !pending,
    canEdit: !readOnly && !stale && !pending,
    canDuplicate: hasWritableCalendar && !pending,
    canDelete: !readOnly && !stale && !pending,
    canMove: !readOnly && !stale && !pending && moveTargets.length > 0,
    moveTargets,
    duplicateLabel: duplicateActionLabel({ readOnly, recurring }, 'dialog'),
    duplicateShortLabel: duplicateActionLabel({ readOnly, recurring }, 'short'),
    exportLabel: exportActionLabel(recurring),
    meetingLink,
    joinHost,
  };
}

/**
 * Shared declarative action table for right-clicking a Calendar event.
 * Join meeting is rendered alongside this list as a safe external MenuLinkItem
 * so it retains native link semantics (`href`, `target="_blank"`, `rel="noopener noreferrer"`).
 */
export const calendarEventContextActions: readonly ContextMenuEntry<CalendarEventMenuTarget>[] =
  defineContextMenuActions<CalendarEventMenuTarget>([
    {
      id: 'open',
      label: 'Open',
      scope: 'single',
      disabled: ({ target }) => target.busy,
      onSelect: ({ target }) => target.onOpen(),
    },
    {
      id: 'edit',
      label: 'Edit',
      scope: 'single',
      visible: ({ target }) => !target.rules.readOnly,
      disabled: ({ target }) => target.busy || !target.rules.canEdit,
      onSelect: ({ target }) => target.onEdit(),
    },
    {
      id: 'duplicate',
      label: ({ target }) => target.rules.duplicateShortLabel,
      scope: 'single',
      visible: ({ target }) => target.rules.hasWritableCalendar,
      disabled: ({ target }) => target.busy || !target.rules.canDuplicate,
      onSelect: ({ target }) => target.onDuplicate(),
    },
    {
      id: 'add-to-tasks-new',
      label: 'Add to Tasks: New task',
      scope: 'single',
      separatorBefore: true,
      disabled: ({ target }) => target.busy,
      onSelect: ({ target }) => target.onAddToTasksNew(),
    },
    {
      id: 'add-to-tasks-existing',
      label: 'Add to a task…',
      scope: 'single',
      disabled: ({ target }) => target.busy,
      onSelect: ({ target }) => target.onAddToTasksExisting(),
    },
    {
      id: 'delete',
      label: 'Move to Trash',
      scope: 'single',
      tone: 'danger',
      separatorBefore: true,
      visible: ({ target }) => !target.rules.readOnly,
      disabled: ({ target }) => target.busy || !target.rules.canDelete,
      onSelect: ({ target }) => target.onDelete(),
    },
  ]);

/** Shared declarative action table for right-clicking an empty Calendar time slot or month day. */
export const calendarSlotContextActions: readonly ContextMenuEntry<CalendarSlotMenuTarget>[] =
  defineContextMenuActions<CalendarSlotMenuTarget>([
    {
      id: 'new-event',
      label: 'New event',
      scope: 'any',
      visible: ({ target }) => target.canCreate,
      disabled: ({ target }) => target.busy,
      onSelect: ({ target }) => target.onCreate(),
    },
  ]);
