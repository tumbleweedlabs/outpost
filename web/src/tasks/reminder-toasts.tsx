import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronRight, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useCapabilities } from '../api/queries';
import { isPersistentBrowserStorageAllowed } from '../session/host';
import { hasVisibleElement } from '../lib/overlay-selectors';
import {
  dismissalsToRevisionMap,
  notificationDismissalsQuery,
  upsertNotificationDismissals,
} from '../notifications/dismissals';
import {
  NOTIFICATION_ICON_URL,
  closeNotificationsByTags,
  closeServiceWorkerNotifications,
  pushSubscriptionsQuery,
  registerOpenNotificationTarget,
  taskNotificationTag,
  trackTabNotification,
  useRespondOpenNotificationTargets,
} from '../notifications/web-push';
import {
  REMINDER_MAX_CATCH_UP_MS,
  useScheduledReminders,
} from '../notifications/reminder-scheduler';
import { clearTaskNotifications, publishTaskNotifications } from '../shell/notifications';
import { taskRemindersKey } from './api/cache';
import { fetchTaskReminders } from './api/queries';
import type { Task, TaskReminderItem } from './api/types';
import { buildEventDeletedTaskNotices } from './follow';
import './reminder-toasts.css';

export { taskNotificationTag };

export interface TaskReminderEntry {
  reminder: TaskReminderItem;
  key: string;
  due: number;
}

type Toast = TaskReminderEntry;

const maxCatchUp = REMINDER_MAX_CATCH_UP_MS;

const emptyReminders: readonly TaskReminderEntry[] = [];
const activeRemindersByUser = new Map<string, readonly TaskReminderEntry[]>();
const clearLocalHandlersByUser = new Map<string, (key: string) => void>();
const reminderListeners = new Set<() => void>();

export function taskReminderDismissalID(key: string): string {
  return `task-reminder:${key}`;
}

function publishActiveReminders(userID: string, entries: readonly TaskReminderEntry[]) {
  const next = entries.length === 0 ? emptyReminders : entries;
  const previous = activeRemindersByUser.get(userID) ?? emptyReminders;
  if (
    previous === next ||
    (previous.length === next.length &&
      previous.every(
        (entry, i) =>
          entry.key === next[i]!.key &&
          entry.due === next[i]!.due &&
          entry.reminder === next[i]!.reminder,
      ))
  ) {
    return;
  }
  activeRemindersByUser.set(userID, next);
  reminderListeners.forEach((listener) => listener());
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

/**
 * Clears a Task reminder from the local live toast tray and Bell snapshot
 * immediately (persistence is handled by `upsertNotificationDismissals`).
 */
export function clearTaskReminderLocal(userID: string, key: string) {
  const handler = clearLocalHandlersByUser.get(userID);
  if (handler) {
    handler(key);
    return;
  }
  const current = activeRemindersByUser.get(userID) ?? emptyReminders;
  const target = current.find((entry) => entry.key === key);
  if (target) {
    void closeNotificationsByTags([taskNotificationTag(target.reminder.task_id)], userID);
  }
  publishActiveReminders(
    userID,
    current.filter((entry) => entry.key !== key),
  );
}

function title(reminder: TaskReminderItem): string {
  return reminder.title.trim() || 'Untitled task';
}

// Per-browser reload & new-tab catch-up only (stores key -> due timestamp; never stores dismissals).
export function readSeenReminders(key: string, userID: string): Map<string, number> {
  if (!isPersistentBrowserStorageAllowed(userID)) return new Map();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(parsed)) return new Map();
    const out = new Map<string, number>();
    for (const entry of parsed) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number') {
        out.set(entry[0], entry[1]);
      }
    }
    return out;
  } catch {
    return new Map();
  }
}

export function writeSeenReminders(key: string, seen: Map<string, number>, userID: string) {
  if (!isPersistentBrowserStorageAllowed(userID)) return;
  try {
    if (seen.size === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify([...seen]));
  } catch {
    // In-memory state is still available when localStorage is disabled.
  }
}

function reminderBlocked(): boolean {
  return hasVisibleElement('dialog:modal, dialog[open][data-draft-editor], .calendar-editor');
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

export function TaskReminderToasts({
  userID,
  timezone,
  desktop,
}: {
  userID: string;
  timezone: string;
  desktop: boolean;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  useRespondOpenNotificationTargets();
  const webPush = useTaskWebPushState(userID);
  const inTabDesktop = desktop && webPush.ready && !webPush.active;
  const seenStorageKey = 'outpost.tasks.reminder-seen.' + userID;
  const [seen] = useState(() => readSeenReminders(seenStorageKey, userID));
  const presented = useRef(new Set<string>());
  const pendingDesktop = useRef<Toast[]>([]);
  const [active, setActive] = useState<Toast[]>([]);
  const activeRef = useRef<Toast[]>(active);
  activeRef.current = active;
  const [blockedByModal, setBlockedByModal] = useState(false);
  const tray = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const notifications = useRef(new Map<string, Notification>());

  const dismissalsQuery = useQuery(notificationDismissalsQuery(userID));
  const dismissalsReady = dismissalsQuery.data !== undefined;
  const dismissedMap = useMemo(
    () => dismissalsToRevisionMap(dismissalsQuery.data),
    [dismissalsQuery.data],
  );
  const dismissedMapRef = useRef(dismissedMap);
  dismissedMapRef.current = dismissedMap;

  const clearLocal = useCallback(
    (key: string, restoreFocus = false) => {
      const target = activeRef.current.find((toast) => toast.key === key);
      const tag = target ? taskNotificationTag(target.reminder.task_id) : null;
      if (seen.delete(key)) {
        writeSeenReminders(seenStorageKey, seen, userID);
      }
      presented.current.delete(key);
      pendingDesktop.current = pendingDesktop.current.filter((toast) => toast.key !== key);
      setActive((current) => {
        const next = current.filter((toast) => toast.key !== key);
        activeRef.current = next;
        return next;
      });
      notifications.current.get(key)?.close();
      notifications.current.delete(key);
      if (tag) {
        void closeNotificationsByTags([tag], userID);
      }
      if (restoreFocus) {
        requestAnimationFrame(() => {
          const next = tray.current?.querySelector('a');
          const previous = returnFocus.current;
          (
            next ?? (previous?.isConnected ? previous : document.getElementById('workspace-main'))
          )?.focus();
        });
      }
      return { target, tag };
    },
    [seen, seenStorageKey, userID],
  );

  const fetchWindow = useCallback(
    async ({
      from,
      through,
      signal,
    }: {
      readonly from: string;
      readonly through: string;
      readonly signal?: AbortSignal;
    }): Promise<Toast[]> => {
      const items = await fetchTaskReminders({
        from,
        through,
        timezone,
        signal,
      });
      return items.map((reminder) => ({
        reminder,
        key: JSON.stringify([reminder.task_id, reminder.due_at]),
        due: Date.parse(reminder.due_at),
      }));
    },
    [timezone],
  );

  const { snapshot: data, broadcastDismissed } = useScheduledReminders<Toast>({
    userID,
    kind: 'tasks',
    timezone,
    queryKey: taskRemindersKey(userID, timezone),
    seen,
    fetchWindow,
    onRemoteDismiss: clearLocal,
  });

  const dismiss = useCallback(
    (key: string, restoreFocus = false) => {
      const due = activeRef.current.find((toast) => toast.key === key)?.due ?? seen.get(key);
      const { tag } = clearLocal(key, restoreFocus);
      broadcastDismissed(key);
      if (due !== undefined) {
        void upsertNotificationDismissals(queryClient, userID, [
          {
            item_id: taskReminderDismissalID(key),
            revision: String(due),
            ...(tag ? { notification_tag: tag } : {}),
          },
        ]);
      }
    },
    [broadcastDismissed, clearLocal, queryClient, seen, userID],
  );

  useEffect(() => {
    clearLocalHandlersByUser.set(userID, (key) => {
      clearLocal(key);
    });
    return () => {
      clearLocalHandlersByUser.delete(userID);
    };
  }, [userID, clearLocal]);

  // Mirror externally deleted followed-event/birthday notices into the
  // Notification Bell whenever active Tasks data is already in the query cache
  // (from visiting Tasks, IndexedDB hydration, or background warm-up) without
  // issuing any boot-time full-Tasks fetch. Cleared only on user switch / sign-out.
  useEffect(() => {
    const syncEventDeletedFromCache = () => {
      const cachedLists = queryClient.getQueriesData<Task[]>({
        queryKey: ['tasks', userID, 'list'],
      });
      let sawCompleteActiveList = false;
      const byID = new Map<string, Task>();
      for (const [qk, list] of cachedLists) {
        if (!Array.isArray(list)) continue;
        if ((qk[3] === 'board' || qk[3] === 'list') && qk.length === 5) {
          sawCompleteActiveList = true;
          for (const task of list) byID.set(task.id, task);
        }
      }
      if (!sawCompleteActiveList) return;
      publishTaskNotifications(
        userID,
        'event-deleted',
        buildEventDeletedTaskNotices([...byID.values()]),
      );
    };

    syncEventDeletedFromCache();
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' && event.type !== 'removed') return;
      const qk = event.query.queryKey;
      if (qk[0] === 'tasks' && qk[1] === userID && qk[2] === 'list') {
        syncEventDeletedFromCache();
      }
    });
    return () => {
      unsubscribe();
      clearTaskNotifications(userID, 'event-deleted');
    };
  }, [queryClient, userID]);

  useEffect(() => {
    publishActiveReminders(userID, active);
  }, [userID, active]);

  useEffect(
    () => () => {
      publishActiveReminders(userID, emptyReminders);
    },
    [userID],
  );

  // Immediately clear any live Task reminder toasts dismissed on another device
  // (or via Bell Dismiss all) and close their OS notifications.
  useEffect(() => {
    if (!dismissalsReady) return;
    let seenChanged = false;
    const clearedKeys = new Set<string>();
    const tagsToClose: string[] = [];
    const kept: Toast[] = [];
    for (const existing of activeRef.current) {
      const isDismissed =
        dismissedMap[taskReminderDismissalID(existing.key)] === String(existing.due);
      if (isDismissed) {
        clearedKeys.add(existing.key);
        presented.current.delete(existing.key);
        if (seen.delete(existing.key)) seenChanged = true;
        notifications.current.get(existing.key)?.close();
        notifications.current.delete(existing.key);
        const tag = taskNotificationTag(existing.reminder.task_id);
        if (tag) tagsToClose.push(tag);
        continue;
      }
      kept.push(existing);
    }
    for (const [key, due] of [...seen]) {
      if (dismissedMap[taskReminderDismissalID(key)] === String(due)) {
        seen.delete(key);
        presented.current.delete(key);
        seenChanged = true;
      }
    }
    if (seenChanged) writeSeenReminders(seenStorageKey, seen, userID);
    if (clearedKeys.size > 0) {
      pendingDesktop.current = pendingDesktop.current.filter((t) => !clearedKeys.has(t.key));
      activeRef.current = kept;
      setActive(kept);
    }
    if (tagsToClose.length > 0) {
      void closeNotificationsByTags(tagsToClose, userID);
    }
  }, [dismissalsReady, dismissedMap, seen, seenStorageKey, userID]);

  useEffect(() => {
    if (!data || !dismissalsReady) return;
    const { toasts, since, through, deliverDesktop } = data;
    const cutoff = Date.now() - maxCatchUp;
    const fresh: Toast[] = [];
    const desktopAlerts: Toast[] = [];
    const byKey = new Map<string, Toast>();
    for (const toast of toasts) {
      byKey.set(toast.key, toast);
    }
    let seenChanged = false;
    for (const [key, due] of seen) {
      if (due >= cutoff) continue;
      seen.delete(key);
      presented.current.delete(key);
      seenChanged = true;
    }
    for (const toast of toasts) {
      const { key, due } = toast;
      const isDismissed = dismissedMap[taskReminderDismissalID(key)] === String(due);
      if (due < cutoff || isDismissed || presented.current.has(key)) continue;
      if (!seen.has(key)) {
        seen.set(key, due);
        if (deliverDesktop) desktopAlerts.push(toast);
        seenChanged = true;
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
          latest.reminder.title !== existing.reminder.title ||
          latest.reminder.parent_title !== existing.reminder.parent_title ||
          latest.reminder.ref !== existing.reminder.ref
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
        if (seen.delete(existing.key)) seenChanged = true;
        notifications.current.get(existing.key)?.close();
        notifications.current.delete(existing.key);
        void closeNotificationsByTags([taskNotificationTag(existing.reminder.task_id)], userID);
        activeChanged = true;
        continue;
      }
      kept.push(existing);
    }
    if (clearedKeys.size > 0) {
      pendingDesktop.current = pendingDesktop.current.filter((t) => !clearedKeys.has(t.key));
    }
    if (seenChanged) writeSeenReminders(seenStorageKey, seen, userID);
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
    if (
      !inTabDesktop ||
      toShow.length === 0 ||
      !window.isSecureContext ||
      window.Notification?.permission !== 'granted'
    )
      return;
    for (const { reminder, key, due } of toShow) {
      if (dismissedMapRef.current[taskReminderDismissalID(key)] === String(due)) continue;
      try {
        const tag = taskNotificationTag(reminder.task_id);
        const notification = new Notification(title(reminder), {
          body: 'Task reminder',
          icon: NOTIFICATION_ICON_URL,
          tag: tag ?? undefined,
        });
        notification.onclose = () => notifications.current.delete(key);
        trackTabNotification(tag, notification, userID);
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
  }, [
    data,
    dismissalsReady,
    dismissedMap,
    inTabDesktop,
    webPush.ready,
    dismiss,
    navigate,
    seen,
    seenStorageKey,
    userID,
  ]);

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
    const root = document.documentElement;
    const syncOffset = () => {
      if (element.matches(':popover-open') && !element.hidden) {
        const rect = element.getBoundingClientRect();
        if (rect.height > 0) {
          root.style.setProperty('--task-tray-offset', `${Math.ceil(rect.height + 8)}px`);
          return;
        }
      }
      root.style.removeProperty('--task-tray-offset');
    };
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncOffset) : null;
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
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    return () => {
      observer.disconnect();
      resizeObserver?.disconnect();
      element.removeEventListener('toggle', syncOffset);
      root.style.removeProperty('--task-tray-offset');
      element.hidePopover?.();
    };
  }, [hasToasts]);

  return (
    <>
      <div role="status" className="sr-only">
        {!blockedByModal &&
          active.map(({ reminder, key }) => (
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
          if (
            event.relatedTarget instanceof HTMLElement &&
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            returnFocus.current = event.relatedTarget;
          }
        }}
      >
        {active.map(({ reminder, key }) => (
          <div
            key={key}
            className="task-reminder-toast"
            data-testid={`task-reminder-toast-${reminder.ref}`}
          >
            <div className="task-reminder-toast-body">
              <p className="task-reminder-toast-label">
                {reminder.parent_title
                  ? `Task reminder · ${reminder.parent_title}`
                  : 'Task reminder'}
              </p>
              <Link
                to="/tasks/$taskRef"
                params={{ taskRef: reminder.ref }}
                className="task-reminder-toast-link"
                onClick={(event) => {
                  if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey)
                    dismiss(key);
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
