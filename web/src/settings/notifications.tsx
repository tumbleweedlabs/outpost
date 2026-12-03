import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { useDriveCapabilities } from '../drive/uploads';
import type { MailBadgeMode } from '../mail/shell-slots';
import { savePreferences } from './save-preferences';
import '../calendar/calendar.css';
import './notifications.css';

type PreferencesPatch = components['schemas']['PreferencePatch'];

/** Saves one change to the User's preferences with the current ETag. */
function usePreferencePatch(userID: string) {
  const client = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery(userID));
  return useMutation({
    mutationFn: async (body: PreferencesPatch) => {
      const current = client.getQueryData(preferencesQuery(userID).queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(client, userID, await apiClient.PATCH('/api/v1/me/preferences', {
        body, params: { header: { 'If-Match': current.etag } },
      }), 'Preferences changed in another session. Try again.');
    },
  });
}

type NotificationPermissionState = ReturnType<typeof useNotificationPermission>;

/**
 * The browser's permission for desktop notifications. It asks only when the
 * User presses a button, never when the page loads.
 */
function useNotificationPermission() {
  const supported = window.isSecureContext && typeof window.Notification?.requestPermission === 'function';
  const [permission, setPermission] = useState<NotificationPermission>(supported ? Notification.permission : 'default');
  const [requesting, setRequesting] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!supported) return;
    const refreshPermission = () => setPermission(Notification.permission);
    window.addEventListener('focus', refreshPermission);
    return () => window.removeEventListener('focus', refreshPermission);
  }, [supported]);

  async function request(): Promise<boolean> {
    setFailed(false);
    setRequesting(true);
    try {
      const result = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
      setPermission(result);
      return result === 'granted';
    } catch {
      setFailed(true);
      return false;
    } finally {
      setRequesting(false);
    }
  }
  return { supported, permission, requesting, failed, request };
}

export function NotificationSettings({ userID }: { userID: string }) {
  const { data: capabilities } = useDriveCapabilities(userID);
  const notifPermission = useNotificationPermission();
  return (
    <>
      <CalendarNotificationSettings userID={userID} notifPermission={notifPermission} />
      {capabilities?.features.mail && <MailNotificationSettings userID={userID} notifPermission={notifPermission} />}
    </>
  );
}

function CalendarNotificationSettings({ userID, notifPermission }: { userID: string; notifPermission: NotificationPermissionState }) {
  const { data: prefs, isError } = useQuery(preferencesQuery(userID));
  const { supported, permission, requesting, failed, request } = notifPermission;
  const change = usePreferencePatch(userID);

  const enabled = prefs?.calendar_desktop_notifications === true;
  return (
    <section id="calendar-reminders" className="settings-group" aria-labelledby="calendar-notifications-title">
      <h2 id="calendar-notifications-title">Calendar reminders</h2>
      <p>Outpost shows reminders in the app while a tab is open. You can also receive desktop notifications.</p>
      <p role="status">
        {isError ? 'Could not load notification settings.'
          : !supported || failed ? 'Desktop notifications are unavailable in this browser or connection.'
          : permission === 'denied' ? 'Desktop notifications are blocked in your browser’s site settings.'
          : enabled && permission === 'granted' ? 'Desktop notifications are on.'
          : 'Desktop notifications are off.'}
      </p>
      {prefs && <div className="calendar-event-actions">
        {supported && permission !== 'denied' && (!enabled || permission !== 'granted') &&
          <button type="button" className="secondary-button" disabled={requesting || change.isPending}
            onClick={() => void request().then((granted) => granted && change.mutate({ calendar_desktop_notifications: true }))}>
            Enable desktop notifications</button>}
        {enabled && <button type="button" className="secondary-button" disabled={requesting || change.isPending}
          onClick={() => change.mutate({ calendar_desktop_notifications: false })}>Disable desktop notifications</button>}
      </div>}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}

const badgeChoices: { value: MailBadgeMode; label: string }[] = [
  { value: 'count', label: 'Count' },
  { value: 'dot', label: 'Dot' },
  { value: 'off', label: 'Off' },
];

function MailNotificationSettings({ userID, notifPermission }: { userID: string; notifPermission: NotificationPermissionState }) {
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const { supported, permission, requesting, failed, request } = notifPermission;
  const change = usePreferencePatch(userID);
  const badgeHelp = useId();
  const titleHelp = useId();

  const enabled = prefs?.mail_desktop_notifications === true;
  const busy = requesting || change.isPending;
  // Show a change while it saves, so the control moves as soon as it is pressed.
  const [draft, setDraft] = useState<PreferencesPatch | null>(null);
  const badgeMode = draft?.mail_badge_mode ?? prefs?.mail_badge_mode;
  const titleCount = draft?.mail_tab_title_count ?? prefs?.mail_tab_title_count;
  const saveDisplay = (body: PreferencesPatch) => {
    setDraft(body);
    change.mutate(body, { onSettled: () => setDraft(null) });
  };
  return (
    <section id="mail-notifications" className="settings-group mail-notification-settings" aria-labelledby="mail-notifications-title">
      <h2 id="mail-notifications-title">Email</h2>
      {prefs && <>
        <fieldset className="mail-badge-choices" disabled={change.isPending} aria-describedby={badgeHelp}>
          <legend>Unread badge on the Email icon</legend>
          {badgeChoices.map((choice) => (
            <label key={choice.value} className="mail-badge-choice">
              <input type="radio" name="mail_badge_mode" value={choice.value}
                checked={badgeMode === choice.value}
                onChange={() => saveDisplay({ mail_badge_mode: choice.value })} />
              <span>{choice.label}</span>
            </label>
          ))}
        </fieldset>
        <p id={badgeHelp} className="muted">Counts unread mail in All Inboxes.</p>
        <label className="check-field">
          <input type="checkbox" role="switch" checked={titleCount === true} disabled={change.isPending}
            aria-describedby={titleHelp}
            onChange={(event) => saveDisplay({ mail_tab_title_count: event.currentTarget.checked })} />
          <span>Show the unread count in the tab title</span>
        </label>
        <p id={titleHelp} className="muted">The browser tab reads “(3) Mail | Outpost” while you have unread mail.</p>
        <h3>New mail notifications</h3>
        <p>Outpost can show a desktop notification when new mail reaches All Inboxes while an Outpost tab is open.</p>
        <p role="status">
          {!supported || failed ? 'New mail notifications are unavailable in this browser or connection.'
            : permission === 'denied' ? 'New mail notifications are blocked in your browser’s site settings.'
            : enabled && permission === 'granted' ? 'New mail notifications are on.'
            : 'New mail notifications are off.'}
        </p>
        <div className="calendar-event-actions">
          {supported && permission !== 'denied' && (!enabled || permission !== 'granted') &&
            <button type="button" className="secondary-button" disabled={busy}
              onClick={() => void request().then((granted) => granted && change.mutate({ mail_desktop_notifications: true }))}>
              Turn on new mail notifications</button>}
          {enabled && <button type="button" className="secondary-button" disabled={busy}
            onClick={() => change.mutate({ mail_desktop_notifications: false })}>Turn off new mail notifications</button>}
        </div>
      </>}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}
