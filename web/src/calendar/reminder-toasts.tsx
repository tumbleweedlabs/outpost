import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import './calendar.css';

type Reminder = components['schemas']['CalendarReminderResource'];
type Toast = { reminder: Reminder; key: string; due: number };
type ReminderState = { due: number; dismissed: boolean };
const pollInterval = 15_000;
const overlap = 2 * 60_000;
const maxCatchUp = 60 * 60_000;

function target(reminder: Reminder) {
  return { date: reminder.date, view: 'agenda' as const, event: reminder.event_id, occurrence: reminder.recurrence_id };
}

function title(reminder: Reminder) {
  return reminder.summary || 'Untitled event';
}

function readReminderState(key: string): Map<string, ReminderState> {
  try {
    return new Map(JSON.parse(sessionStorage.getItem(key) ?? '[]'));
  } catch {
    return new Map();
  }
}

function writeReminderState(key: string, state: Map<string, ReminderState>) {
  try {
    sessionStorage.setItem(key, JSON.stringify([...state]));
  } catch {
    // In-memory state is still available when storage is disabled.
  }
}

function reminderBlocked() {
  return document.querySelector('dialog:modal, .calendar-editor') !== null;
}

export function CalendarReminderToasts({ userID, timezone, desktop }: {
  userID: string;
  timezone: string;
  desktop: boolean;
}) {
  const navigate = useNavigate();
  const storageKey = 'outpost.calendar.reminder-state.' + userID;
  const [remembered] = useState(() => readReminderState(storageKey));
  const presented = useRef(new Set<string>());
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
    setActive((current) => current.filter((toast) => toast.key !== key));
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
    if (!desktop || !window.isSecureContext || window.Notification?.permission !== 'granted') return;
    for (const { reminder, key } of desktopAlerts) {
      try {
        const notification = new Notification(title(reminder), { body: 'Calendar reminder', tag: storageKey + key });
        notification.onclose = () => notifications.current.delete(key);
        notification.onclick = (event) => {
          event.preventDefault();
          window.focus();
          // Leave the in-app reminder available once the current editor closes.
          if (reminderBlocked()) return;
          dismiss(key);
          void navigate({ to: '/calendar', search: target(reminder) });
        };
        notifications.current.set(key, notification);
      } catch {
        // Some browsers expose the API but cannot construct tab notifications.
      }
    }
  }, [data, desktop, dismiss, navigate, remembered, storageKey]);

  useEffect(() => {
    const shown = notifications.current;
    return () => {
      shown.forEach((notification) => notification.close());
      shown.clear();
    };
  }, [desktop]);

  const hasToasts = active.length > 0;
  useLayoutEffect(() => {
    const element = tray.current;
    if (!element || !hasToasts) return;
    function sync() {
      const blocked = reminderBlocked();
      setBlockedByModal(blocked);
      if (!element?.showPopover) return;
      if (blocked) element.hidePopover();
      else if (!element.matches(':popover-open')) element.showPopover();
    }
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    return () => {
      observer.disconnect();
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
              <Link to="/calendar" search={target(reminder)} onClick={(event) => {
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
