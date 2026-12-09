import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronRight, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useCapabilities } from '../api/queries';
import {
  NOTIFICATION_ICON_URL,
  closeServiceWorkerNotifications,
  pushSubscriptionsQuery,
  registerOpenNotificationTarget,
  useRespondOpenNotificationTargets,
} from '../notifications/web-push';
import {
  clearTaskNotifications,
  publishTaskNotifications,
} from '../shell/notifications';
import { taskEventDeletedNoticesKey, taskRemindersKey } from './api/cache';
import { fetchActiveTasks, fetchTaskReminders } from './api/queries';
import type { TaskReminderItem } from './api/types';
import { buildEventDeletedTaskNotices } from './follow';
import './reminder-toasts.css';

export interface TaskReminderEntry {
  reminder: TaskReminderItem;
  key: string;
  due: number;
}

type Toast = TaskReminderEntry;
type ReminderState = { due: number; dismissed: boolean };

const pollInterval = 15_000;
const overlap = 2 * 60_000;
const maxCatchUp = 60 * 60_000;

const emptyReminders: readonly TaskReminderEntry[] = [];
const activeRemindersByUser = new Map<string, readonly TaskReminderEntry[]>();
const dismissHandlersByUser = new Map<string, (key: string) => void>();
const reminderListeners = new Set<() => void>();

function publishActiveReminders(userID: string, entries: readonly TaskReminderEntry[]) {
  activeRemindersByUser.set(userID, entries.length === 0 ? emptyReminders : entries);
  reminderListeners.forEach((listener) => listener());
}

/** Builds the service worker notification tag matching `/api/v1/push/notifications/{id}` for a Task. */
export function taskNotificationTag(taskID: string | null | undefined): string | null {
  const id = taskID?.trim();
  return id ? `outpost-task-${id}` : null;
}

/** Live list of unacknowledged due Task reminders for the Workspace Header Notification Bell. */
export function useUnacknowledgedTaskReminders(userID: string): readonly TaskReminderEntry[] {
  return useSyncExternalStore(
    (listener) => {
      reminderListeners.add(listener);
      return () => reminderListeners.delete(listener);
    },
    () => activeRemindersByUser.get(userID) ?? emptyReminders,
  );
}

/** Dismisses a Task reminder from both the live toast tray and the Notification Bell. */
export function dismissTaskReminder(userID: string, key: string) {
  const handler = dismissHandlersByUser.get(userID);
  if (handler) {
    handler(key);
    return;
  }
  const storageKey = 'outpost.tasks.reminder-state.' + userID;
  const remembered = readReminderState(storageKey);
  const previous = remembered.get(key);
  if (previous) {
    remembered.set(key, { ...previous, dismissed: true });
    writeReminderState(storageKey, remembered);
  }
  const current = activeRemindersByUser.get(userID) ?? emptyReminders;
  const target = current.find((entry) => entry.key === key);
  if (target) {
    void closeServiceWorkerNotifications([taskNotificationTag(target.reminder.task_id)]);
  }
  publishActiveReminders(userID, current.filter((entry) => entry.key !== key));
}

function title(reminder: TaskReminderItem): string {
  return reminder.title.trim() || 'Untitled task';
}

function readReminderState(key: string): Map<string, ReminderState> {
  try {
    return new Map(JSON.parse(localStorage.getItem(key) ?? '[]'));
  } catch {
    return new Map();
  }
}

function writeReminderState(key: string, state: Map<string, ReminderState>) {
  try {
    localStorage.setItem(key, JSON.stringify([...state]));
  } catch {
    // In-memory state is still available when storage is disabled.
  }
}

function reminderBlocked(): boolean {
  return document.querySelector('dialog:modal, dialog[open][data-draft-editor], .calendar-editor') !== null;
}

function useTaskWebPushState(userID: string): { active: boolean; ready: boolean } {
  const { data: capabilities, isPending: capabilitiesPending } = useCapabilities(userID);
  const enabled = capabilities?.features.web_push === true;
  const { data, isPending: subsPending } = useQuery({
    ...pushSubscriptionsQuery(userID),
    enabled,
  });
  const ready = !capabilitiesPending && (!enabled || !subsPending);
  const active = Boolean(enabled && data?.items?.some((item) => item.current));
  return { active, ready };
}

export function TaskReminderToasts({ userID, timezone, desktop }: {
  userID: string;
  timezone: string;
  desktop: boolean;
}) {
  const navigate = useNavigate();
  useRespondOpenNotificationTargets();
  const webPush = useTaskWebPushState(userID);
  const inTabDesktop = desktop && webPush.ready && !webPush.active;
  const storageKey = 'outpost.tasks.reminder-state.' + userID;
  const [remembered] = useState(() => readReminderState(storageKey));
  const presented = useRef(new Set<string>());
  const pendingDesktop = useRef<Toast[]>([]);
  const [active, setActive] = useState<Toast[]>([]);
  const activeRef = useRef<Toast[]>(active);
  activeRef.current = active;
  const [blockedByModal, setBlockedByModal] = useState(false);
  const tray = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const lastCheck = useRef<number | undefined>(undefined);
  const notifications = useRef(new Map<string, Notification>());

  const { data } = useQuery({
    queryKey: taskRemindersKey(userID, timezone),
    refetchInterval: pollInterval,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: 'always',
    queryFn: async ({ signal }) => {
      const now = Date.now();
      // Overlap polls to cover newly edited tasks, catch up after a suspended
      // tab or reload, and keep active reminders within the catch-up window in
      // sync if the task is completed, snoozed, archived, or deleted.
      let from = Math.min(lastCheck.current ?? now, now) - overlap;
      for (const { due, dismissed } of remembered.values()) {
        if (!dismissed) from = Math.min(from, due - 1);
      }
      const since = Math.max(now - maxCatchUp, Math.min(from, now - 1000));
      const items = await fetchTaskReminders({
        from: new Date(since).toISOString(),
        through: new Date(now).toISOString(),
        timezone,
        signal,
      });
      const toasts: Toast[] = items
        .map((reminder) => ({
          reminder,
          key: JSON.stringify([reminder.task_id, reminder.due_at]),
          due: Date.parse(reminder.due_at),
        }))
        .sort((a, b) => a.due - b.due);
      lastCheck.current = now;
      return { toasts, since, through: now };
    },
  });

  // Surface externally deleted followed-event/birthday tasks in the Notification Bell's Tasks group.
  // Stays stale-free across normal task edits & window focus; refreshed on Calendar/Contacts SSE,
  // reconnects, and in-place when Keep/Delete resolves a notice.
  const eventDeletedTasksQuery = useQuery({
    queryKey: taskEventDeletedNoticesKey(userID, timezone),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => fetchActiveTasks(timezone, signal),
  });

  useEffect(() => {
    if (!eventDeletedTasksQuery.isSuccess) return;
    publishTaskNotifications(
      userID,
      'event-deleted',
      buildEventDeletedTaskNotices(eventDeletedTasksQuery.data),
    );
  }, [eventDeletedTasksQuery.data, eventDeletedTasksQuery.isSuccess, userID]);

  useEffect(() => () => {
    clearTaskNotifications(userID, 'event-deleted');
  }, [userID]);

  const dismiss = useCallback((key: string, restoreFocus = false) => {
    const previousState = remembered.get(key);
    if (previousState) {
      remembered.set(key, { ...previousState, dismissed: true });
      writeReminderState(storageKey, remembered);
    }
    setActive((current) => {
      const target = current.find((toast) => toast.key === key);
      if (target) {
        void closeServiceWorkerNotifications([taskNotificationTag(target.reminder.task_id)]);
      }
      return current.filter((toast) => toast.key !== key);
    });
    notifications.current.get(key)?.close();
    notifications.current.delete(key);
    if (restoreFocus) {
      requestAnimationFrame(() => {
        const next = tray.current?.querySelector('a');
        const previous = returnFocus.current;
        (next ?? (previous?.isConnected ? previous : document.getElementById('workspace-main')))?.focus();
      });
    }
  }, [remembered, storageKey]);

  useEffect(() => {
    dismissHandlersByUser.set(userID, (key) => dismiss(key));
    return () => {
      dismissHandlersByUser.delete(userID);
    };
  }, [userID, dismiss]);

  useEffect(() => {
    publishActiveReminders(userID, active);
  }, [userID, active]);

  useEffect(() => () => {
    publishActiveReminders(userID, emptyReminders);
  }, [userID]);

  useEffect(() => {
    if (!data) return;
    const { toasts, since, through } = data;
    const cutoff = Date.now() - maxCatchUp;
    const fresh: Toast[] = [];
    const desktopAlerts: Toast[] = [];
    const byKey = new Map<string, Toast>();
    for (const toast of toasts) {
      byKey.set(toast.key, toast);
    }
    let stateChanged = false;
    for (const [key, { due }] of remembered) {
      if (due >= cutoff) continue;
      remembered.delete(key);
      presented.current.delete(key);
      stateChanged = true;
    }
    for (const toast of toasts) {
      const { key, due } = toast;
      if (due < cutoff || remembered.get(key)?.dismissed || presented.current.has(key)) continue;
      if (!remembered.has(key)) {
        remembered.set(key, { due, dismissed: false });
        desktopAlerts.push(toast);
        stateChanged = true;
      }
      fresh.push(toast);
      presented.current.add(key);
    }

    // Reconcile already-visible toasts whose due_at falls inside this poll
    // window: clear them automatically if the task was completed, snoozed,
    // archived, deleted, or had its reminder changed, and refresh edited titles.
    const clearedKeys = new Set<string>();
    const current = activeRef.current;
    let activeChanged = fresh.length > 0;
    const kept: Toast[] = [];
    for (const existing of current) {
      const latest = byKey.get(existing.key);
      if (latest) {
        if (
          latest.reminder.title !== existing.reminder.title
          || latest.reminder.parent_title !== existing.reminder.parent_title
          || latest.reminder.ref !== existing.reminder.ref
        ) {
          kept.push(latest);
          activeChanged = true;
        } else {
          kept.push(existing);
        }
        continue;
      }
      if (existing.due > since && existing.due <= through) {
        clearedKeys.add(existing.key);
        presented.current.delete(existing.key);
        remembered.delete(existing.key);
        notifications.current.get(existing.key)?.close();
        notifications.current.delete(existing.key);
        void closeServiceWorkerNotifications([taskNotificationTag(existing.reminder.task_id)]);
        stateChanged = true;
        activeChanged = true;
        continue;
      }
      kept.push(existing);
    }
    if (clearedKeys.size > 0) {
      pendingDesktop.current = pendingDesktop.current.filter((t) => !clearedKeys.has(t.key));
    }
    if (stateChanged) writeReminderState(storageKey, remembered);
    if (activeChanged) {
      const nextActive = [...kept, ...fresh];
      activeRef.current = nextActive;
      setActive(nextActive);
    }

    if (desktopAlerts.length) {
      if (!webPush.ready) {
        pendingDesktop.current.push(...desktopAlerts);
        return;
      }
      if (!inTabDesktop) {
        pendingDesktop.current = [];
        return;
      }
    }
    if (!webPush.ready) return;
    const toShow = pendingDesktop.current.length
      ? [...pendingDesktop.current, ...desktopAlerts]
      : desktopAlerts;
    pendingDesktop.current = [];
    if (!inTabDesktop || toShow.length === 0 || !window.isSecureContext || window.Notification?.permission !== 'granted') return;
    for (const { reminder, key } of toShow) {
      if (remembered.get(key)?.dismissed) continue;
      try {
        const notification = new Notification(title(reminder), {
          body: 'Task reminder',
          icon: NOTIFICATION_ICON_URL,
          tag: storageKey + key,
        });
        notification.onclose = () => notifications.current.delete(key);
        notification.onclick = (event) => {
          event.preventDefault();
          window.focus();
          // Leave the in-app reminder available once the current modal closes.
          if (reminderBlocked()) return;
          dismiss(key);
          void navigate({ to: '/tasks/$taskRef', params: { taskRef: reminder.ref } });
        };
        notifications.current.set(key, notification);
      } catch {
        // Some browsers expose the API but cannot construct tab notifications.
      }
    }
  }, [data, inTabDesktop, webPush.ready, dismiss, navigate, remembered, storageKey]);

  // Report visible in-tab reminder toasts as open notification targets so the
  // service worker skips showing a duplicate system notification while a
  // focused Outpost tab is already presenting that reminder toast. When a push
  // arrived shortly before the tab's poll, also close the matching service
  // worker notification once the toast is visible in a focused tab.
  useEffect(() => {
    if (blockedByModal || active.length === 0) return;
    const releases = active.map(({ reminder }) => registerOpenNotificationTarget(reminder.task_id));
    const closeVisiblePushes = () => {
      if (!webPush.active || !document.hasFocus()) return;
      void closeServiceWorkerNotifications(
        active.map(({ reminder }) => taskNotificationTag(reminder.task_id)),
      );
    };
    closeVisiblePushes();
    window.addEventListener('focus', closeVisiblePushes);
    return () => {
      window.removeEventListener('focus', closeVisiblePushes);
      for (const release of releases) release();
    };
  }, [active, blockedByModal, webPush.active]);

  useEffect(() => {
    const shown = notifications.current;
    return () => {
      shown.forEach((notification) => notification.close());
      shown.clear();
    };
  }, [inTabDesktop]);

  const hasToasts = active.length > 0;
  useLayoutEffect(() => {
    const element = tray.current;
    if (!element || !hasToasts) return;
    let observedCalTray: Element | null = null;
    const syncCalendarOffset = () => {
      const calTray = document.querySelector('.calendar-reminder-tray:popover-open');
      if (calTray) {
        const rect = calTray.getBoundingClientRect();
        element.style.setProperty('--calendar-tray-offset', rect.height > 0 ? `${Math.ceil(rect.height + 8)}px` : '0px');
      } else {
        element.style.setProperty('--calendar-tray-offset', '0px');
      }
      return calTray;
    };
    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
        syncCalendarOffset();
      })
      : null;
    function sync() {
      const blocked = reminderBlocked();
      setBlockedByModal(blocked);
      const calTray = syncCalendarOffset();
      if (resizeObserver && calTray !== observedCalTray) {
        if (observedCalTray) resizeObserver.unobserve(observedCalTray);
        if (calTray) resizeObserver.observe(calTray);
        observedCalTray = calTray;
      }
      if (!element?.showPopover) return;
      if (blocked) element.hidePopover();
      else if (!element.matches(':popover-open')) element.showPopover();
    }
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'hidden'],
    });
    return () => {
      observer.disconnect();
      resizeObserver?.disconnect();
      element.style.removeProperty('--calendar-tray-offset');
      element.hidePopover?.();
    };
  }, [hasToasts]);

  return (
    <>
      <div role="status" className="sr-only">
        {!blockedByModal && active.map(({ reminder, key }) => (
          <div key={key}>Task reminder. {title(reminder)}. Actions available.</div>
        ))}
      </div>
      <section
        ref={tray}
        popover="manual"
        hidden={!hasToasts || blockedByModal}
        aria-label="Due Task reminders"
        className="task-reminder-tray"
        onFocusCapture={(event) => {
          if (event.relatedTarget instanceof HTMLElement && !event.currentTarget.contains(event.relatedTarget)) {
            returnFocus.current = event.relatedTarget;
          }
        }}
      >
        {active.map(({ reminder, key }) => (
          <div key={key} className="task-reminder-toast" data-testid={`task-reminder-toast-${reminder.ref}`}>
            <div className="task-reminder-toast-body">
              <p className="task-reminder-toast-label">
                {reminder.parent_title ? `Task reminder · ${reminder.parent_title}` : 'Task reminder'}
              </p>
              <Link
                to="/tasks/$taskRef"
                params={{ taskRef: reminder.ref }}
                className="task-reminder-toast-link"
                onClick={(event) => {
                  if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) dismiss(key);
                }}
              >
                <span className="task-reminder-toast-title">{title(reminder)}</span>
                <span className="task-reminder-toast-action">
                  Open task
                  <ChevronRight size={13} strokeWidth={1.75} aria-hidden="true" />
                </span>
              </Link>
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label={'Dismiss reminder for ' + title(reminder)}
              onClick={() => dismiss(key, true)}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        ))}
      </section>
    </>
  );
}
