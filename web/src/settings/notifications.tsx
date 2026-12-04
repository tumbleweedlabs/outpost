import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { SavedMark, SwitchRow, useSavedMarks } from '../components/ui/switch-row';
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
function usePreferencePatch(userID: string, onSaved: (key: string) => void) {
  const client = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery(userID));
  return useMutation({
    onSuccess: (_data, body) => onSaved(Object.keys(body)[0] ?? ''),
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

/**
 * A desktop-notification switch. It is on only when the setting is on and the
 * browser allows it; turning it on asks the browser first. When the browser
 * blocks notifications the switch is off and says how to allow them.
 */
function DesktopNotificationSwitch({ label, description, enabled, notifPermission, pending, saved, save }: {
  label: string; description: string; enabled: boolean; notifPermission: NotificationPermissionState;
  pending: boolean; saved: number; save: (on: boolean) => void;
}) {
  const { supported, permission, requesting, failed, request } = notifPermission;
  const unavailable = !supported || failed;
  const blocked = !unavailable && permission === 'denied';
  const note = unavailable ? 'This browser or connection can’t show desktop notifications.'
    : blocked ? 'Blocked by the browser. To allow it, set Notifications to Allow in the site settings next to the address bar.'
    : enabled && permission !== 'granted' ? 'On for your account, but this browser hasn’t allowed it yet. Turn it on to allow it here.'
    : undefined;
  return (
    <SwitchRow label={label} description={description} note={note}
      checked={enabled && permission === 'granted'} disabled={unavailable || blocked} busy={requesting || pending} saved={saved}
      onChange={(on) => {
        if (!on) save(false);
        else void request().then((granted) => { if (granted) save(true); });
      }} />
  );
}

function CalendarNotificationSettings({ userID, notifPermission }: { userID: string; notifPermission: NotificationPermissionState }) {
  const { data: prefs, isError } = useQuery(preferencesQuery(userID));
  const marks = useSavedMarks();
  const change = usePreferencePatch(userID, marks.saved);
  // Show a change while it saves, so the switch moves as soon as it is pressed.
  const [draft, setDraft] = useState<boolean | null>(null);
  return (
    <section id="calendar-reminders" className="settings-group notification-settings" aria-labelledby="calendar-notifications-title">
      <h2 id="calendar-notifications-title">Calendar</h2>
      <p className="muted">Reminders always show inside Outpost while a tab is open.</p>
      {isError && <p role="alert">Could not load notification settings.</p>}
      {prefs && <DesktopNotificationSwitch label="Desktop notifications"
        description="Also show reminders on your desktop, outside the browser."
        enabled={draft ?? prefs.calendar_desktop_notifications === true}
        notifPermission={notifPermission} pending={change.isPending} saved={marks.count('calendar_desktop_notifications')}
        save={(on) => {
          setDraft(on);
          change.mutate({ calendar_desktop_notifications: on }, { onSettled: () => setDraft(null) });
        }} />}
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
  const marks = useSavedMarks();
  const change = usePreferencePatch(userID, marks.saved);
  const badgeHelp = useId();
  // Show a change while it saves, so the control moves as soon as it is pressed.
  const [draft, setDraft] = useState<PreferencesPatch | null>(null);
  const save = (body: PreferencesPatch) => {
    setDraft(body);
    change.mutate(body, { onSettled: () => setDraft(null) });
  };
  const badgeMode = draft?.mail_badge_mode ?? prefs?.mail_badge_mode;
  const titleCount = draft?.mail_tab_title_count ?? prefs?.mail_tab_title_count;
  const desktop = draft?.mail_desktop_notifications ?? prefs?.mail_desktop_notifications;
  return (
    <section id="mail-notifications" className="settings-group notification-settings mail-notification-settings" aria-labelledby="mail-notifications-title">
      <h2 id="mail-notifications-title">Mail</h2>
      {prefs && <>
        <DesktopNotificationSwitch label="New mail notifications"
          description="Show a desktop notification when new mail reaches All Inboxes while an Outpost tab is open."
          enabled={desktop === true} notifPermission={notifPermission} pending={change.isPending}
          saved={marks.count('mail_desktop_notifications')}
          save={(on) => save({ mail_desktop_notifications: on })} />
        <SwitchRow label="Unread count in the tab title"
          description="The browser tab reads “(3) Mail | Outpost” while you have unread mail."
          checked={titleCount === true} busy={change.isPending} saved={marks.count('mail_tab_title_count')}
          onChange={(on) => save({ mail_tab_title_count: on })} />
        <fieldset className="mail-badge-choices" disabled={change.isPending} aria-describedby={badgeHelp}>
          <legend>Unread badge on the Mail icon</legend>
          {/* Beside the legend, not in it, so the group's name stays the same. */}
          <SavedMark count={marks.count('mail_badge_mode')} />
          <div className="mail-badge-options">
            {badgeChoices.map((choice) => (
              <label key={choice.value} className="mail-badge-choice">
                <input type="radio" name="mail_badge_mode" value={choice.value}
                  checked={badgeMode === choice.value}
                  onChange={() => save({ mail_badge_mode: choice.value })} />
                <span>{choice.label}</span>
              </label>
            ))}
          </div>
          <p id={badgeHelp} className="muted">Counts unread mail in All Inboxes.</p>
        </fieldset>
      </>}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}
