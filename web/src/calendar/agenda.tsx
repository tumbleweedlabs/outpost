import { isTouchInViewportEdgeBezel } from '@outpost/swipe-math';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  Lock,
  Plus,
  Trash2,
} from 'lucide-react';
import { newIdempotencyKey } from '../api/idempotency';
import { preferencesQuery } from '../api/queries';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { getBrowserTimeZone, useDateTimePreferences, type DateFormat } from '../lib/date-time';
import { useAutoFocus } from '../lib/use-auto-focus';
import { refreshNow, useNow } from '../lib/use-now';
import { hasVisibleElement } from '../lib/overlay-selectors';
import { accountKinds } from '../settings/sync-accounts';
import { useSyncConnections } from '../settings/sync-dav';
import {
  registerCreateHandlers,
  useCreateRegistry,
  type CreateActionSeed,
  type LinkedEmailSeed,
} from '../shell/create-actions';
import { PillarLayout, PillarViewSwitcher } from '../shell/pillar-frame';
import { recordRecentItem } from '../shell/recent-items';
import type { Pillar } from '../shell/pillars';
import { ShellShortcutActions } from '../shell/shortcut-actions';
import { useShellState } from '../shell/state';
import { savePreferences } from '../settings/save-preferences';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { configuredShortcuts, shortcutBinding, type ShortcutActionId } from '../shortcuts/registry';
import {
  addDays,
  birthdaysCalendar,
  desktopViews,
  formatDate,
  isScheduledEvent,
  isScheduledTask,
  phoneViews,
  preferredCalendarClock,
  resolveCalendarSwipeDate,
  resolveCalendarViewTabDate,
  stepDate,
  tasksCalendar,
  todayForView,
  visibleDays,
  wallMinutes,
  type BirthdayOccurrence,
  type CalendarEvent as Event,
  type CalendarResource as Calendar,
  type CalendarSearch,
  type CalendarView,
  type ScheduledEvent,
} from './dates';
import { scheduleEvents } from './span-layout';
import { taskColumnsQuery } from '../tasks/api/columns';
import { formatDueDate, formatTaskTime } from '../tasks/api/format';
import { patchTaskRequest, useSnoozeTask, useToggleTaskDone } from '../tasks/api/mutations';
import { applyOptimisticTaskPatch } from '../tasks/api/optimistic';
import type { Task, TaskActionExtensions } from '../tasks/api/types';
import { TaskSnoozeDialog, TaskSnoozeSubmenu } from '../tasks/snooze-menu';
import { TaskDialogHost } from '../tasks/task-dialog';
import { EventDialog, type CreateDetails } from './event-dialog';
import {
  findCoveringCalendarBirthdays,
  findCoveringCalendarOccurrences,
  findCoveringCalendarTasks,
} from '../cache/calendar-range';
import { calendarsQuery } from './calendars-query';
import {
  getDefaultCalendarID,
  getWritableCalendars,
  type EventResponseScope,
  type EventStartAction,
} from './event-actions';
import {
  createCalendarDraftFields,
  createCalendarEventDraftSession,
  hasCalendarDraftForUser,
  useCalendarEventDraft,
  type CalendarEventDraftSession,
} from './event-draft-store';
import { changeEventTiming, getCalendarEvent, patchCalendarEvent } from './event-mutation';
import { desktopNewEventRange, type GridCreateTime, type GridTimeChange } from './event-timing';
import {
  canOptimisticallyChangeGridTime,
  createEmptyCalendarTrashMutationOptions,
  createPermanentDeleteCalendarEventMutationOptions,
  executeOptimisticGridTimeChange,
  executeOptimisticQuickCreate,
} from './optimistic';
import { CalendarColorChoice } from './color-choice';
import { CalendarTrashView, shouldExitCalendarTrashOnEscape } from './calendar-trash-view';
import { MiniMonth } from '../components/ui/mini-month';
import {
  subscriptionsAttentionTarget,
  syncAttentionReason,
  syncConnectionNeedsAttention,
} from './sidebar-sync';
import {
  AgendaList,
  calendarColor,
  CalendarScheduleContextMenu,
  MonthGrid,
  TimeGrid,
  type ScheduleEventActionOptions,
} from './schedule';
import { QuickCreate, type CreateDraft } from './quick-create';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { showToast } from '../components/ui/toast';
import { formatSeriesTrashToast, formatSingleTrashToast } from '../components/ui/trash-toast';
import {
  dismissCalendarRestoreToasts,
  presentCalendarRestoreOutcome,
  respondToRestoredCalendarEvent,
} from './restore-toast';
import { findShellCreateMenuAnchor, findShellPrimaryCreateTrigger } from '../shell/chrome';
import {
  deletePending,
  deleteWithUndo,
  sendCalendarDeleteImmediate,
  usePendingDeletes,
  type PendingDelete,
} from './pending-deletes';
import { nextWholeHourRange, wallTime } from './quick-time';
import { CalendarSearchPanel, hitKey, type CalendarSearchHit } from './search';
import { ContextMenu } from '../components/ui/context-menu';
import { Popover } from '../components/ui/popover';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Sheet } from '../components/ui/sheet';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { useIsPhone } from '../lib/phone';
import {
  Menu,
  MenuItem,
  MenuLinkItem,
  MenuRadioGroup,
  MenuRadioIndicator,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '../components/ui/menu';
import { calendarPalette, nextCalendarColor } from './palette';
import { calendarTimeZones, zoneLabel } from './time-zones';
import './calendar.css';

type Page<T> = { items: T[] | null; next_cursor: string | null };

function ReadOnlyLock({ id }: { id?: string }) {
  return (
    <Tip label="Read only">
      <span id={id} className="calendar-readonly-icon" role="img" aria-label="Read only">
        <Lock size={13} strokeWidth={1.75} aria-hidden="true" />
      </span>
    </Tip>
  );
}
const viewNames: Record<CalendarView, string> = {
  day: 'Day',
  'work-week': 'Work Week',
  week: 'Week',
  '3day': '3 days',
  month: 'Month',
  agenda: 'Agenda',
};
const viewShortcuts: Partial<Record<CalendarView, ShortcutActionId>> = {
  day: 'calendar.day',
  week: 'calendar.week',
  '3day': 'calendar.week',
  month: 'calendar.month',
  agenda: 'calendar.agenda',
};
type EventTiming = {
  createTime?: GridCreateTime;
  timeChange?: GridTimeChange;
  createDetails?: CreateDetails;
  restoredDraft?: CalendarEventDraftSession;
  seedTitle?: string;
  seedDescription?: string;
  seedLinkedEmail?: LinkedEmailSeed;
  seedAllDay?: boolean;
  seedTimezone?: string;
  seedUrl?: string;
  seedLocation?: string;
  seedLocationSuggestion?: string;
  seedInferred?: boolean;
};
type EventForm = {
  selection: Event | 'new';
  anchor?: HTMLElement | null;
  startAction?: EventStartAction;
  formID?: number;
} & EventTiming;

function eventFormKey({ selection, timeChange, startAction, formID }: EventForm) {
  return selection === 'new'
    ? `new:${formID ?? 0}`
    : JSON.stringify([selection.id, selection.recurrence_id, timeChange, startAction]);
}

// A sideways touch swipe on a phone or touch tablet changes the period (or steps
// one day inside `.calendar-month-agenda`); it ignores mouse pointers, multi-touch,
// the symmetric 24px viewport-edge bezel, fields, menus, popovers, dialogs, search
// panels, active drafts, Trash, and mostly-vertical scrolls.
const swipeDistance = 60;
const swipeIgnoredSelector =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], .compose-sheet, .calendar-search-panel';
const swipeOverlaySelector = [
  '.dialog[data-open]',
  'dialog[open]:not(.compose-sheet)',
  '[role="dialog"]:not(.compose-sheet)',
  '[role="alertdialog"]',
  '[role="menu"]',
  '.menu-popup',
  '.popover',
  '[popover="auto"]:popover-open',
  '.compose-sheet[data-view="expanded"]:popover-open',
].join(', ');
function swipeIgnored(target: EventTarget | null) {
  if (!(target instanceof Element)) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (target.closest(swipeIgnoredSelector)) return true;
  try {
    if (target.closest('[popover]:popover-open')) return true;
  } catch {
    // Ignore when :popover-open is unsupported in test environments.
  }
  return false;
}
function isHorizontallyScrollableTarget(target: EventTarget | null, boundary: HTMLElement | null) {
  let el = target instanceof Element ? target : null;
  while (el && el !== boundary) {
    if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 1) {
      const overflowX = getComputedStyle(el).overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll') return true;
    }
    el = el.parentElement;
  }
  return false;
}
function hasOpenOverlayInDOM() {
  return hasVisibleElement(swipeOverlaySelector);
}
function isMonthAgendaTarget(target: EventTarget | null) {
  return target instanceof Element && !!target.closest('.calendar-month-agenda');
}

// The period as the toolbar names it: "December 2026", or "Nov 29 – Dec 5"
// when the days span two months.
function periodTitle(date: string, view: CalendarView, days: string[], dateFormat: DateFormat) {
  if (view === 'day')
    return formatDate(date, { month: 'long', day: 'numeric', year: 'numeric' }, dateFormat);
  const first = view === 'month' ? date : days[0]!;
  const last = view === 'month' ? date : days.at(-1)!;
  if (first.slice(0, 7) === last.slice(0, 7))
    return formatDate(first, { month: 'long', year: 'numeric' }, dateFormat);
  const compact = { month: 'short', day: 'numeric' } as const;
  if (first.slice(0, 4) === last.slice(0, 4))
    return formatDate(first, compact, dateFormat) + ' – ' + formatDate(last, compact, dateFormat);
  return (
    formatDate(first, { ...compact, year: 'numeric' }, dateFormat) +
    ' – ' +
    formatDate(last, { ...compact, year: 'numeric' }, dateFormat)
  );
}

// A zone's short name, such as "PST", or its offset where it has none.
function zoneAbbreviation(zone: string) {
  try {
    return (
      new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' })
        .formatToParts(new Date())
        .find(({ type }) => type === 'timeZoneName')?.value ?? zone
    );
  } catch {
    return zone;
  }
}

function rangeLabel(date: string, view: CalendarView, days: string[], dateFormat: DateFormat) {
  if (view === 'day') return formatDate(date, { dateStyle: 'full' }, dateFormat);
  if (view === 'month') return formatDate(date, { month: 'long', year: 'numeric' }, dateFormat);
  const compact = { month: 'short', day: 'numeric' } as const;
  return (
    formatDate(days[0]!, compact, dateFormat) +
    ' – ' +
    formatDate(days.at(-1)!, { ...compact, year: 'numeric' }, dateFormat)
  );
}

// The search panel floats over the grid on a wide screen. When a picked
// event sits under it, it moves to the other side, if the event is clear there.
function searchPanelSide(card: HTMLElement, side: 'start' | 'end'): 'start' | 'end' {
  const panel = document.getElementById('calendar-search-results');
  const area = panel?.offsetParent;
  if (!panel || !area || getComputedStyle(panel).position !== 'absolute') return side;
  const box = card.getBoundingClientRect();
  const { top, bottom, width } = panel.getBoundingClientRect();
  const { left: areaLeft, right: areaRight } = area.getBoundingClientRect();
  const rtl = getComputedStyle(panel).direction === 'rtl';
  const gap = 16;
  const covers = (edge: 'start' | 'end') => {
    const left = (edge === 'end') !== rtl ? areaRight - gap - width : areaLeft + gap;
    return box.right > left && box.left < left + width && box.bottom > top && box.top < bottom;
  };
  if (!covers(side)) return side;
  const other = side === 'end' ? 'start' : 'end';
  return covers(other) ? side : other;
}

// The panel keeps its side as it grows: when it would reach down over the
// picked event, it stops above it and scrolls inside instead.
function fitSearchPanel() {
  const panel = document.getElementById('calendar-search-results');
  if (!panel) return;
  const card = document.querySelector<HTMLElement>('.calendar-event[data-selected]');
  let limit = '';
  if (card && getComputedStyle(panel).position === 'absolute') {
    const box = card.getBoundingClientRect();
    const { top, left, right } = panel.getBoundingClientRect();
    if (box.right > left && box.left < right && box.top > top)
      limit = Math.max(box.top - top - 8, 192) + 'px';
  }
  if (panel.style.maxBlockSize !== limit) panel.style.maxBlockSize = limit;
}

async function loadPages<T>(load: (after?: string) => Promise<Page<T>>) {
  const items: T[] = [];
  let after: string | undefined;
  do {
    const page = await load(after);
    items.push(...(page.items ?? []));
    after = page.next_cursor ?? undefined;
  } while (after);
  return items;
}

export function CalendarPage({
  pillar,
  userID,
  search,
  onNavigate,
}: {
  pillar: Pillar;
  userID: string;
  search: CalendarSearch;
  onNavigate: (search: CalendarSearch) => void;
}) {
  const client = useQueryClient();
  const shellAction = useContext(ShellShortcutActions);
  const {
    data: prefs,
    isError: preferencesError,
    isPending: preferencesPending,
  } = useQuery(preferencesQuery(userID));
  const prefsSettled = !preferencesPending;
  const shortcuts = useMemo(
    () => configuredShortcuts(prefs?.shortcuts).filter(({ scope }) => scope !== 'Drive'),
    [prefs?.shortcuts],
  );
  const narrow = useIsPhone();
  // A phone opens on the Agenda and shows three days where a desktop shows a week or work week.
  const view: CalendarView = narrow
    ? search.view === 'week' || search.view === 'work-week'
      ? '3day'
      : (search.view ?? 'agenda')
    : search.view === '3day'
      ? 'week'
      : (search.view ?? 'week');
  const browserZone = useMemo(() => getBrowserTimeZone(), []);
  const dateTimePrefs = useDateTimePreferences(userID);
  const clock = useMemo(
    () => preferredCalendarClock(dateTimePrefs.configuredTimezone, browserZone),
    [dateTimePrefs.configuredTimezone, browserZone],
  );
  const instant = useNow(clock.zone);
  const now = clock.wallClock(instant);
  const today = now.slice(0, 10);
  const freshToday = useCallback(() => clock.wallClock(refreshNow()).slice(0, 10), [clock]);
  const date = search.date ?? today;
  const weekStart = dateTimePrefs.weekStart;
  const format = dateTimePrefs.timeFormat;
  const dateFormat = dateTimePrefs.dateFormat;
  const days = useMemo(() => visibleDays(date, view, weekStart), [date, view, weekStart]);
  const calendars = useQuery(calendarsQuery(userID));
  const subscriptions = useSyncConnections(userID);
  // Calendar search results open whenever the Workspace Header search sets ?q=.
  const searchText = search.q ?? '';
  const searchOpen = searchText.trim() !== '';
  // The mini month and the calendar list, in a sheet on a phone.
  const [calendarsSheet, setCalendarsSheet] = useState(false);
  const monthButton = useRef<HTMLButtonElement>(null);
  const rangeStart = days[0]!;
  const rangeEnd = addDays(days.at(-1)!, 1);
  const coveringEvents = useMemo(
    () => findCoveringCalendarOccurrences(client, userID, rangeStart, rangeEnd, clock.zone),
    [client, userID, rangeStart, rangeEnd, clock.zone],
  );
  const events = useQuery({
    queryKey: ['calendar', userID, 'occurrences', rangeStart, rangeEnd, clock.zone],
    ...(coveringEvents
      ? {
          initialData: coveringEvents.data,
          initialDataUpdatedAt: coveringEvents.dataUpdatedAt,
        }
      : {}),
    queryFn: async ({ signal }) => {
      let incomplete = false;
      const items = await loadPages<Event>(async (after) => {
        const page = requireData(
          await apiClient.GET('/api/v1/calendar/occurrences', {
            signal,
            params: { query: { start: rangeStart, end: rangeEnd, timezone: clock.zone, after } },
          }),
        );
        incomplete ||= page.incomplete;
        return page;
      });
      return { items, incomplete };
    },
  });
  const birthdaysEnabled = prefs?.calendar_birthdays_enabled ?? true;
  const showBirthdays = Boolean(
    prefs?.calendar_birthdays_enabled && prefs?.calendar_birthdays_visible,
  );
  const tasksEnabled = prefs?.calendar_tasks_enabled ?? true;
  const showTasks = Boolean(prefs?.calendar_tasks_enabled && prefs?.calendar_tasks_visible);
  const from = days[0]!;
  const to = days.at(-1)!;
  const coveringBirthdays = useMemo(
    () => (showBirthdays ? findCoveringCalendarBirthdays(client, userID, from, to) : undefined),
    [client, userID, showBirthdays, from, to],
  );
  const birthdays = useQuery({
    queryKey: ['calendar-birthdays', userID, from, to],
    enabled: showBirthdays,
    ...(coveringBirthdays
      ? {
          initialData: coveringBirthdays.data,
          initialDataUpdatedAt: coveringBirthdays.dataUpdatedAt,
        }
      : {}),
    queryFn: ({ signal }) =>
      loadPages<BirthdayOccurrence>(async (after) =>
        requireData(
          await apiClient.GET('/api/v1/calendar/birthdays', {
            signal,
            params: { query: { from, to, after } },
          }),
        ),
      ),
  });
  const coveringTasks = useMemo(
    () => (showTasks ? findCoveringCalendarTasks(client, userID, from, to, clock.zone) : undefined),
    [client, userID, showTasks, from, to, clock.zone],
  );
  const calendarTasks = useQuery({
    queryKey: ['tasks', userID, 'calendar', from, to, clock.zone],
    enabled: showTasks,
    ...(coveringTasks
      ? {
          initialData: coveringTasks.data,
          initialDataUpdatedAt: coveringTasks.dataUpdatedAt,
        }
      : {}),
    queryFn: async ({ signal }) => {
      const items: Task[] = [];
      let after: string | undefined;
      for (;;) {
        const page = requireData(
          await apiClient.GET('/api/v1/tasks', {
            signal,
            params: {
              query: {
                due_from: from,
                due_to: to,
                timezone: clock.zone,
                limit: 200,
                ...(after ? { after } : {}),
              },
            },
          }),
        );
        items.push(...(page.items ?? []));
        if (!page.has_more || !page.next_cursor) break;
        after = page.next_cursor;
      }
      return items;
    },
  });
  const [openTaskRef, setOpenTaskRef] = useState<string | null>(null);
  const [snoozeDialogTask, setSnoozeDialogTask] = useState<{
    task: Task;
    mode: 'presets' | 'custom';
  } | null>(null);
  const [pendingTaskIDs, setPendingTaskIDs] = useState<ReadonlySet<string>>(() => new Set());
  const pendingTaskIDsRef = useRef<Set<string>>(new Set());
  const taskColumns = useQuery({
    ...taskColumnsQuery(userID, clock.zone),
    enabled: Boolean(openTaskRef),
  });
  const toggleTaskDone = useToggleTaskDone(userID);
  const snoozeTaskMutation = useSnoozeTask(userID);
  const [calendarForm, setCalendarForm] = useState<Calendar | 'new'>();
  const [calendarSeedName, setCalendarSeedName] = useState('');
  const [deleteCalendarConfirm, setDeleteCalendarConfirm] = useState<Calendar | null>(null);
  const [expandedTrashCalendar, setExpandedTrashCalendar] = useState<{
    id: string;
    seq: number;
  } | null>(null);
  // The button the calendar form opened from; its popover sits beside it.
  const calendarAnchor = useRef<HTMLElement | null>(null);
  const [localEvent, setEventForm] = useState<EventForm | undefined>(() => {
    if (search.event) return undefined;
    const saved = useCalendarEventDraft.getState().session;
    if (!hasCalendarDraftForUser(saved, userID) || saved!.mode === 'quickCreate') return undefined;
    return {
      selection: saved!.selection,
      createTime: saved!.createTime,
      createDetails: saved!.createDetails,
      restoredDraft: saved!,
    };
  });
  const [eventDialogScrim, setEventDialogScrim] = useState(false);
  const [confirmReplaceDraftSeed, setConfirmReplaceDraftSeed] = useState<CreateActionSeed | null>(
    null,
  );
  const nextEventFormID = useRef(0);
  useEffect(
    () => () => {
      useCalendarEventDraft.getState().clearIfClean(userID);
    },
    [userID],
  );
  // A new event placed on the time grid, edited in a popover beside it (or
  // opened from the phone's + New button). Restored from the shell draft store
  // when returning from another Pillar.
  const draftBaseline = useRef<CreateDraft | undefined>(
    (() => {
      const saved = useCalendarEventDraft.getState().session;
      return hasCalendarDraftForUser(saved, userID) && saved!.mode === 'quickCreate'
        ? saved!.quickCreate?.before
        : undefined;
    })(),
  );
  const draftAnchor = useRef<HTMLElement | null>(null);
  const [draft, setDraft] = useState<CreateDraft | undefined>(() => {
    if (search.event) return undefined;
    const saved = useCalendarEventDraft.getState().session;
    if (!hasCalendarDraftForUser(saved, userID) || saved!.mode !== 'quickCreate') return undefined;
    return saved!.quickCreate?.draft;
  });
  // The event last opened, created or picked from search, highlighted on the
  // grid: its ID, or ID/recurrence ID for one occurrence of a series.
  const [selected, setSelected] = useState<string>();
  // The occurrence behind the highlight, for the Delete key.
  const selectedEvent = useRef<Event>(undefined);
  // Deleted events stay hidden while their Undo toasts are open.
  const deletes = usePendingDeletes();
  const focusSelected = useRef(false);
  // Reminder and Command Palette links usually point into the loaded period.
  // Search results and other links outside it are read directly.
  const listedEvent = search.event
    ? events.data?.items.find(
        (item) => item.id === search.event && item.recurrence_id === search.occurrence,
      )
    : undefined;
  const occurrenceDate = search.occurrenceDate ?? search.date;
  const fetchedEvent = useQuery({
    queryKey: ['calendar', userID, 'link', search.event, search.occurrence, occurrenceDate],
    enabled: !!search.event && !listedEvent && events.isSuccess,
    retry: (count, failure) =>
      !(failure instanceof APIError && failure.status === 404) && count < 2,
    queryFn: async ({ signal }): Promise<Event> =>
      search.occurrence
        ? requireData(
            await apiClient.GET('/api/v1/calendar/events/{id}/occurrence', {
              signal,
              params: {
                path: { id: search.event! },
                query: {
                  recurrence_id: search.occurrence,
                  date: occurrenceDate ?? search.occurrence.slice(0, 10),
                },
              },
            }),
          )
        : requireData(
            await apiClient.GET('/api/v1/calendar/events/{id}', {
              signal,
              params: { path: { id: search.event! } },
            }),
          ),
  });
  const linkedEvent = listedEvent ?? (search.event ? fetchedEvent.data : undefined);
  const linkMissing =
    !!search.event && fetchedEvent.error instanceof APIError && fetchedEvent.error.status === 404;
  const [dismissedLinkedEvent, setDismissedLinkedEvent] = useState<string>();
  useEffect(() => {
    if (dismissedLinkedEvent && search.event !== dismissedLinkedEvent) {
      setDismissedLinkedEvent(undefined);
    }
  }, [dismissedLinkedEvent, search.event]);
  const linkedForm = useMemo<EventForm | undefined>(
    () => (linkedEvent ? { selection: linkedEvent, anchor: null } : undefined),
    [linkedEvent],
  );
  const eventForm = search.event && search.event !== dismissedLinkedEvent ? linkedForm : localEvent;
  const openEventItem =
    eventForm && eventForm.selection !== 'new' ? eventForm.selection : undefined;
  const openEventID = openEventItem?.id;
  const openEventStart = openEventItem?.start;
  const openEventSummary = openEventItem?.summary;
  useEffect(() => {
    if (!openEventID) return;
    recordRecentItem(userID, {
      kind: 'event',
      id: openEventID,
      title: openEventSummary || 'Untitled event',
      subtitle: openEventStart?.slice(0, 10) || undefined,
    });
  }, [openEventID, openEventStart, openEventSummary, userID]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const returnFocus = useRef<HTMLElement | null>(null);
  const retry = useRef<{ body: string; key: string } | undefined>(undefined);
  const busy = useRef(false);
  const savedDay = useRef<string | undefined>(undefined);
  const openedLink = useRef<string | undefined>(undefined);
  const gridScroll = useRef<number | undefined>(undefined);

  // Focus moves in an effect, once React has removed the dialog and enabled
  // the buttons a save disabled. Until then the target is inert or disabled
  // and focus() does nothing, which a timer or animation frame can run into.
  const focusRequest = useRef<{ target: HTMLElement | null } | undefined>(undefined);
  const [focusRequests, setFocusRequests] = useState(0);
  const restoreCalendarFocus = useCallback(() => {
    focusRequest.current = { target: returnFocus.current ?? focusRequest.current?.target ?? null };
    returnFocus.current = null;
    setFocusRequests((count) => count + 1);
  }, []);
  const formOpen = !!eventForm || !!calendarForm || !!openTaskRef;
  useEffect(() => {
    const request = focusRequest.current;
    if (!request || pending || formOpen) return;
    focusRequest.current = undefined;
    const { target } = request;
    const destination =
      target?.isConnected && target !== document.body ? target : findShellPrimaryCreateTrigger();
    if (!destination) return;
    if (destination instanceof HTMLButtonElement && destination.disabled) {
      // Only move focus on the next frame if the user has not focused another control meanwhile.
      const frame = requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) {
          destination.focus();
        }
      });
      return () => cancelAnimationFrame(frame);
    }
    destination.focus();
  }, [focusRequests, pending, formOpen]);

  const linkSettled = events.isSuccess;
  useEffect(() => {
    const link = search.event ? JSON.stringify([search.event, search.occurrence]) : undefined;
    if (linkedEvent) {
      openedLink.current = link;
    } else if (linkSettled && !fetchedEvent.isFetching && link && openedLink.current === link) {
      openedLink.current = undefined;
      restoreCalendarFocus();
    } else if (openedLink.current !== link) {
      openedLink.current = undefined;
    }
  }, [
    linkSettled,
    fetchedEvent.isFetching,
    linkedEvent,
    restoreCalendarFocus,
    search.event,
    search.occurrence,
  ]);

  useEffect(() => {
    if (search.event) {
      setEventForm(undefined);
      setDraft(undefined);
      setCalendarForm(undefined);
      setOpenTaskRef(null);
      setSnoozeDialogTask(null);
      setError('');
    }
  }, [search.event, search.occurrence]);

  // Keep quick-create drafts in the shell draft store so Navigation Rail dots,
  // beforeunload warnings, and cross-Pillar switches preserve them.
  useEffect(() => {
    if (!draft) return;
    const before = draftBaseline.current ?? draft;
    const baseFields = createCalendarDraftFields(before.day, before.calendar_id, clock.zone);
    useCalendarEventDraft.getState().setSession(
      createCalendarEventDraftSession({
        userID,
        selection: 'new',
        mode: 'quickCreate',
        fields: {
          ...baseFields,
          summary: draft.summary,
          calendar_id: draft.calendar_id,
          allDay: draft.allDay,
        },
        baseline: baseFields,
        scope: 'occurrence',
        quickCreate: { draft, before },
      }),
    );
  }, [draft, userID, clock.zone]);

  // If a preserved event draft exists and any linked event or calendar form
  // closes, bring the draft editor back automatically.
  useEffect(() => {
    if (search.event || localEvent || draft || calendarForm) return;
    const saved = useCalendarEventDraft.getState().session;
    if (!hasCalendarDraftForUser(saved, userID)) return;
    if (saved!.mode === 'quickCreate' && saved!.quickCreate) {
      draftBaseline.current = saved!.quickCreate.before;
      draftCalendarPicked.current = true;
      draftAppliedPrefs.current = true;
      setDraft(saved!.quickCreate.draft);
      return;
    }
    setEventForm({
      selection: saved!.selection,
      createTime: saved!.createTime,
      createDetails: saved!.createDetails,
      restoredDraft: saved!,
    });
  }, [search.event, localEvent, draft, calendarForm, userID]);

  // Leaving a link keeps the period and any active search behind it.
  const closeLinkedEvent = useCallback(() => {
    if (search.event) setDismissedLinkedEvent(search.event);
    onNavigate({ view: search.view, date: search.date, q: search.q });
  }, [onNavigate, search.event, search.view, search.date, search.q]);

  const openEvent = useCallback(
    (selection: Event | 'new', timing?: EventTiming & ScheduleEventActionOptions) => {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const { edit, duplicate, remove, anchor: explicitAnchor, ...rest } = timing ?? {};
      const from = explicitAnchor !== undefined ? explicitAnchor : active;
      returnFocus.current = from;
      retry.current = undefined;
      const anchor = from && from !== document.body ? from : null;
      const startAction: EventStartAction | undefined = remove
        ? 'delete'
        : duplicate
          ? 'duplicate'
          : edit
            ? 'edit'
            : undefined;
      const formID = selection === 'new' ? ++nextEventFormID.current : undefined;
      setEventForm({ selection, anchor, startAction, formID, ...rest });
      setDraft(undefined);
      if (selection !== 'new') {
        setSelected(selection.id);
        selectedEvent.current = selection;
      }
      setCalendarForm(undefined);
      setOpenTaskRef(null);
      setSnoozeDialogTask(null);
      if (search.event) closeLinkedEvent();
      setError('');
    },
    [closeLinkedEvent, search.event],
  );

  const openTask = useCallback((task: Task) => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    returnFocus.current = active && active !== document.body ? active : null;
    setEventForm(undefined);
    setDraft(undefined);
    setCalendarForm(undefined);
    setSnoozeDialogTask(null);
    setOpenTaskRef(task.ref);
    setError('');
  }, []);

  const closeTaskDialog = useCallback(() => {
    setOpenTaskRef(null);
    setSnoozeDialogTask(null);
    restoreCalendarFocus();
  }, [restoreCalendarFocus]);

  const setTaskPending = useCallback((id: string, active: boolean) => {
    if (active) pendingTaskIDsRef.current.add(id);
    else pendingTaskIDsRef.current.delete(id);
    setPendingTaskIDs(new Set(pendingTaskIDsRef.current));
  }, []);

  const handleToggleTask = useCallback(
    (task: Task, nextDone: boolean) => {
      if (pendingTaskIDsRef.current.has(task.id)) return;
      setTaskPending(task.id, true);
      void (async () => {
        try {
          const result = await toggleTaskDone.mutateAsync({ task, done: nextDone });
          const cascaded = result.cascaded_subtask_ids ?? [];
          showToast({
            id: `tasks-check-off-${task.id}`,
            message: nextDone ? `Checked off ${task.ref}` : `Reopened ${task.ref}`,
            detail:
              nextDone && cascaded.length > 0
                ? `Also checked off ${cascaded.length} ${cascaded.length === 1 ? 'subtask' : 'subtasks'}`
                : undefined,
            action: {
              label: 'Undo',
              run: () => {
                if (pendingTaskIDsRef.current.has(task.id)) return;
                const undoDone = !nextDone;
                setTaskPending(task.id, true);
                void (async () => {
                  try {
                    await toggleTaskDone.mutateAsync({
                      task: result,
                      done: undoDone,
                      restoreSubtaskIDs: nextDone && cascaded.length > 0 ? cascaded : undefined,
                      skipIfMatch: true,
                    });
                  } catch (err) {
                    showToast({
                      message: nextDone ? 'Could not undo check-off' : 'Could not undo reopen',
                      detail: err instanceof Error ? err.message : undefined,
                      tone: 'error',
                    });
                  } finally {
                    setTaskPending(task.id, false);
                  }
                })();
              },
            },
          });
        } catch (err) {
          showToast({
            message: nextDone ? 'Could not check off task' : 'Could not uncheck task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        } finally {
          setTaskPending(task.id, false);
        }
      })();
    },
    [setTaskPending, toggleTaskDone],
  );

  const handleSnoozeTask = useCallback(
    (task: Task, dueDate: string, dueTime?: string) => {
      if (pendingTaskIDsRef.current.has(task.id)) return;
      const prevDueDate = task.due_date ?? '';
      const prevDueTime = task.due_time ?? '';
      setTaskPending(task.id, true);
      void (async () => {
        try {
          const updated = await snoozeTaskMutation.mutateAsync({
            task,
            due_date: dueDate,
            due_time: dueTime,
          });
          const labelTime = updated.due_time ? ` ${formatTaskTime(updated.due_time, format)}` : '';
          showToast({
            id: `tasks-snooze-${task.id}`,
            message: `Snoozed ${task.ref} to ${formatDueDate(dueDate, today)}${labelTime}`,
            action: {
              label: 'Undo',
              run: () => {
                if (pendingTaskIDsRef.current.has(task.id)) return;
                setTaskPending(task.id, true);
                void (async () => {
                  try {
                    if (prevDueDate) {
                      await snoozeTaskMutation.mutateAsync({
                        task: updated,
                        due_date: prevDueDate,
                        due_time: prevDueTime,
                        skipIfMatch: true,
                      });
                    } else {
                      const tx = applyOptimisticTaskPatch(
                        client,
                        userID,
                        clock.zone,
                        updated.id,
                        { due_date: '', due_time: '' },
                        updated,
                      );
                      try {
                        const restored = await patchTaskRequest(
                          updated.id,
                          updated.etag,
                          { due_date: '', due_time: '' },
                          clock.zone,
                        );
                        tx.commit(restored, {});
                      } catch (err) {
                        tx.rollback();
                        throw err;
                      }
                    }
                  } catch (err) {
                    void client.invalidateQueries({ queryKey: ['tasks', userID] });
                    showToast({
                      message: 'Could not undo snooze',
                      detail: err instanceof Error ? err.message : undefined,
                      tone: 'error',
                    });
                  } finally {
                    setTaskPending(task.id, false);
                  }
                })();
              },
            },
          });
        } catch (err) {
          showToast({
            message: 'Could not snooze task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        } finally {
          setTaskPending(task.id, false);
        }
      })();
    },
    [client, clock.zone, format, setTaskPending, snoozeTaskMutation, today, userID],
  );

  const taskActionExtensions = useMemo<TaskActionExtensions>(
    () => ({
      renderSnoozeSubmenu: ({ task, portalContainer }) => (
        <TaskSnoozeSubmenu
          task={task}
          today={today}
          timezone={clock.zone}
          timeFormat={format}
          portalContainer={portalContainer}
          onSnooze={(dueDate, dueTime) => handleSnoozeTask(task, dueDate, dueTime)}
          onPickDate={() => setSnoozeDialogTask({ task, mode: 'custom' })}
        />
      ),
      onSnooze: (task) => setSnoozeDialogTask({ task, mode: 'presets' }),
    }),
    [clock.zone, format, handleSnoozeTask, today],
  );

  // A form opened from a row's menu returns focus to that menu's button.
  function openCalendar(calendar: Calendar | 'new', from?: HTMLElement | null, seedName = '') {
    setCalendarsSheet(false);
    returnFocus.current =
      from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    calendarAnchor.current = returnFocus.current;
    retry.current = undefined;
    setCalendarSeedName(calendar === 'new' ? seedName : '');
    setCalendarForm(calendar);
    setEventForm(undefined);
    setOpenTaskRef(null);
    setSnoozeDialogTask(null);
    setError('');
  }

  // Closing the results clears ?q= while keeping the shown period and Trash state.
  const closeSearch = useCallback(() => {
    if (search.q !== undefined)
      onNavigate({
        view: search.view,
        date: search.date,
        trash: search.trash,
        event: search.event,
        occurrence: search.occurrence,
        occurrenceDate: search.occurrenceDate,
      });
  }, [
    onNavigate,
    search.view,
    search.date,
    search.trash,
    search.q,
    search.event,
    search.occurrence,
    search.occurrenceDate,
  ]);

  const exitTrash = useCallback(() => {
    setExpandedTrashCalendar(null);
    onNavigate({ view: search.view, date: search.date });
  }, [onNavigate, search.view, search.date]);

  const shortcutCardOpen = useShellState((s) => s.shortcutCardOpen);
  const hasTrashEscapeOverlay = Boolean(
    shortcutCardOpen ||
    eventForm ||
    calendarForm ||
    deleteCalendarConfirm ||
    openTaskRef ||
    snoozeDialogTask ||
    confirmReplaceDraftSeed ||
    calendarsSheet ||
    draft ||
    searchOpen ||
    search.event,
  );

  // Escape closes an unavailable link first, then the search results.
  useEffect(() => {
    if (
      eventForm ||
      calendarForm ||
      openTaskRef ||
      confirmReplaceDraftSeed ||
      (!searchOpen && !search.event)
    )
      return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('[data-date-picker-popover="true"]:not([data-ending-style])'))
        return;
      event.preventDefault();
      if (search.event) closeLinkedEvent();
      else closeSearch();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [
    eventForm,
    calendarForm,
    openTaskRef,
    confirmReplaceDraftSeed,
    searchOpen,
    search.event,
    closeLinkedEvent,
    closeSearch,
  ]);

  // Escape in Calendar Trash returns to the Calendar view when no overlay or text input owns the key.
  useEffect(() => {
    if (!search.trash || hasTrashEscapeOverlay) return;
    const onEscape = (event: KeyboardEvent) => {
      if (
        !shouldExitCalendarTrashOnEscape(event, {
          inTrash: true,
          shortcutCardOpen,
          hasLocalOverlay: hasTrashEscapeOverlay,
        })
      )
        return;
      event.preventDefault();
      exitTrash();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [search.trash, shortcutCardOpen, hasTrashEscapeOverlay, exitTrash]);

  function closeForms() {
    setCalendarForm(undefined);
    setCalendarSeedName('');
    setEventForm(undefined);
    if (search.event) setDismissedLinkedEvent(search.event);
    if (savedDay.current) {
      onNavigate({ view: search.view, date: savedDay.current });
    } else if (search.event) {
      closeLinkedEvent();
    }
    savedDay.current = undefined;
    setError('');
    restoreCalendarFocus();
  }

  const writableCalendars = useMemo(
    () => getWritableCalendars(calendars.data ?? []),
    [calendars.data],
  );
  const canCreate = writableCalendars.length > 0;
  const defaultCalendarID = getDefaultCalendarID(calendars.data ?? [], prefs?.calendar_default_id);
  const draftCalendarPicked = useRef(Boolean(draft));
  const draftAppliedPrefs = useRef(prefsSettled || Boolean(draft));

  useEffect(() => {
    if (!draft) {
      draftCalendarPicked.current = false;
      draftAppliedPrefs.current = prefsSettled;
      return;
    }
    const calendarValid = writableCalendars.some(({ id }) => id === draft.calendar_id);
    const shouldApplySettledDefault =
      prefsSettled && !draftAppliedPrefs.current && !draftCalendarPicked.current;
    if (shouldApplySettledDefault) {
      draftAppliedPrefs.current = true;
    }
    if (
      (shouldApplySettledDefault || !calendarValid) &&
      defaultCalendarID &&
      draft.calendar_id !== defaultCalendarID
    ) {
      if (draftBaseline.current) {
        draftBaseline.current = { ...draftBaseline.current, calendar_id: defaultCalendarID };
      }
      setDraft((current) => (current ? { ...current, calendar_id: defaultCalendarID } : current));
    }
  }, [draft, prefsSettled, writableCalendars, defaultCalendarID]);

  function startDraft({ start, end }: GridCreateTime, anchor?: HTMLElement | null) {
    if (busy.current || eventForm || calendarForm || openTaskRef) return;
    draftAnchor.current = anchor ?? null;
    const day = start.slice(0, 10);
    const from = Math.round(wallMinutes(start));
    const to = !end
      ? Math.min(1440, from + 60)
      : end.slice(0, 10) > day
        ? 1440
        : Math.round(wallMinutes(end));
    retry.current = undefined;
    setError('');
    setSelected(undefined);
    setDraft((current) => {
      const keepCurrent = current && writableCalendars.some(({ id }) => id === current.calendar_id);
      if (!keepCurrent) {
        draftCalendarPicked.current = false;
        draftAppliedPrefs.current = prefsSettled;
      }
      const next: CreateDraft = {
        day,
        start: from,
        end: to,
        allDay: false,
        summary: '',
        location: '',
        calendar_id: keepCurrent ? current.calendar_id : defaultCalendarID,
      };
      draftBaseline.current = next;
      return next;
    });
  }

  // The phone's New event button: the next round hour, today when today is
  // in view and on the shown date otherwise.
  function newOnPhone() {
    const freshWall = clock.wallClock(refreshNow());
    const currentToday = freshWall.slice(0, 10);
    const activeDate = search.date ?? currentToday;
    const activeDays = search.date ? days : visibleDays(currentToday, view, weekStart);
    const next = Math.floor(wallMinutes(freshWall) / 60) * 60 + 60;
    const day = !activeDays.includes(currentToday)
      ? activeDate
      : next >= 1440
        ? addDays(currentToday, 1)
        : currentToday;
    startDraft({ start: wallTime(day, next % 1440) });
  }

  function draftTimes(from: CreateDraft) {
    return from.allDay
      ? { start: from.day, end: addDays(from.day, 1) }
      : { start: wallTime(from.day, from.start), end: wallTime(from.day, from.end) };
  }

  function saveDraft() {
    if (!draft || !draft.summary.trim()) return;
    const currentDraft = draft;
    const location = currentDraft.location?.trim();
    const body = {
      summary: currentDraft.summary.trim(),
      calendar_id: currentDraft.calendar_id,
      ...draftTimes(currentDraft),
      timezone: currentDraft.allDay ? '' : clock.zone,
      ...(location ? { location } : {}),
    };
    const submitQuickCreate = (key: string) => {
      const handle = executeOptimisticQuickCreate({
        queryClient: client,
        userID,
        draft: currentDraft,
        viewZone: clock.zone,
        idempotencyKey: key,
        onCreated: (saved, tempID) => {
          // Only steal focus / update selection if this quick-created event is still selected (M8).
          setSelected((cur) => {
            if (cur !== tempID) return cur;
            focusSelected.current = true;
            return saved.id;
          });
        },
        onRollback: (tempID) => {
          setSelected((cur) => (cur === tempID ? undefined : cur));
        },
        onRetry: () => {
          const retryHandle = submitQuickCreate(newIdempotencyKey());
          setSelected(retryHandle.tempID);
        },
      });
      return handle;
    };
    const handle = submitQuickCreate(retryKey(body));
    draftBaseline.current = undefined;
    useCalendarEventDraft.getState().clear(userID);
    setDraft(undefined);
    setSelected(handle.tempID);
    // A new event on another day, from the phone's New event sheet, shows where it landed.
    if (!days.includes(currentDraft.day)) goToDate(currentDraft.day);
  }

  function draftOptions() {
    if (!draft || pending) return;
    openEvent('new', {
      createTime: draftTimes(draft),
      createDetails: {
        summary: draft.summary,
        location: draft.location ?? '',
        ...(draft.dismissedTitleLocations?.length
          ? { dismissedTitleLocations: draft.dismissedTitleLocations }
          : {}),
        calendar_id: draft.calendar_id,
        allDay: draft.allDay,
      },
    });
  }
  const openDesktopNewEvent = useCallback(() => {
    const currentInstant = refreshNow();
    const currentToday = clock.wallClock(currentInstant).slice(0, 10);
    const activeDate = search.date ?? currentToday;
    const activeDays = search.date ? days : visibleDays(currentToday, view, weekStart);
    openEvent('new', {
      createTime: desktopNewEventRange(
        currentInstant,
        clock.wallClock,
        activeDate,
        activeDays,
        currentToday,
      ),
    });
  }, [clock, days, openEvent, search.date, view, weekStart]);
  const goToDate = useCallback(
    (next: string) => onNavigate({ view: search.view, date: next }),
    [onNavigate, search.view],
  );
  const goToView = useCallback(
    (next: CalendarView, nextDate = date) => onNavigate({ view: next, date: nextDate }),
    [onNavigate, date],
  );
  const selectViewTab = useCallback(
    (next: CalendarView) => {
      const currentToday = freshToday();
      const activeDate = search.date ?? currentToday;
      const nextDate = resolveCalendarViewTabDate({
        nextView: next,
        currentView: view,
        inTrash: Boolean(search.trash),
        currentDate: activeDate,
        today: currentToday,
      });
      onNavigate({ view: next, date: nextDate });
      if (!search.trash && next === view && next === 'agenda') {
        const todayHeading = document.querySelector<HTMLElement>(
          '.calendar-agenda h3[aria-current="date"]',
        );
        todayHeading?.scrollIntoView({
          block: 'start',
          behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
            ? 'auto'
            : 'smooth',
        });
      }
    },
    [freshToday, onNavigate, search.date, search.trash, view],
  );

  function buildSeedEventTiming(seed: CreateActionSeed): EventTiming {
    const seedTitle = seed.title?.trim();
    const seedDescription = seed.description?.trim();
    const seedLinkedEmail = seed.linkedEmail;
    const seedStart = seed.start?.trim();
    const seedEnd = seed.end?.trim();
    const seedAllDay = Boolean(seedStart && seed.allDay);
    const seedTimezone = seedStart && !seedAllDay ? seed.timezone?.trim() : undefined;
    const seedUrl = seed.url?.trim();
    const seedLocation = seed.location?.trim();
    const seedLocationSuggestion = !seedLocation ? seed.locationSuggestion?.trim() : undefined;
    const seedInferred = Boolean(seed.inferred);
    const createTime: GridCreateTime = seedStart
      ? {
          start: seedStart,
          ...(seedEnd
            ? { end: seedEnd }
            : seedAllDay
              ? { end: addDays(seedStart.slice(0, 10), 1) }
              : {}),
        }
      : nextWholeHourRange(refreshNow(), clock.wallClock);
    return {
      createTime,
      ...(seedTitle ? { seedTitle } : {}),
      ...(seedDescription ? { seedDescription } : {}),
      ...(seedLinkedEmail ? { seedLinkedEmail } : {}),
      ...(seedAllDay ? { seedAllDay: true } : {}),
      ...(seedTimezone ? { seedTimezone } : {}),
      ...(seedUrl ? { seedUrl } : {}),
      ...(seedLocation ? { seedLocation } : {}),
      ...(seedLocationSuggestion ? { seedLocationSuggestion } : {}),
      ...(seedInferred ? { seedInferred: true } : {}),
    };
  }

  const calendarCreateRef = useRef({
    newEvent: (_seed?: CreateActionSeed) => {},
    newCalendar: (_seed?: CreateActionSeed) => {},
  });
  calendarCreateRef.current = {
    newEvent: (seed?: CreateActionSeed) => {
      if (calendars.isPending || (calendars.isStale && calendars.isFetching) || !prefsSettled) {
        useCreateRegistry.getState().queuePendingCreate('calendar.newEvent', seed);
        return;
      }
      if (!canCreate) {
        showToast({
          id: 'calendar-no-writable',
          message: 'No writable calendar available',
          detail: 'Create a local calendar to add events.',
          tone: 'error',
          action: {
            label: 'Create calendar',
            run: () => openCalendar('new'),
          },
        });
        return;
      }
      if (pending) return;
      const normalizedSeed: CreateActionSeed = {
        ...(seed?.title?.trim() ? { title: seed.title.trim() } : {}),
        ...(seed?.description?.trim() ? { description: seed.description.trim() } : {}),
        ...(seed?.linkedEmail ? { linkedEmail: seed.linkedEmail } : {}),
        ...(seed?.start?.trim() ? { start: seed.start.trim() } : {}),
        ...(seed?.end?.trim() ? { end: seed.end.trim() } : {}),
        ...(seed?.allDay ? { allDay: true } : {}),
        ...(seed?.timezone?.trim() ? { timezone: seed.timezone.trim() } : {}),
        ...(seed?.url?.trim() ? { url: seed.url.trim() } : {}),
        ...(seed?.location?.trim() ? { location: seed.location.trim() } : {}),
        ...(!seed?.location?.trim() && seed?.locationSuggestion?.trim()
          ? { locationSuggestion: seed.locationSuggestion.trim() }
          : {}),
        ...(seed?.inferred ? { inferred: true } : {}),
      };
      const hasSeed = Boolean(
        normalizedSeed.title ||
        normalizedSeed.description ||
        normalizedSeed.linkedEmail ||
        normalizedSeed.start ||
        normalizedSeed.url ||
        normalizedSeed.location ||
        normalizedSeed.locationSuggestion,
      );
      if (hasSeed && hasCalendarDraftForUser(useCalendarEventDraft.getState().session, userID)) {
        setConfirmReplaceDraftSeed(normalizedSeed);
        return;
      }
      if (eventForm || calendarForm || openTaskRef) return;
      if (hasSeed) {
        openEvent('new', buildSeedEventTiming(normalizedSeed));
      } else if (narrow) {
        if (!draft) newOnPhone();
      } else {
        openDesktopNewEvent();
      }
    },
    newCalendar: (seed?: CreateActionSeed) => {
      if (pending) return;
      openCalendar('new', undefined, seed?.title?.trim() ?? '');
    },
  };
  useEffect(
    () =>
      registerCreateHandlers({
        'calendar.newEvent': (seed) => calendarCreateRef.current.newEvent(seed),
        'calendar.newCalendar': (seed) => calendarCreateRef.current.newCalendar(seed),
      }),
    [],
  );

  useLayoutEffect(() => {
    useCreateRegistry.getState().setPillarAvailability('calendar', {
      'calendar.newEvent': {
        disabled: (!calendars.isPending && !canCreate) || pending || (narrow && !!draft),
      },
      'calendar.newCalendar': { disabled: pending },
    });
  }, [calendars.isPending, canCreate, pending, narrow, draft]);
  useEffect(() => () => useCreateRegistry.getState().clearPillarAvailability('calendar'), []);

  const pendingCreate = useCreateRegistry((s) => s.pendingRequest);
  const calendarsSettled = calendars.isSuccess && !(calendars.isStale && calendars.isFetching);
  useEffect(() => {
    if (!pendingCreate || !calendarsSettled || !prefsSettled) return;
    if (pendingCreate.action === 'calendar.newEvent') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      calendarCreateRef.current.newEvent(pendingCreate.seed);
    } else if (pendingCreate.action === 'calendar.newCalendar') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      calendarCreateRef.current.newCalendar(pendingCreate.seed);
    }
  }, [pendingCreate, calendarsSettled, prefsSettled]);

  const onShortcut = useCallback(
    (action: ShortcutActionId) => {
      if (
        action === 'shell.focusFilter' &&
        (eventForm || calendarForm || openTaskRef || confirmReplaceDraftSeed)
      )
        return;
      if (!action.startsWith('calendar.')) {
        shellAction(action);
        return;
      }
      if (pending || eventForm || calendarForm || openTaskRef || confirmReplaceDraftSeed) return;
      switch (action) {
        case 'calendar.newEvent':
          if (canCreate) openDesktopNewEvent();
          break;
        case 'calendar.today':
          goToDate(todayForView(freshToday(), view));
          break;
        case 'calendar.previous':
          goToDate(stepDate(date, view, -1));
          break;
        case 'calendar.next':
          goToDate(stepDate(date, view, 1));
          break;
        case 'calendar.day':
          goToView('day');
          break;
        case 'calendar.week':
          goToView(narrow ? '3day' : 'week');
          break;
        case 'calendar.month':
          goToView('month');
          break;
        case 'calendar.agenda':
          goToView('agenda');
          break;
        case 'calendar.delete':
          deleteSelectedKey.current();
          break;
      }
    },
    [
      shellAction,
      pending,
      eventForm,
      calendarForm,
      openTaskRef,
      confirmReplaceDraftSeed,
      canCreate,
      openDesktopNewEvent,
      date,
      freshToday,
      goToDate,
      goToView,
      view,
      narrow,
    ],
  );
  useShortcuts(onShortcut, false, shortcuts);

  async function save(
    action: () => Promise<void>,
    scope: 'editor' | 'calendar' | 'preferences' | 'grid' | 'response' = 'editor',
  ) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      await action();
      retry.current = undefined;
      if (scope !== 'preferences') {
        await Promise.all([
          client.invalidateQueries({ queryKey: ['calendar', userID] }),
          ...(scope === 'response'
            ? [client.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] })]
            : []),
        ]);
      }
      if (scope === 'editor') {
        useCalendarEventDraft.getState().clear(userID);
        closeForms();
      }
    } catch (failure) {
      if (failure instanceof APIError && failure.status === 412) {
        await client.invalidateQueries({ queryKey: ['calendar', userID] });
      }
      setError(failure instanceof Error ? failure.message : 'Could not save. Try again.');
    } finally {
      setPending(false);
      busy.current = false;
    }
  }

  function retryKey(body: object) {
    const serialized = JSON.stringify(body);
    if (retry.current?.body !== serialized)
      retry.current = { body: serialized, key: newIdempotencyKey() };
    return retry.current.key;
  }

  const currentCalendar =
    calendarForm && calendarForm !== 'new'
      ? calendars.data?.find(({ id }) => id === calendarForm.id)
      : undefined;
  // Visibility changes share the Calendar ETag but do not change the fields
  // in this form. Concurrent edits to name or color require an explicit reload.
  const calendarFieldsChanged =
    currentCalendar &&
    calendarForm &&
    calendarForm !== 'new' &&
    (currentCalendar.name !== calendarForm.name ||
      currentCalendar.color !== calendarForm.color ||
      currentCalendar.dav_exposed !== calendarForm.dav_exposed);

  function submitCalendar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (calendarFieldsChanged) return;
    const data = new FormData(event.currentTarget);
    const color = data.get('color');
    const body = {
      name: String(data.get('name')).trim(),
      ...(typeof color === 'string' ? { color } : {}),
    };
    void save(async () => {
      if (!calendarForm || calendarForm === 'new') {
        requireData(
          await apiClient.POST('/api/v1/calendars', {
            body,
            params: { header: { 'Idempotency-Key': retryKey(body) } },
          }),
        );
      } else {
        requireData(
          await apiClient.PATCH('/api/v1/calendars/{id}', {
            body: { ...body, dav_exposed: data.has('dav_exposed') },
            params: {
              path: { id: calendarForm.id },
              header: { 'If-Match': currentCalendar?.etag ?? calendarForm.etag },
            },
          }),
        );
      }
    });
  }

  function setVisibility(calendar: Calendar, hidden: boolean) {
    void save(async () => {
      requireData(
        await apiClient.PATCH('/api/v1/calendars/{id}', {
          body: { hidden },
          params: { path: { id: calendar.id }, header: { 'If-Match': calendar.etag } },
        }),
      );
    }, 'calendar');
  }

  function setCalendarColor(calendar: Calendar, color: string) {
    if (color === calendar.color.toLowerCase()) return;
    void save(async () => {
      requireData(
        await apiClient.PATCH('/api/v1/calendars/{id}', {
          body: { color },
          params: { path: { id: calendar.id }, header: { 'If-Match': calendar.etag } },
        }),
      );
    }, 'calendar');
  }

  function setBirthdaysVisibility(visible: boolean) {
    if (!prefs) return;
    void save(async () => {
      await savePreferences(
        client,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          body: { calendar_birthdays_visible: visible },
          params: { header: { 'If-Match': prefs.etag } },
        }),
        'Preferences changed in another session. Try again.',
      );
    }, 'preferences');
  }

  function setTasksVisibility(visible: boolean) {
    if (!prefs) return;
    void save(async () => {
      await savePreferences(
        client,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          body: { calendar_tasks_visible: visible },
          params: { header: { 'If-Match': prefs.etag } },
        }),
        'Preferences changed in another session. Try again.',
      );
    }, 'preferences');
  }

  const trashQuery = useInfiniteQuery({
    queryKey: ['calendar', userID, 'trash'],
    enabled: Boolean(search.trash),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      requireData(
        await apiClient.GET('/api/v1/calendar/trash', {
          params: { query: { cursor: pageParam, limit: 50 } },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });

  const calendarTrashQuery = useInfiniteQuery({
    queryKey: ['calendar', userID, 'calendar-trash'],
    enabled: Boolean(search.trash),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      requireData(
        await apiClient.GET('/api/v1/calendar/trash/calendars', {
          params: { query: { cursor: pageParam, limit: 50 } },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });

  const trashItems = useMemo(
    () => trashQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [trashQuery.data],
  );
  const trashCalendars = useMemo(
    () => calendarTrashQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [calendarTrashQuery.data],
  );
  const trashRetentionDays =
    trashQuery.data?.pages[0]?.retention_days ??
    calendarTrashQuery.data?.pages[0]?.retention_days ??
    30;

  const {
    hasNextPage: trashHasNextPage,
    isFetching: trashIsFetching,
    isFetchingNextPage: trashIsFetchingNextPage,
    isFetchNextPageError: trashIsFetchNextPageError,
    fetchNextPage: fetchNextTrashPage,
  } = trashQuery;
  const {
    hasNextPage: calendarTrashHasNextPage,
    isFetching: calendarTrashIsFetching,
    isFetchingNextPage: calendarTrashIsFetchingNextPage,
    isFetchNextPageError: calendarTrashIsFetchNextPageError,
    fetchNextPage: fetchNextCalendarTrashPage,
  } = calendarTrashQuery;

  const trashPagedList = useMemo(
    () => ({
      hasNextPage: Boolean(trashHasNextPage || calendarTrashHasNextPage),
      isFetching: trashIsFetching || calendarTrashIsFetching,
      isFetchingNextPage: trashIsFetchingNextPage || calendarTrashIsFetchingNextPage,
      isFetchNextPageError: trashIsFetchNextPageError || calendarTrashIsFetchNextPageError,
      fetchNextPage: async () => {
        const jobs: Array<Promise<unknown>> = [];
        if (trashHasNextPage && !trashIsFetchingNextPage) {
          jobs.push(fetchNextTrashPage());
        }
        if (calendarTrashHasNextPage && !calendarTrashIsFetchingNextPage) {
          jobs.push(fetchNextCalendarTrashPage());
        }
        await Promise.all(jobs);
      },
    }),
    [
      trashHasNextPage,
      trashIsFetching,
      trashIsFetchingNextPage,
      trashIsFetchNextPageError,
      fetchNextTrashPage,
      calendarTrashHasNextPage,
      calendarTrashIsFetching,
      calendarTrashIsFetchingNextPage,
      calendarTrashIsFetchNextPageError,
      fetchNextCalendarTrashPage,
    ],
  );

  const loadTrashCalendarDetail = useCallback(
    async (id: string) =>
      requireData(
        await apiClient.GET('/api/v1/calendar/trash/calendars/{id}', {
          params: { path: { id } },
        }),
      ),
    [],
  );

  const deleteCalendarMutation = useMutation({
    mutationFn: async (calendar: Calendar) => {
      checkResponse(
        await apiClient.DELETE('/api/v1/calendars/{id}', {
          params: { path: { id: calendar.id }, header: { 'If-Match': calendar.etag } },
        }),
      );
    },
    onSuccess: async (_data, calendar) => {
      setDeleteCalendarConfirm(null);
      await Promise.all([
        client.invalidateQueries({ queryKey: ['calendar', userID] }),
        client.invalidateQueries({ queryKey: ['tasks', userID] }),
      ]);
      showToast({
        ...formatSingleTrashToast(calendar.name, 'calendar'),
        action: {
          label: 'Undo',
          run: () => {
            void (async () => {
              try {
                requireData(
                  await apiClient.POST('/api/v1/calendar/trash/calendars/{id}/restore', {
                    params: { path: { id: calendar.id } },
                  }),
                );
                await Promise.all([
                  client.invalidateQueries({ queryKey: ['calendar', userID] }),
                  client.invalidateQueries({ queryKey: ['preferences', userID] }),
                  client.invalidateQueries({ queryKey: ['tasks', userID] }),
                ]);
              } catch (failure) {
                showToast({
                  tone: 'error',
                  message: `Could not restore ${calendar.name}`,
                  detail: failure instanceof Error ? failure.message : undefined,
                });
              }
            })();
          },
        },
      });
    },
  });

  const restoreCalendarTrashMutation = useMutation({
    mutationFn: async ({ calendarID }: { calendarID: string; name?: string }) =>
      requireData(
        await apiClient.POST('/api/v1/calendar/trash/calendars/{id}/restore', {
          params: { path: { id: calendarID } },
        }),
      ),
    onSuccess: async (data) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['calendar', userID] }),
        client.invalidateQueries({ queryKey: ['preferences', userID] }),
        client.invalidateQueries({ queryKey: ['tasks', userID] }),
      ]);
      showToast({ message: `Restored "${data.calendar.name}"` });
    },
    onError: (failure) => {
      showToast({
        message: 'Could not restore the calendar',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });

  const permanentDeleteCalendarTrashMutation = useMutation({
    mutationFn: async (calendarID: string) => {
      checkResponse(
        await apiClient.DELETE('/api/v1/calendar/trash/calendars/{id}', {
          params: { path: { id: calendarID } },
        }),
      );
    },
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['calendar', userID, 'calendar-trash'] }),
        client.invalidateQueries({ queryKey: ['calendar', userID, 'trash'] }),
        client.invalidateQueries({ queryKey: ['calendar', userID, 'search'] }),
      ]);
      showToast({ message: 'Calendar permanently deleted' });
    },
    onError: (failure) => {
      showToast({
        message: 'Could not delete the calendar permanently',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });

  const restoreTrashMutation = useMutation({
    mutationFn: async ({ eventID }: { eventID: string; fromUndo?: boolean }) =>
      requireData(
        await apiClient.POST('/api/v1/calendar/trash/{id}/restore', {
          params: { path: { id: eventID } },
        }),
      ),
    onSuccess: async (restored, variables) => {
      retry.current = undefined;
      await Promise.all([
        client.invalidateQueries({ queryKey: ['calendar', userID] }),
        client.invalidateQueries({ queryKey: ['tasks', userID] }),
        client.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
      ]);
      presentCalendarRestoreOutcome({
        restored,
        fromUndo: variables.fromUndo,
        timezone: clock.zone,
        respondToRestored: async (target, status, scope, recurrenceID, idempotencyKey) => {
          await respondToRestoredCalendarEvent({
            queryClient: client,
            userID,
            restored: target,
            status,
            scope,
            recurrenceID,
            idempotencyKey,
            onResponded: (updated) => {
              retry.current = undefined;
              eventResponded(updated);
            },
          });
        },
      });
    },
    onError: (failure) => {
      showToast({
        message: 'Could not restore the event',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });

  const permanentDeleteTrashMutation = useMutation(
    createPermanentDeleteCalendarEventMutationOptions(client, userID),
  );

  const emptyTrashMutation = useMutation(createEmptyCalendarTrashMutationOptions(client, userID));

  function eventDeclined({
    id,
    title,
    scope,
    trashID,
  }: {
    id: string;
    title: string;
    scope?: EventResponseScope;
    trashID?: string;
  }) {
    retry.current = undefined;
    dismissCalendarRestoreToasts(id);
    const activeDraft = useCalendarEventDraft.getState().session;
    if (
      activeDraft?.userID === userID &&
      activeDraft.selection !== 'new' &&
      activeDraft.selection.id === id
    ) {
      useCalendarEventDraft.getState().clear(userID);
    }
    setSelected(undefined);
    selectedEvent.current = undefined;
    closeForms();
    client.removeQueries({ queryKey: ['calendar', userID, 'event', id] });
    void Promise.all([
      client.invalidateQueries({ queryKey: ['tasks', userID] }),
      client.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
    ]);

    const trashCopy =
      scope === 'series' ? formatSeriesTrashToast(title) : formatSingleTrashToast(title, 'event');
    showToast({
      ...trashCopy,
      ...(trashID
        ? {
            action: {
              label: 'Undo',
              run: () => {
                void restoreTrashMutation
                  .mutateAsync({ eventID: trashID, fromUndo: true })
                  .catch(() => {});
              },
            },
          }
        : {}),
    });
  }

  // Server-confirmed decline-on-delete: runs inside EventDialog's save() wrapper
  // so 412 / SMTP / network errors keep the decline dialog and typed note open.
  async function deleteDeclineEvent(item: PendingDelete) {
    const isPartialScope = item.scope === 'occurrence' || item.scope === 'following';
    const settleAfterDelete = async () => {
      client.removeQueries({ queryKey: ['calendar', userID, 'event', item.id] });
      await Promise.all([
        client.invalidateQueries({ queryKey: ['calendar', userID] }),
        client.invalidateQueries({ queryKey: ['tasks', userID] }),
        client.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
      ]).catch(() => {});
    };
    let trashID = isPartialScope ? '' : item.id;
    const headerTrashID = await sendCalendarDeleteImmediate(item, settleAfterDelete);
    if (headerTrashID) {
      trashID = headerTrashID;
    }
    retry.current = undefined;
    dismissCalendarRestoreToasts(item.id);
    const activeDraft = useCalendarEventDraft.getState().session;
    if (
      activeDraft?.userID === userID &&
      activeDraft.selection !== 'new' &&
      activeDraft.selection.id === item.id
    ) {
      useCalendarEventDraft.getState().clear(userID);
    }
    setSelected(undefined);
    selectedEvent.current = undefined;
    closeForms();

    const deletedTasks = item.followingTasksAction === 'delete';
    const trashCopy =
      item.scope === 'series'
        ? formatSeriesTrashToast(item.title)
        : formatSingleTrashToast(item.title, 'event');
    showToast({
      ...trashCopy,
      detail: deletedTasks
        ? 'Linked tasks stay in Tasks Trash; Undo restores only the event.'
        : undefined,
      ...(trashID
        ? {
            action: {
              label: 'Undo',
              run: () => {
                void restoreTrashMutation
                  .mutateAsync({ eventID: trashID, fromUndo: true })
                  .catch(() => {});
              },
            },
          }
        : {}),
    });
  }

  // Standalone events, entire recurring series, single occurrences, and
  // following-occurrence tails all move immediately to Calendar Trash with an
  // Undo toast backed by Restore (using X-Outpost-Trash-Id for partial deletes).
  // Deletes that send guest cancellation emails hold for the 5s Undo window so
  // Undo prevents sending cancellation emails.
  function deleteEvent(item: PendingDelete) {
    dismissCalendarRestoreToasts(item.id);
    const activeDraft = useCalendarEventDraft.getState().session;
    if (
      activeDraft?.userID === userID &&
      activeDraft.selection !== 'new' &&
      activeDraft.selection.id === item.id
    ) {
      useCalendarEventDraft.getState().clear(userID);
    }
    setSelected(undefined);
    selectedEvent.current = undefined;
    closeForms();

    const sendsCancellations = Boolean(item.sendFrom && item.sendTo?.length);
    if (sendsCancellations) {
      deleteWithUndo(item, async () => {
        retry.current = undefined;
        client.removeQueries({ queryKey: ['calendar', userID, 'event', item.id] });
        await Promise.all([
          client.invalidateQueries({ queryKey: ['calendar', userID] }),
          client.invalidateQueries({ queryKey: ['tasks', userID] }),
          client.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
        ]);
      });
      return;
    }

    const isPartialScope = item.scope === 'occurrence' || item.scope === 'following';
    const settleAfterDelete = async () => {
      client.removeQueries({ queryKey: ['calendar', userID, 'event', item.id] });
      await Promise.all([
        client.invalidateQueries({ queryKey: ['calendar', userID] }),
        client.invalidateQueries({ queryKey: ['tasks', userID] }),
        client.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
      ]).catch(() => {});
    };
    void (async () => {
      let trashID = isPartialScope ? '' : item.id;
      try {
        const headerTrashID = await sendCalendarDeleteImmediate(item, settleAfterDelete);
        if (headerTrashID) {
          trashID = headerTrashID;
        }
        retry.current = undefined;
      } catch (failure) {
        showToast({
          message: 'Could not delete the event',
          detail: failure instanceof Error ? failure.message : undefined,
          tone: 'error',
        });
        return;
      }
      if (isPartialScope && !trashID) {
        showToast({
          message: item.scope === 'following' ? 'Following events deleted' : 'Event deleted',
          detail: 'This recurrence rule could not be saved to Trash.',
        });
        return;
      }
      const deletedTasks = item.followingTasksAction === 'delete';
      const trashCopy =
        item.scope === 'series'
          ? formatSeriesTrashToast(item.title)
          : formatSingleTrashToast(item.title, 'event');
      showToast({
        ...trashCopy,
        detail: deletedTasks
          ? 'Linked tasks stay in Tasks Trash; Undo restores only the event.'
          : undefined,
        ...(trashID
          ? {
              action: {
                label: 'Undo',
                run: () => {
                  void restoreTrashMutation
                    .mutateAsync({ eventID: trashID, fromUndo: true })
                    .catch(() => {});
                },
              },
            }
          : {}),
      });
    })();
  }

  // Deletes the selected event, or the occurrence of it that has focus, only
  // while it shows in the current period.
  function deleteSelected(occurrence?: string) {
    const opened = selectedEvent.current;
    if (
      !opened ||
      !(selected === opened.id || selected?.startsWith(opened.id + '/')) ||
      busy.current ||
      eventForm ||
      calendarForm ||
      openTaskRef
    )
      return;
    const recurrenceID = occurrence ?? opened.recurrence_id;
    const event = scheduled.find(
      (item): item is ScheduledEvent =>
        isScheduledEvent(item) &&
        item.event.id === opened.id &&
        item.event.recurrence_id === recurrenceID,
    )?.event;
    if (!event) return;
    if (
      !calendars.data?.some((calendar) => calendar.id === event.calendar_id && !calendar.read_only)
    )
      return;
    openEvent(event, { remove: true });
  }

  const deleteSelectedKey = useRef(deleteSelected);
  deleteSelectedKey.current = deleteSelected;
  // Backspace deletes too while the selected event has focus, as on keyboards
  // with no Delete key.
  useEffect(() => {
    const onKey = (key: KeyboardEvent) => {
      if (
        key.key !== 'Backspace' ||
        key.defaultPrevented ||
        key.altKey ||
        key.ctrlKey ||
        key.metaKey ||
        key.shiftKey
      )
        return;
      const card =
        key.target instanceof Element
          ? key.target.closest<HTMLElement>('.calendar-event[data-selected]')
          : null;
      if (!card) return;
      key.preventDefault();
      deleteSelectedKey.current(card.dataset.occurrence);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function eventSaved(saved: components['schemas']['CalendarEventDocument']) {
    const day = clock.project(saved.start).slice(0, 10);
    if (!days.includes(day)) savedDay.current = day;
  }

  function eventResponded(updated: components['schemas']['CalendarEventDocument']) {
    dismissCalendarRestoreToasts(updated.id);
    setEventForm((current) => {
      if (!current || current.selection === 'new' || current.selection.id !== updated.id)
        return current;
      return {
        ...current,
        selection: {
          ...current.selection,
          etag: updated.etag,
          participation: updated.participation ?? current.selection.participation,
          has_guests: updated.has_guests ?? current.selection.has_guests,
        },
      };
    });
    if (selectedEvent.current?.id === updated.id) {
      selectedEvent.current = {
        ...selectedEvent.current,
        etag: updated.etag,
        participation: updated.participation ?? selectedEvent.current.participation,
        has_guests: updated.has_guests ?? selectedEvent.current.has_guests,
      };
    }
  }

  function moveEventToCalendar(event: Event, calendarID: string) {
    if (
      busy.current ||
      !calendars.data?.some((calendar) => calendar.id === event.calendar_id && !calendar.read_only)
    )
      return;
    void save(async () => {
      const moved = await patchCalendarEvent(
        event,
        { calendar_id: calendarID },
        event.recurring ? { scope: 'series' } : {},
      );
      if (!event.recurring) eventSaved(moved);
    }, 'grid');
  }

  function changeGridTime({ event }: ScheduledEvent, timeChange: GridTimeChange) {
    if (
      eventForm ||
      openTaskRef ||
      !calendars.data?.some((calendar) => calendar.id === event.calendar_id && !calendar.read_only)
    )
      return;
    if (event.recurring) {
      if (busy.current) return;
      openEvent(event, { timeChange });
      return;
    }
    const cachedDoc = client.getQueryData<components['schemas']['CalendarEventDocument']>([
      'calendar',
      userID,
      'event',
      event.id,
    ]);
    if (canOptimisticallyChangeGridTime(event, cachedDoc)) {
      void executeOptimisticGridTimeChange({
        queryClient: client,
        userID,
        event,
        timeChange,
        viewZone: clock.zone,
      });
      return;
    }
    // Non-solo events (external guests / received invitations) stay strictly server-confirmed.
    if (busy.current) return;
    let undo: (() => void) | undefined;
    void save(async () => {
      const before = await getCalendarEvent(event.id);
      const changed = await changeEventTiming(event, before, timeChange, clock.zone);
      // Undo puts the old times back on the same event.
      // An event that had no end of its own gets none back.
      const body =
        timeChange.kind === 'resize'
          ? { end: before.wall_end ?? '' }
          : { start: before.wall_start, ...(before.wall_end ? { end: before.wall_end } : {}) };
      undo = () =>
        void save(async () => {
          await patchCalendarEvent(changed, body);
        }, 'grid');
    }, 'grid').then(() => {
      // Offered once the Calendar has reloaded, so Undo never finds it still saving.
      if (undo)
        showToast({
          message: timeChange.kind === 'resize' ? 'Event resized' : 'Event moved',
          action: { label: 'Undo', run: undo },
        });
    });
  }

  const scheduled = useMemo(
    () =>
      scheduleEvents(
        (events.data?.items ?? []).filter((item) => !deletePending(deletes, item)),
        calendars.data ?? [],
        clock.project,
        showBirthdays ? birthdays.data : undefined,
        showTasks ? calendarTasks.data : undefined,
        today,
      ),
    [
      events.data,
      calendars.data,
      clock,
      showBirthdays,
      birthdays.data,
      showTasks,
      calendarTasks.data,
      today,
      deletes,
    ],
  );
  const visibleCalendarTasks = useMemo(
    () => scheduled.filter(isScheduledTask).map((item) => item.task),
    [scheduled],
  );
  const timeZones = useMemo(
    () => calendarTimeZones(browserZone, clock.zone, prefs?.calendar_timezone),
    [browserZone, clock.zone, prefs?.calendar_timezone],
  );
  const schedule = {
    userID,
    days,
    events: scheduled,
    today,
    format,
    busy: pending,
    onEvent: openEvent,
    onTask: openTask,
    onToggleTask: handleToggleTask,
    onSnoozeTask: handleSnoozeTask,
    pendingTaskIDs,
    selected,
  };
  // A new event takes focus once it shows, so the grid scrolls to where it landed.
  useEffect(() => {
    if (!focusSelected.current || !selected || pending) return;
    // Cards stay disabled while the save finishes, and a disabled card takes no focus.
    const card = document.querySelector<HTMLElement>('.calendar-event[data-selected]');
    if (!card) return;
    focusSelected.current = false;
    card.focus();
  }, [selected, scheduled, pending]);
  const onDay = (day: string) => goToView('day', day);
  // On a phone, a tapped month day brings its event list below the grid into view.
  const monthAgenda = useRef<HTMLElement>(null);
  const revealMonthDay = useRef(false);
  const pickMonthDay = (day: string) => {
    revealMonthDay.current = true;
    goToDate(day);
  };
  useEffect(() => {
    if (!revealMonthDay.current || !monthAgenda.current) return;
    revealMonthDay.current = false;
    monthAgenda.current.scrollIntoView({
      block: 'nearest',
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  }, [date]);

  const swipe = useRef<
    { pointerId: number; x: number; y: number; inMonthAgenda: boolean } | undefined
  >(undefined);
  const suppressSwipeClick = useRef(false);
  const swipeBlocked = () =>
    pending ||
    !!draft ||
    formOpen ||
    !!deleteCalendarConfirm ||
    !!confirmReplaceDraftSeed ||
    !!snoozeDialogTask ||
    calendarsSheet ||
    !!search.trash ||
    hasOpenOverlayInDOM();
  const swipeHandlers = {
    // Capture phase runs before Base UI's ContextMenu.Trigger or child controls stop pointerdown propagation.
    onPointerDownCapture(event: ReactPointerEvent<HTMLElement>) {
      suppressSwipeClick.current = false;
      if (event.pointerType === 'mouse') return;
      if (!event.isPrimary || (swipe.current && swipe.current.pointerId !== event.pointerId)) {
        swipe.current = undefined;
        return;
      }
      if (
        swipeBlocked() ||
        swipeIgnored(event.target) ||
        isHorizontallyScrollableTarget(event.target, event.currentTarget) ||
        isTouchInViewportEdgeBezel(event.clientX, window.innerWidth)
      ) {
        swipe.current = undefined;
        return;
      }
      swipe.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        inMonthAgenda: isMonthAgendaTarget(event.target),
      };
    },
    onPointerUpCapture(event: ReactPointerEvent<HTMLElement>) {
      if (event.pointerType === 'mouse') return;
      const from = swipe.current;
      if (!from || event.pointerId !== from.pointerId) return;
      swipe.current = undefined;
      if (swipeBlocked()) return;
      const nextDate = resolveCalendarSwipeDate({
        date,
        view,
        dx: event.clientX - from.x,
        dy: event.clientY - from.y,
        inMonthAgenda: from.inMonthAgenda,
        startX: from.x,
        viewportWidth: window.innerWidth,
        minDistance: swipeDistance,
      });
      if (nextDate) {
        suppressSwipeClick.current = true;
        window.requestAnimationFrame(() => {
          suppressSwipeClick.current = false;
        });
        goToDate(nextDate);
      }
    },
    onPointerCancelCapture(event: ReactPointerEvent<HTMLElement>) {
      if (swipe.current?.pointerId === event.pointerId) swipe.current = undefined;
    },
    onClickCapture(event: ReactMouseEvent<HTMLElement>) {
      if (!suppressSwipeClick.current) return;
      suppressSwipeClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };

  // A picked search result moves the grid to its date and highlights it
  // there. Focus stays in the results, so the next match is one key away.
  const revealSelected = useRef(false);
  const [searchSide, setSearchSide] = useState<'start' | 'end'>('end');
  function pickResult(hit: CalendarSearchHit) {
    if (hit.trashed) {
      setSelected(undefined);
      selectedEvent.current = undefined;
      setDraft(undefined);
      setExpandedTrashCalendar((prev) =>
        hit.calendar_trash_id ? { id: hit.calendar_trash_id, seq: (prev?.seq ?? 0) + 1 } : null,
      );
      onNavigate({ view: search.view, date: search.date, trash: true });
      return;
    }
    setSelected(hitKey(hit));
    selectedEvent.current = undefined;
    revealSelected.current = true;
    setDraft(undefined);
    onNavigate({ view: search.view, date: clock.project(hit.start).slice(0, 10), q: search.q });
  }
  useEffect(() => {
    if (!revealSelected.current || !selected) return;
    const card = document.querySelector<HTMLElement>('.calendar-event[data-selected]');
    if (!card) return;
    revealSelected.current = false;
    card.scrollIntoView({ block: 'center', inline: 'nearest' });
    document.getElementById('calendar-search-results')?.style.removeProperty('max-block-size');
    setSearchSide((side) => searchPanelSide(card, side));
    // A short pulse draws the eye to it.
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      card.animate(
        [
          { boxShadow: '0 0 0 0 color-mix(in oklab, var(--accent) 60%, transparent)' },
          { boxShadow: '0 0 0 10px color-mix(in oklab, var(--accent) 0%, transparent)' },
        ],
        { duration: 700, iterations: 2, easing: 'ease-out' },
      );
    // The Delete key then works on it as on a clicked event.
    selectedEvent.current = scheduled.find(
      (item): item is ScheduledEvent =>
        isScheduledEvent(item) &&
        (item.event.recurrence_id
          ? item.event.id + '/' + item.event.recurrence_id
          : item.event.id) === selected,
    )?.event;
  }, [selected, scheduled]);

  // As dates are shown or results load, the panel stays where it is.
  useEffect(() => {
    if (!searchOpen) return;
    const panel = document.getElementById('calendar-search-results');
    if (!panel) return;
    fitSearchPanel();
    const observer = new ResizeObserver(fitSearchPanel);
    for (const child of panel.children) observer.observe(child);
    const list = new MutationObserver(() => {
      for (const child of panel.children) observer.observe(child);
      fitSearchPanel();
    });
    list.observe(panel, { childList: true });
    // After it slides to the other side.
    panel.addEventListener('transitionend', fitSearchPanel);
    return () => {
      observer.disconnect();
      list.disconnect();
      panel.removeEventListener('transitionend', fitSearchPanel);
    };
  }, [searchOpen, searchSide, selected]);

  // A menu item that opens a form leaves focus in that form, not on the menu's button.
  const formFromMenu = useRef(false);
  const opensForm = (open: () => void) => {
    formFromMenu.current = true;
    open();
  };
  const menuFocus = () => {
    const toTrigger = !formFromMenu.current;
    formFromMenu.current = false;
    return toTrigger;
  };

  // Read-only calendars from subscriptions, not from a two-way account.
  const subscribed = useMemo(
    () =>
      calendars.data?.filter(
        (calendar) =>
          !!calendar.sync_connection_id &&
          !subscriptions.data?.some(
            ({ id, kind }) => id === calendar.sync_connection_id && accountKinds.includes(kind),
          ),
      ) ?? [],
    [calendars.data, subscriptions.data],
  );
  const subscriptionsAttention = useMemo(() => {
    const ids = new Set(subscribed.map((calendar) => calendar.sync_connection_id).filter(Boolean));
    return subscriptionsAttentionTarget(
      (subscriptions.data ?? []).filter((connection) => ids.has(connection.id)),
    );
  }, [subscribed, subscriptions.data]);

  // Shared menu items for both each sidebar Calendar's ⋯ button and right-click ContextMenu.
  function renderCalendarMenuItems(calendar: Calendar) {
    const color = calendar.color.toLowerCase();
    const isLocalWritable = !calendar.sync_connection_id && !calendar.read_only;
    return (
      <>
        <MenuItem
          className="menu-item"
          disabled={pending}
          onClick={() =>
            opensForm(() =>
              openCalendar(
                calendar,
                document.querySelector<HTMLElement>(
                  `.calendar-row-menu[data-calendar="${CSS.escape(calendar.id)}"]`,
                ),
              ),
            )
          }
        >
          Edit calendar
        </MenuItem>
        <MenuLinkItem
          className="menu-item"
          href={`/api/v1/calendars/${calendar.id}/export`}
          download
        >
          Export events
        </MenuLinkItem>
        <MenuSeparator className="menu-separator" />
        <div aria-hidden="true" className="calendar-menu-label">
          Color
        </div>
        <MenuRadioGroup
          className="calendar-menu-colors"
          value={color}
          onValueChange={(value) => setCalendarColor(calendar, value as string)}
          aria-label="Color"
        >
          {calendarPalette.map((swatch) => (
            <MenuRadioItem
              key={swatch.color}
              value={swatch.color}
              className="calendar-menu-color"
              closeOnClick
              aria-label={swatch.name}
              title={swatch.name}
              style={calendarColor(swatch.color)}
            >
              <MenuRadioIndicator>
                <Check size={14} strokeWidth={3} aria-hidden="true" />
              </MenuRadioIndicator>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {isLocalWritable && (
          <>
            <MenuSeparator className="menu-separator" />
            <MenuItem
              className="menu-item"
              data-tone="danger"
              disabled={pending || deleteCalendarMutation.isPending}
              onClick={() =>
                opensForm(() => {
                  setCalendarsSheet(false);
                  deleteCalendarMutation.reset();
                  setDeleteCalendarConfirm(calendar);
                })
              }
            >
              Move to Trash…
            </MenuItem>
          </>
        )}
      </>
    );
  }

  // A calendar in the sidebar: shown or hidden, with its colour and name.
  // Everything else about it sits in a menu that shows on hover, focus, or right-click.
  function calendarRow(calendar: Calendar) {
    const readOnlyID = calendar.read_only ? `calendar-readonly-${calendar.id}` : undefined;
    return (
      <div className="calendar-collection-row" key={calendar.id} data-calendar-row={calendar.id}>
        <label>
          <input
            type="checkbox"
            aria-label={'Show ' + calendar.name}
            aria-describedby={readOnlyID}
            checked={!calendar.hidden}
            disabled={pending}
            onChange={(event) => setVisibility(calendar, !event.currentTarget.checked)}
          />
          <span
            className="calendar-swatch"
            style={calendarColor(calendar.color)}
            aria-hidden="true"
          />
          <span>{calendar.name}</span>
        </label>
        <span className="calendar-row-end">
          {calendar.read_only && <ReadOnlyLock id={readOnlyID} />}
          <Menu
            side={narrow ? 'bottom' : 'right'}
            align={narrow ? 'end' : 'start'}
            finalFocus={menuFocus}
            trigger={
              <MenuTrigger
                render={
                  <IconButton
                    icon={Ellipsis}
                    label={'Options for ' + calendar.name}
                    className="calendar-row-menu"
                    data-calendar={calendar.id}
                    disabled={pending}
                  />
                }
              />
            }
          >
            {renderCalendarMenuItems(calendar)}
          </Menu>
        </span>
      </div>
    );
  }

  // The mini month and the calendar lists: the sidebar on a desktop, a sheet
  // from the month button on a phone.
  const settingsLink = (
    <SidebarSettingsLink
      to="/settings/calendar"
      label="Calendar settings"
      testID="calendar-settings-link"
    />
  );
  const sidebar = (
    <>
      <MiniMonth
        {...{ date, today, weekStart }}
        onDate={(day) => {
          setCalendarsSheet(false);
          goToDate(day);
        }}
      />
      <ContextMenu<Calendar>
        triggerClassName="calendar-sidebar-context"
        disabled={pending}
        markTarget
        ignoreTouchEvents
        label={(state) => (state ? 'Options for ' + state.target.name : 'Calendar options')}
        resolveTarget={(event) => {
          const el =
            event.target instanceof Element
              ? event.target
              : event.target instanceof Node
                ? event.target.parentElement
                : null;
          const row =
            el?.closest<HTMLElement>('.calendar-collection-row[data-calendar-row]') ?? null;
          const id = row?.dataset.calendarRow;
          if (!row || !id) return null;
          const calendar = calendars.data?.find((item) => item.id === id);
          return calendar ? { id, element: row, target: calendar } : null;
        }}
        finalFocus={(state) => {
          if (formFromMenu.current) {
            formFromMenu.current = false;
            return false;
          }
          const checkbox = state?.element.querySelector<HTMLElement>('input[type="checkbox"]');
          return checkbox?.isConnected ? checkbox : true;
        }}
        renderMenu={(state) => renderCalendarMenuItems(state.target)}
      >
        <div className="calendar-collection">
          <div className="calendar-sidebar-heading">
            <h2>Local calendars</h2>
            <IconButton
              icon={Plus}
              label="New calendar"
              disabled={pending}
              onClick={() => openCalendar('new')}
            />
          </div>
          {calendars.data?.filter((calendar) => !calendar.sync_connection_id).map(calendarRow)}
        </div>
        {subscriptions.data
          ?.filter(({ kind }) => accountKinds.includes(kind))
          .map((account) => {
            const synced =
              calendars.data?.filter((calendar) => calendar.sync_connection_id === account.id) ??
              [];
            if (synced.length === 0) return null;
            const needsAttention = syncConnectionNeedsAttention(account);
            return (
              <div className="calendar-collection" key={account.id}>
                <div className="calendar-sidebar-heading">
                  <h2>{account.name}</h2>
                  {needsAttention && (
                    <Tip label={syncAttentionReason(account)}>
                      <Link
                        to="/settings/calendar-contacts/$connectionId"
                        params={{ connectionId: account.id }}
                        className="ui-icon-button calendar-sync-warning"
                        aria-label={'Sync needs attention for ' + account.name}
                        onClick={() => setCalendarsSheet(false)}
                      >
                        <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                      </Link>
                    </Tip>
                  )}
                </div>
                {synced.map(calendarRow)}
              </div>
            );
          })}
        {subscribed.length > 0 && (
          <div className="calendar-collection">
            <div className="calendar-sidebar-heading">
              <h2>Subscriptions</h2>
              {subscriptionsAttention && (
                <Tip label={subscriptionsAttention.tooltip}>
                  {subscriptionsAttention.connectionID ? (
                    <Link
                      to="/settings/calendar-contacts/$connectionId"
                      params={{ connectionId: subscriptionsAttention.connectionID }}
                      className="ui-icon-button calendar-sync-warning"
                      aria-label={subscriptionsAttention.label}
                      onClick={() => setCalendarsSheet(false)}
                    >
                      <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                    </Link>
                  ) : (
                    <Link
                      to="/settings/calendar-contacts"
                      className="ui-icon-button calendar-sync-warning"
                      aria-label={subscriptionsAttention.label}
                      onClick={() => setCalendarsSheet(false)}
                    >
                      <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                    </Link>
                  )}
                </Tip>
              )}
            </div>
            {subscribed.map(calendarRow)}
          </div>
        )}
      </ContextMenu>
      {(birthdaysEnabled || tasksEnabled) && (
        <div className="calendar-collection" data-testid="calendar-from-apps">
          <div className="calendar-sidebar-heading">
            <h2>From apps</h2>
          </div>
          {birthdaysEnabled && (
            <div className="calendar-collection-row">
              <label>
                <input
                  type="checkbox"
                  aria-label="Show Birthdays"
                  aria-describedby="birthdays-access"
                  checked={showBirthdays}
                  disabled={!prefs || pending}
                  onChange={(event) => setBirthdaysVisibility(event.currentTarget.checked)}
                />
                <span
                  className="calendar-swatch"
                  style={calendarColor(birthdaysCalendar.color)}
                  aria-hidden="true"
                />
                <span>{birthdaysCalendar.name}</span>
              </label>
              <ReadOnlyLock id="birthdays-access" />
            </div>
          )}
          {tasksEnabled && (
            <div className="calendar-collection-row">
              <label>
                <input
                  type="checkbox"
                  aria-label="Show Tasks"
                  aria-describedby="tasks-access"
                  checked={showTasks}
                  disabled={!prefs || pending}
                  onChange={(event) => setTasksVisibility(event.currentTarget.checked)}
                />
                <span
                  className="calendar-swatch"
                  style={calendarColor(tasksCalendar.color)}
                  aria-hidden="true"
                />
                <span>{tasksCalendar.name}</span>
              </label>
              <ReadOnlyLock id="tasks-access" />
            </div>
          )}
        </div>
      )}
      {preferencesError && <p role="alert">Could not load Calendar preferences.</p>}
      <div className="calendar-trash-nav">
        <button
          type="button"
          className="calendar-trash-nav-btn"
          data-testid="calendar-trash-nav"
          aria-pressed={Boolean(search.trash)}
          disabled={pending}
          onClick={() => {
            setCalendarsSheet(false);
            if (search.trash) {
              exitTrash();
            } else {
              onNavigate({ view: search.view, date: search.date, trash: true });
            }
          }}
        >
          <Trash2 size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>Trash</span>
        </button>
      </div>
    </>
  );

  const bar = narrow ? (
    <div className="pillar-bar-context calendar-toolbar calendar-phone-toolbar">
      <h2
        id="calendar-view-heading"
        className="sr-only"
        aria-label={
          search.trash
            ? 'Calendar Trash'
            : periodTitle(date, view, days, dateFormat) + ', ' + viewNames[view]
        }
      >
        {search.trash ? 'Trash' : periodTitle(date, view, days, dateFormat)}
      </h2>
      <button
        type="button"
        className="calendar-month-button"
        ref={monthButton}
        aria-haspopup="dialog"
        aria-label={
          search.trash
            ? 'Trash, show calendars'
            : formatDate(date, { month: 'long', year: 'numeric' }, dateFormat) +
              ', show month and calendars'
        }
        onClick={() => setCalendarsSheet(true)}
      >
        {search.trash ? 'Trash' : formatDate(date, { month: 'short', year: 'numeric' }, dateFormat)}
        <ChevronDown size={16} strokeWidth={1.5} aria-hidden="true" />
      </button>
      {!search.trash && (
        <div className="calendar-period" role="group" aria-label="Calendar period">
          <IconButton
            icon={ChevronLeft}
            label="Previous period"
            onClick={() => goToDate(stepDate(date, view, -1))}
          />
          <Tip side="bottom" label="Today" shortcut={shortcutBinding('calendar.today', shortcuts)}>
            <button
              type="button"
              className="secondary-button"
              onClick={() => goToDate(todayForView(freshToday(), view))}
            >
              Today
            </button>
          </Tip>
          <IconButton
            icon={ChevronRight}
            label="Next period"
            onClick={() => goToDate(stepDate(date, view, 1))}
          />
        </div>
      )}
      <Menu
        side="bottom"
        align="end"
        trigger={
          <MenuTrigger
            className="secondary-button calendar-view-menu"
            aria-label={'View: ' + viewNames[view]}
          >
            {viewNames[view]}
            <ChevronDown size={16} strokeWidth={1.5} aria-hidden="true" />
          </MenuTrigger>
        }
      >
        <MenuRadioGroup
          value={search.trash ? '' : view}
          onValueChange={(next) => selectViewTab(next as CalendarView)}
          aria-label="Calendar view"
        >
          {phoneViews.map((option) => (
            <MenuRadioItem key={option} value={option} className="menu-item" closeOnClick>
              <span className="menu-check">
                <MenuRadioIndicator>
                  <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                </MenuRadioIndicator>
              </span>
              {viewNames[option]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </Menu>
    </div>
  ) : (
    <div className="pillar-bar-context calendar-toolbar">
      <span className="heading-divider" aria-hidden="true" />
      <div className="calendar-title">
        <h2
          id="calendar-view-heading"
          aria-label={
            search.trash
              ? 'Calendar Trash'
              : periodTitle(date, view, days, dateFormat) + ', ' + viewNames[view]
          }
        >
          {search.trash ? 'Trash' : periodTitle(date, view, days, dateFormat)}
        </h2>
        {/* Times follow the browser's zone unless the User chose another. */}
        {!search.trash && clock.zone !== browserZone && (
          <span className="calendar-zone-badge" title={zoneLabel(clock.zone)}>
            <span className="sr-only">Times in {zoneLabel(clock.zone)}: </span>
            <span aria-hidden="true">{zoneAbbreviation(clock.zone)}</span>
          </span>
        )}
      </div>
      {!search.trash && (
        <div className="calendar-period" role="group" aria-label="Calendar period">
          <IconButton
            icon={ChevronLeft}
            label="Previous period"
            shortcut={shortcutBinding('calendar.previous', shortcuts)}
            onClick={() => goToDate(stepDate(date, view, -1))}
          />
          <Tip side="bottom" label="Today" shortcut={shortcutBinding('calendar.today', shortcuts)}>
            <button
              type="button"
              className="secondary-button"
              onClick={() => goToDate(todayForView(freshToday(), view))}
            >
              Today
            </button>
          </Tip>
          <IconButton
            icon={ChevronRight}
            label="Next period"
            shortcut={shortcutBinding('calendar.next', shortcuts)}
            onClick={() => goToDate(stepDate(date, view, 1))}
          />
        </div>
      )}
      <PillarViewSwitcher
        label="Calendar view"
        mode="text"
        className="calendar-view-switcher"
        value={search.trash ? undefined : view}
        allowReselect
        onChange={(next) => selectViewTab(next)}
        options={desktopViews.map((option) => ({
          id: option,
          label: viewNames[option],
          shortcut: viewShortcuts[option]
            ? shortcutBinding(viewShortcuts[option], shortcuts)
            : undefined,
        }))}
      />
      <Menu
        side="bottom"
        align="end"
        trigger={
          <MenuTrigger
            className="secondary-button calendar-view-menu calendar-view-dropdown"
            aria-label={'View: ' + viewNames[view]}
          >
            {viewNames[view]}
            <ChevronDown size={16} strokeWidth={1.5} aria-hidden="true" />
          </MenuTrigger>
        }
      >
        <MenuRadioGroup
          value={search.trash ? '' : view}
          onValueChange={(next) => selectViewTab(next as CalendarView)}
          aria-label="Calendar view"
        >
          {desktopViews.map((option) => (
            <MenuRadioItem key={option} value={option} className="menu-item" closeOnClick>
              <span className="menu-check">
                <MenuRadioIndicator>
                  <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                </MenuRadioIndicator>
              </span>
              {viewNames[option]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </Menu>
      {!canCreate && calendars.isSuccess && (
        <button
          type="button"
          className="secondary-button"
          disabled={pending}
          onClick={() => openCalendar('new')}
        >
          Create calendar
        </button>
      )}
    </div>
  );

  const quickCreateOpen = !!draft;
  const scrimOpen = eventDialogScrim;
  useLayoutEffect(() => {
    const frame = document.querySelector<HTMLElement>('[data-pillar="calendar"]');
    if (!frame) return;
    frame.inert = scrimOpen;
    return () => {
      frame.inert = false;
    };
  }, [scrimOpen]);

  return (
    <>
      <PillarLayout
        pillar={pillar}
        sidebar={narrow ? undefined : sidebar}
        sidebarFooter={narrow ? undefined : settingsLink}
        bar={bar}
      >
        <section
          className="work-surface calendar-workspace"
          data-view={view}
          aria-labelledby="calendar-view-heading"
          {...swipeHandlers}
        >
          {narrow && !canCreate && calendars.isSuccess && (
            <button
              type="button"
              className="secondary-button"
              disabled={pending}
              onClick={() => openCalendar('new')}
            >
              Create calendar
            </button>
          )}
          <p className="sr-only" aria-live="polite">
            {rangeLabel(date, view, days, dateFormat)}
          </p>
          {(calendars.isError || events.isError) && <p role="alert">Could not load Calendar.</p>}
          {events.data?.incomplete && (
            <p role="status">
              Some imported series may be incomplete or show approximate times in this period.
            </p>
          )}
          {(calendars.isPending || events.isPending) && <p role="status">Loading Calendar…</p>}
          {showBirthdays && birthdays.isPending && <p role="status">Loading Birthdays…</p>}
          {showBirthdays && birthdays.isError && <p role="alert">Could not load Birthdays.</p>}
          {showTasks && calendarTasks.isError && <p role="alert">Could not load Tasks.</p>}
          {searchOpen && (
            <CalendarSearchPanel
              userID={userID}
              timezone={clock.zone}
              calendars={calendars.data ?? []}
              query={searchText}
              format={format}
              today={today}
              project={clock.project}
              picked={selected}
              side={searchSide}
              close={closeSearch}
              onPick={pickResult}
            />
          )}
          {search.event && !linkedEvent && fetchedEvent.isFetching && (
            <p role="status">Loading event…</p>
          )}
          {linkMissing && <p role="status">This event occurrence is no longer available.</p>}
          {search.event && !linkedEvent && fetchedEvent.isError && !linkMissing && (
            <p role="alert">
              Could not open this event.{' '}
              <button type="button" className="secondary-button" onClick={closeLinkedEvent}>
                Close event link
              </button>
            </p>
          )}
          {error && !eventForm && !draft && !calendarForm && <p role="alert">{error}</p>}
          {calendarForm &&
            (() => {
              const title = calendarForm === 'new' ? 'New calendar' : 'Edit calendar';
              const formKey =
                calendarForm === 'new'
                  ? `new:${calendarSeedName}`
                  : JSON.stringify([
                      calendarForm.id,
                      calendarForm.name,
                      calendarForm.color,
                      calendarForm.dav_exposed,
                    ]);
              const form = (
                <CalendarEditorForm
                  key={formKey}
                  title={title}
                  isNew={calendarForm === 'new'}
                  defaultName={calendarForm === 'new' ? calendarSeedName : calendarForm.name}
                  initialColor={
                    calendarForm === 'new'
                      ? nextCalendarColor((calendars.data ?? []).map(({ color }) => color))
                      : calendarForm.color
                  }
                  initialDavExposed={calendarForm === 'new' ? false : calendarForm.dav_exposed}
                  pending={pending}
                  calendarFieldsChanged={Boolean(calendarFieldsChanged)}
                  canReload={Boolean(calendarFieldsChanged && currentCalendar)}
                  error={error}
                  onSubmit={submitCalendar}
                  onReload={() => {
                    if (!currentCalendar) return;
                    setCalendarForm(currentCalendar);
                    setError('');
                  }}
                  onCancel={closeForms}
                />
              );
              // A small popover beside the button it came from; a sheet on a phone.
              return narrow ? (
                <Sheet
                  title={title}
                  testID="calendar-form"
                  phoneForm="sheet"
                  close={() => {
                    if (pending) return false;
                    closeForms();
                  }}
                  finalFocus={() => false}
                >
                  {form}
                </Sheet>
              ) : (
                <Popover
                  label={title}
                  title={title}
                  open
                  side="right"
                  align="start"
                  className="calendar-form-popover"
                  testID="calendar-form"
                  anchor={() =>
                    calendarAnchor.current?.isConnected
                      ? calendarAnchor.current
                      : findShellCreateMenuAnchor()
                  }
                  finalFocus={() => false}
                  onOpenChange={(open) => {
                    if (!open && !pending) closeForms();
                  }}
                >
                  {form}
                </Popover>
              );
            })()}
          {narrow && calendarsSheet && (
            <Sheet
              title="Calendars"
              testID="calendar-sheet"
              close={() => setCalendarsSheet(false)}
              finalFocus={monthButton}
            >
              <div className="calendar-sheet">
                {clock.zone !== browserZone && (
                  <p className="text-xs">Times in {zoneLabel(clock.zone)}</p>
                )}
                {sidebar}
                <div className="sidebar-settings-footer">{settingsLink}</div>
              </div>
            </Sheet>
          )}
          {search.trash ? (
            <CalendarTrashView
              items={trashItems}
              calendars={trashCalendars}
              hasMoreEvents={Boolean(trashQuery.hasNextPage)}
              hasMoreCalendars={Boolean(calendarTrashQuery.hasNextPage)}
              initialExpandedCalendar={expandedTrashCalendar}
              retentionDays={trashRetentionDays}
              timezone={clock.zone}
              format={format}
              loading={trashQuery.isPending || calendarTrashQuery.isPending}
              error={
                (trashQuery.isError && !trashQuery.data) ||
                (calendarTrashQuery.isError && !calendarTrashQuery.data)
                  ? (trashQuery.error ?? calendarTrashQuery.error) instanceof Error
                    ? ((trashQuery.error ?? calendarTrashQuery.error) as Error)
                    : new Error('Could not load Trash.')
                  : null
              }
              list={trashPagedList}
              pageCount={Math.max(
                trashQuery.data?.pages.length ?? 0,
                calendarTrashQuery.data?.pages.length ?? 0,
              )}
              pendingRestore={
                restoreTrashMutation.isPending || restoreCalendarTrashMutation.isPending
              }
              pendingPermanentDelete={
                permanentDeleteTrashMutation.isPending ||
                permanentDeleteCalendarTrashMutation.isPending
              }
              pendingEmptyTrash={emptyTrashMutation.isPending}
              onBack={exitTrash}
              onRetry={() => {
                void trashQuery.refetch();
                void calendarTrashQuery.refetch();
              }}
              onRestore={(item) => {
                void restoreTrashMutation.mutate({ eventID: item.id });
              }}
              onPermanentDelete={async (item) => {
                await permanentDeleteTrashMutation.mutateAsync(item.id);
              }}
              onRestoreCalendar={(cal) => {
                void restoreCalendarTrashMutation.mutate({ calendarID: cal.id, name: cal.name });
              }}
              onPermanentDeleteCalendar={async (cal) => {
                await permanentDeleteCalendarTrashMutation.mutateAsync(cal.id);
              }}
              onLoadCalendarDetail={loadTrashCalendarDetail}
              onEmptyTrash={async () => {
                await emptyTrashMutation.mutateAsync();
              }}
            />
          ) : (
            calendars.isSuccess &&
            events.isSuccess && (
              <CalendarScheduleContextMenu
                userID={userID}
                calendars={calendars.data ?? []}
                events={scheduled}
                timezone={clock.zone}
                format={format}
                busy={pending}
                canCreate={canCreate}
                onEvent={openEvent}
                onMove={moveEventToCalendar}
                onCreate={startDraft}
              >
                {view === 'agenda' ? (
                  <AgendaList
                    {...schedule}
                    loading={
                      (showBirthdays && birthdays.isPending) ||
                      (showTasks && calendarTasks.isPending)
                    }
                  />
                ) : view === 'month' ? (
                  <>
                    <MonthGrid
                      {...schedule}
                      {...{ date }}
                      onDay={narrow ? pickMonthDay : onDay}
                      picked={narrow ? date : undefined}
                    />
                    {/* On a phone the picked day's events show below the month, with full titles. */}
                    {narrow && (
                      <section
                        ref={monthAgenda}
                        className="calendar-month-agenda"
                        aria-label={
                          'Events on ' + formatDate(date, { dateStyle: 'full' }, dateFormat)
                        }
                      >
                        <AgendaList {...schedule} days={[date]} empty="No events on this day." />
                      </section>
                    )}
                  </>
                ) : (
                  <TimeGrid
                    {...schedule}
                    {...{ now, onDay, canCreate }}
                    scroll={gridScroll}
                    draft={
                      draft && {
                        ...draft,
                        color: calendars.data?.find(({ id }) => id === draft.calendar_id)?.color,
                      }
                    }
                    onCreate={startDraft}
                    onChange={changeGridTime}
                  />
                )}
              </CalendarScheduleContextMenu>
            )
          )}
        </section>
      </PillarLayout>
      {eventForm &&
        (() => {
          const { formID: _formID, ...eventDialogProps } = eventForm;
          return (
            <EventDialog
              key={eventFormKey(eventForm)}
              {...eventDialogProps}
              confirmingReplace={Boolean(confirmReplaceDraftSeed)}
              userID={userID}
              calendars={calendars.data ?? []}
              syncConnections={subscriptions.data}
              defaultCalendarID={prefs?.calendar_default_id}
              preferencesSettled={prefsSettled}
              date={date}
              timezone={clock.zone}
              timeZones={timeZones}
              format={format}
              pending={pending}
              error={error}
              onClose={closeForms}
              onDraftEditorOpenChange={setEventDialogScrim}
              onSaved={eventSaved}
              onResponded={eventResponded}
              onDeclined={eventDeclined}
              onDelete={deleteEvent}
              onDeleteDecline={deleteDeclineEvent}
              save={save}
              retryKey={retryKey}
            />
          );
        })()}
      {quickCreateOpen && draft && !confirmReplaceDraftSeed && (
        <QuickCreate
          draft={draft}
          calendars={writableCalendars}
          format={format}
          pending={pending}
          error={error}
          showDay={view === 'agenda' || view === 'month'}
          anchor={draftAnchor.current}
          onChange={(next) => {
            if (next.calendar_id !== draft.calendar_id) draftCalendarPicked.current = true;
            setDraft(next);
          }}
          onSave={saveDraft}
          onCancel={() => {
            draftAnchor.current = null;
            draftBaseline.current = undefined;
            useCalendarEventDraft.getState().clear(userID);
            setDraft(undefined);
            setError('');
          }}
          onMore={draftOptions}
        />
      )}
      {deleteCalendarConfirm && (
        <ConfirmDialog
          title={`Move ${deleteCalendarConfirm.name} to Trash?`}
          message="This calendar and its events will move to Trash for 30 days. You can restore them together from Trash."
          confirmLabel="Move to Trash"
          destructive
          pending={deleteCalendarMutation.isPending}
          error={deleteCalendarMutation.error?.message}
          testID="delete-calendar"
          onConfirm={() => {
            deleteCalendarMutation.mutate(deleteCalendarConfirm);
          }}
          close={() => {
            if (!deleteCalendarMutation.isPending) setDeleteCalendarConfirm(null);
          }}
        />
      )}
      {confirmReplaceDraftSeed && (
        <ConfirmDialog
          title="Discard your unsaved event draft?"
          message="You have unsaved edits to another event. Discard them to start this new event, or resume your draft."
          confirmLabel="Discard draft"
          cancelLabel="Resume draft"
          destructive
          testID="discard-calendar-draft"
          onConfirm={() => {
            const nextSeed = confirmReplaceDraftSeed;
            setConfirmReplaceDraftSeed(null);
            draftBaseline.current = undefined;
            draftAnchor.current = null;
            useCalendarEventDraft.getState().clear(userID);
            setDraft(undefined);
            openEvent('new', buildSeedEventTiming(nextSeed));
          }}
          close={() => {
            setConfirmReplaceDraftSeed(null);
          }}
        />
      )}
      {openTaskRef && (
        <TaskDialogHost
          userID={userID}
          taskRef={openTaskRef}
          view="upcoming"
          today={today}
          columns={taskColumns.data ?? []}
          contextTasks={visibleCalendarTasks}
          pendingToggle={toggleTaskDone.isPending}
          paused={Boolean(snoozeDialogTask)}
          onNavigateTask={(nextRef) => setOpenTaskRef(nextRef)}
          onClose={closeTaskDialog}
          onToggleDone={handleToggleTask}
          actionExtensions={taskActionExtensions}
        />
      )}
      {snoozeDialogTask && (
        <TaskSnoozeDialog
          task={snoozeDialogTask.task}
          initialMode={snoozeDialogTask.mode}
          today={today}
          timezone={clock.zone}
          weekStart={weekStart}
          timeFormat={format}
          pending={snoozeTaskMutation.isPending}
          onSnooze={(dueDate, dueTime) => handleSnoozeTask(snoozeDialogTask.task, dueDate, dueTime)}
          onClose={() => setSnoozeDialogTask(null)}
        />
      )}
    </>
  );
}

function CalendarEditorForm({
  title,
  isNew,
  defaultName,
  initialColor,
  initialDavExposed,
  pending,
  calendarFieldsChanged,
  canReload,
  error,
  onSubmit,
  onReload,
  onCancel,
}: {
  title: string;
  isNew: boolean;
  defaultName: string;
  initialColor: string;
  initialDavExposed: boolean;
  pending: boolean;
  calendarFieldsChanged: boolean;
  canReload: boolean;
  error: string;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onReload: () => void;
  onCancel: () => void;
}) {
  const nameRef = useAutoFocus<HTMLInputElement>();
  const [davExposed, setDavExposed] = useState(initialDavExposed);

  return (
    <form className="calendar-editor" onSubmit={onSubmit}>
      <fieldset disabled={pending}>
        <legend className="sr-only">{title}</legend>
        <label>
          Calendar name
          <input ref={nameRef} name="name" required maxLength={128} defaultValue={defaultName} />
        </label>
        <CalendarColorChoice suggested={isNew} frozen={pending} initial={initialColor} />
        {!isNew && (
          <label>
            <input
              type="checkbox"
              role="switch"
              name="dav_exposed"
              checked={davExposed}
              aria-checked={davExposed}
              onChange={(event) => setDavExposed(event.currentTarget.checked)}
            />{' '}
            Show to DAV clients
          </label>
        )}
        {calendarFieldsChanged && (
          <p role="status">The Calendar settings changed. Reload the Calendar before saving.</p>
        )}
        {canReload && (
          <button className="secondary-button" type="button" onClick={onReload}>
            Reload Calendar
          </button>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="calendar-event-actions">
          <button className="secondary-button" type="button" onClick={onCancel}>
            Cancel
          </button>
          <button className="primary-button" type="submit" disabled={calendarFieldsChanged}>
            Save calendar
          </button>
        </div>
      </fieldset>
    </form>
  );
}
