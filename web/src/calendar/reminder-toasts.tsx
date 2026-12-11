import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import {
  NOTIFICATION_ICON_URL,
  calendarNotificationTag,
  calendarNotificationTarget,
  closeServiceWorkerNotifications,
  registerOpenNotificationTarget,
  useRespondOpenNotificationTargets,
  useWebPushState,
} from '../notifications/web-push';
import './reminder-toasts.css';

type Reminder = components['schemas']['CalendarReminderResource'];
export interface CalendarReminderEntry {
  reminder: Reminder;
  key: string;
  due: number;
}
type Toast = CalendarReminderEntry;
type ReminderState = { due: number; dismissed: boolean };
const pollInterval = 15_000;
const overlap = 2 * 60_000;
const maxCatchUp = 60 * 60_000;

const emptyReminders: readonly CalendarReminderEntry[] = [];
const activeRemindersByUser = new Map<string, readonly CalendarReminderEntry[]>();
const dismissHandlersByUser = new Map<string, (key: string) => void>();
const reminderListeners = new Set<() => void>();

function publishActiveReminders(userID: string, entries: readonly CalendarReminderEntry[]) {
  activeRemindersByUser.set(userID, entries.length === 0 ? emptyReminders : entries);
  reminderListeners.forEach((listener) => listener());
}

/** Live list of unacknowledged due Calendar reminders for the Workspace Header Notification Bell. */
export function useUnacknowledgedCalendarReminders(userID: string): readonly CalendarReminderEntry[] {
  return useSyncExternalStore(
    (listener) => {
      reminderListeners.add(listener);
      return () => reminderListeners.delete(listener);
    },
    () => activeRemindersByUser.get(userID) ?? emptyReminders,
  );
}

/** Dismisses a Calendar reminder from both the live toast tray and the Notification Bell. */
export function dismissCalendarReminder(userID: string, key: string) {
  const handler = dismissHandlersByUser.get(userID);
  if (handler) {
    handler(key);
    return;
  }
  const storageKey = 'outpost.calendar.reminder-state.' + userID;
  const remembered = readReminderState(storageKey);
  const previous = remembered.get(key);
  if (previous) {
    remembered.set(key, { ...previous, dismissed: true });
    writeReminderState(storageKey, remembered);
  }
  const current = activeRemindersByUser.get(userID) ?? emptyReminders;
  publishActiveReminders(userID, current.filter((entry) => entry.key !== key));
}

export function calendarReminderTarget(reminder: Reminder) {
  return { date: reminder.date, view: 'agenda' as const, event: reminder.event_id, occurrence: reminder.recurrence_id };
}

function title(reminder: Reminder) {
  return reminder.summary || 'Untitled event';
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

function reminderBlocked() {
  return document.querySelector('dialog:modal, dialog[open][data-draft-editor], .calendar-editor') !== null;
}

export function CalendarReminderToasts({ userID, timezone, desktop }: {
  userID: string;
  timezone: string;
  desktop: boolean;
}) {
  const navigate = useNavigate();
  useRespondOpenNotificationTargets();
  const webPush = useWebPushState(userID, 'calendar');
  const inTabDesktop = desktop && webPush.ready && !webPush.active;
  const storageKey = 'outpost.calendar.reminder-state.' + userID;
  const [remembered] = useState(() => readReminderState(storageKey));
  const presented = useRef(new Set<string>());
  const pendingDesktop = useRef<Toast[]>([]);
  const [active, setActive] = useState<Toast[]>([]);
  const [blockedByModal, setBlockedByModal] = useState(false);
  const tray = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const lastCheck = useRef<number | undefined>(undefined);
  const notifications = useRef(new Map<string, Notification>());
  const { data } = useQuery({
    queryKey: ['calendar', userID, 'reminders', timezone],
    refetchInterval: pollInterval,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: 'always',
    queryFn: async ({ signal }) => {
      const now = Date.now();
      // Overlap polls to cover newly written events and catch up after a
      // suspended tab or temporary loss of network.
      let from = Math.min(lastCheck.current ?? now, now) - overlap;
      if (lastCheck.current === undefined) {
        // Catch up on undismissed reminders after a reload without storing event text.
        for (const { due, dismissed } of remembered.values()) {
          if (!dismissed) from = Math.min(from, due - 1);
        }
      }
      const since = Math.max(now - maxCatchUp, from);
      const toasts: Toast[] = [];
      let after: string | undefined;
      do {
        const page = requireData(await apiClient.GET('/api/v1/calendar/reminders', {
          signal, params: { query: { from: new Date(since).toISOString(), through: new Date(now).toISOString(), timezone, after } },
        }));
        for (const reminder of page.items ?? []) {
          for (const at of reminder.due_at ?? []) {
            const key = JSON.stringify([reminder.event_id, reminder.recurrence_id, at]);
            toasts.push({ reminder, key, due: Date.parse(at) });
          }
        }
        after = page.next_cursor ?? undefined;
      } while (after);
      lastCheck.current = now;
      return toasts.sort((a, b) => a.due - b.due);
    },
  });

  const dismiss = useCallback((key: string, restoreFocus = false) => {
    const previousState = remembered.get(key);
    if (previousState) {
      remembered.set(key, { ...previousState, dismissed: true });
      writeReminderState(storageKey, remembered);
    }
    setActive((current) => {
      const target = current.find((toast) => toast.key === key);
      if (target) {
        void closeServiceWorkerNotifications([
          calendarNotificationTag(target.reminder.event_id, target.reminder.recurrence_id),
        ]);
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
    const cutoff = Date.now() - maxCatchUp;
    const fresh: Toast[] = [];
    const desktopAlerts: Toast[] = [];
    let stateChanged = false;
    for (const [key, { due }] of remembered) {
      if (due >= cutoff) continue;
      remembered.delete(key);
      presented.current.delete(key);
      stateChanged = true;
    }
    for (const toast of data) {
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
    if (stateChanged) writeReminderState(storageKey, remembered);
    if (fresh.length) setActive((current) => [...current, ...fresh]);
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
          body: 'Calendar reminder',
          icon: NOTIFICATION_ICON_URL,
          tag: storageKey + key,
        });
        notification.onclose = () => notifications.current.delete(key);
        notification.onclick = (event) => {
          event.preventDefault();
          window.focus();
          // Leave the in-app reminder available once the current editor closes.
          if (reminderBlocked()) return;
          dismiss(key);
          void navigate({ to: '/calendar', search: calendarReminderTarget(reminder) });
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
    const releases = active.map(({ reminder }) =>
      registerOpenNotificationTarget(calendarNotificationTarget(reminder.event_id, reminder.recurrence_id)),
    );
    const closeVisiblePushes = () => {
      if (!webPush.active || !document.hasFocus()) return;
      void closeServiceWorkerNotifications(
        active.map(({ reminder }) => calendarNotificationTag(reminder.event_id, reminder.recurrence_id)),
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
    const root = document.documentElement;
    const syncOffset = () => {
      if (element.matches(':popover-open') && !element.hidden) {
        const rect = element.getBoundingClientRect();
        if (rect.height > 0) {
          root.style.setProperty('--calendar-tray-offset', `${Math.ceil(rect.height + 8)}px`);
          return;
        }
      }
      root.style.removeProperty('--calendar-tray-offset');
    };
    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(syncOffset)
      : null;
    resizeObserver?.observe(element);
    element.addEventListener('toggle', syncOffset);
    function sync() {
      const blocked = reminderBlocked();
      setBlockedByModal(blocked);
      if (element?.showPopover) {
        if (blocked) element.hidePopover();
        else if (!element.matches(':popover-open')) element.showPopover();
      }
      syncOffset();
    }
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    return () => {
      observer.disconnect();
      resizeObserver?.disconnect();
      element.removeEventListener('toggle', syncOffset);
      root.style.removeProperty('--calendar-tray-offset');
      element.hidePopover?.();
    };
  }, [hasToasts]);

  return (
    <>
      <div role="status" className="sr-only">
        {!blockedByModal && active.map(({ reminder, key }) => <div key={key}>Calendar reminder. {title(reminder)}. Actions available.</div>)}
      </div>
      <section ref={tray} popover="manual" hidden={!hasToasts || blockedByModal} aria-label="Due Calendar reminders"
        className="calendar-reminder-tray" onFocusCapture={(event) => {
          if (event.relatedTarget instanceof HTMLElement && !event.currentTarget.contains(event.relatedTarget)) {
            returnFocus.current = event.relatedTarget;
          }
        }}>
        {active.map(({ reminder, key }) => (
          <div key={key} className="calendar-reminder-toast">
            <div>
              <p>Calendar reminder</p>
              <Link to="/calendar" search={calendarReminderTarget(reminder)} onClick={(event) => {
                if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) dismiss(key);
              }}>{title(reminder)}</Link>
            </div>
            <button type="button" className="icon-button" aria-label={'Dismiss reminder for ' + title(reminder)}
              onClick={() => dismiss(key, true)}><X size={16} aria-hidden="true" /></button>
          </div>
        ))}
      </section>
    </>
  );
}
