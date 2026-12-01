import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import { useMailAccounts } from '../settings/mail';
import { type MailMessageSummary, useMailFolders } from './api';
import { useMailShellSlots } from './shell-slots';
import { allInboxesUnread } from './unified-nav';

/**
 * Keeps the Email rail badge, the tab title count and new-mail desktop
 * notifications live on every page while an Outpost tab is open. The unread
 * count comes from the folder list, which the server keeps current by
 * pushing `mail.counts_updated` whenever new mail arrives.
 */
export function MailLiveHost({ userID }: { userID: string }) {
  const accountsQuery = useMailAccounts(userID);
  const foldersQuery = useMailFolders(userID);
  const { data: prefs } = useQuery(preferencesQuery(userID));

  const accounts = accountsQuery.data;
  const folders = foldersQuery.data;
  const unread = useMemo(
    () => (accounts && folders ? allInboxesUnread(accounts, folders) : undefined),
    [accounts, folders],
  );
  const badgeMode = prefs?.mail_badge_mode ?? 'count';
  const hasAuthWarning = useMemo(
    () => (accounts ?? []).some((a) => a.state === 'reauthorization_required'),
    [accounts],
  );

  useEffect(() => {
    useMailShellSlots.getState().setRailBadge({
      unreadCount: unread ?? 0,
      badgeMode,
      hasAuthWarning,
      titleUnreadCount: prefs?.mail_tab_title_count ? (unread ?? 0) : 0,
    });
  }, [unread, badgeMode, hasAuthWarning, prefs?.mail_tab_title_count]);

  useNewMailNotifications({
    userID,
    ready: unread !== undefined,
    revision: foldersQuery.dataUpdatedAt,
    enabled: prefs?.mail_desktop_notifications === true,
    grouping: prefs?.mail_conversation_grouping ?? true,
  });
  return null;
}

/** The tab title with the unread count in front when the User turned it on. */
export function mailTabTitle(title: string, unread: number): string {
  if (unread <= 0) return title;
  return `(${unread > 999 ? '999+' : unread}) ${title}`;
}

// How many separate notifications one batch of new mail may show. More than
// this becomes a single "N new messages" notification.
const maxSeparateNotifications = 3;
// How far back to look for new mail each time folder counts update.
const newestWindow = 20;

/**
 * Shows a desktop notification for each new unread message in All Inboxes
 * while the tab is open. It never asks for permission: the User grants it
 * from Settings → Notifications. Each time folder counts update it reads the
 * newest messages and notifies for unread ones it has not seen before. The
 * first read only remembers what is already there.
 */
function useNewMailNotifications({
  userID,
  ready,
  revision,
  enabled,
  grouping,
}: {
  userID: string;
  ready: boolean;
  revision: number;
  enabled: boolean;
  grouping: boolean;
}) {
  const navigate = useNavigate();
  // Messages this tab already knows about, and the newest arrival time among
  // them. Null until the first read after notifications turn on.
  const known = useRef<{ userID: string; ids: Set<string>; floor: string; truncated: boolean } | null>(null);
  const active = useRef({ enabled: false, userID: '', grouping: true });
  active.current = { enabled, userID, grouping };
  const queue = useRef(Promise.resolve());

  useEffect(() => () => {
    active.current = { enabled: false, userID: '', grouping: true };
  }, []);

  useEffect(() => {
    if (!enabled) {
      known.current = null;
      return;
    }
    if (known.current && known.current.userID !== userID) {
      known.current = null;
    }
    if (!ready) return;
    const runUserID = userID;
    queue.current = queue.current.then(async () => {
      if (!active.current.enabled || active.current.userID !== runUserID) return;
      let items: MailMessageSummary[];
      try {
        const page = requireData(
          await apiClient.GET('/api/v1/mail/messages', {
            params: { query: { view: 'all_inboxes', limit: newestWindow } },
          }),
        );
        items = page.items ?? [];
      } catch {
        return;
      }
      if (!active.current.enabled || active.current.userID !== runUserID) return;
      const seen = known.current?.userID === runUserID ? known.current : null;
      const newest = items.reduce((max, m) => (m.received_at > max ? m.received_at : max), seen?.floor ?? '');
      const truncated = items.length >= newestWindow;
      if (!seen) {
        known.current = { userID: runUserID, ids: new Set(items.map((m) => m.id)), floor: newest, truncated };
        return;
      }
      // When the inbox holds more than newestWindow messages, only mail that
      // arrived after what this tab already saw counts as new, so an old unread
      // message that slides into the window after a delete never shows as new.
      const fresh = items.filter((m) =>
        !m.is_read && !seen.ids.has(m.id) && (!seen.truncated || m.received_at >= seen.floor),
      );
      for (const m of items) seen.ids.add(m.id);
      seen.floor = newest;
      seen.truncated = seen.truncated || truncated;
      if (fresh.length === 0) return;
      if (!window.isSecureContext || window.Notification?.permission !== 'granted') return;
      const open = (targetID?: string) => {
        window.focus();
        void navigate({ to: '/mail', search: targetID ? { message: targetID } : {} });
      };
      if (fresh.length > maxSeparateNotifications) {
        showNotification(`${fresh.length} new messages`, 'New mail in All Inboxes', `outpost-mail-${runUserID}-batch`, () => open());
        return;
      }
      for (const m of fresh.reverse()) {
        const targetID = active.current.grouping && m.thread_id ? m.thread_id : m.id;
        showNotification(senderName(m), m.subject || '(no subject)', `outpost-mail-${m.id}`, () => open(targetID));
      }
    });
  }, [enabled, ready, revision, userID, navigate]);
}

function senderName(m: MailMessageSummary): string {
  return m.from?.name || m.from?.address || 'New message';
}

function showNotification(title: string, body: string, tag: string, onOpen: () => void) {
  try {
    const notification = new Notification(title, { body, tag });
    notification.onclick = (event) => {
      event.preventDefault();
      notification.close();
      onOpen();
    };
  } catch {
    // Some browsers expose the API but cannot construct tab notifications.
  }
}
