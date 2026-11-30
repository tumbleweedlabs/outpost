import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { savePreferences } from './save-preferences';
import '../calendar/calendar.css';

export function NotificationSettings({ userID }: { userID: string }) {
  const client = useQueryClient();
  const { data: prefs, isError } = useQuery(preferencesQuery(userID));
  const supported = window.isSecureContext && typeof window.Notification?.requestPermission === 'function';
  const [permission, setPermission] = useState<NotificationPermission>(supported ? Notification.permission : 'default');
  const [requesting, setRequesting] = useState(false);
  const [permissionError, setPermissionError] = useState(false);
  const change = useMutation({
    mutationFn: async (enable: boolean) => {
      if (!prefs) return;
      await savePreferences(client, userID, await apiClient.PATCH('/api/v1/me/preferences', {
        body: { calendar_desktop_notifications: enable }, params: { header: { 'If-Match': prefs.etag } },
      }), 'Preferences changed in another session. Try again.');
    },
  });
  useEffect(() => {
    if (!supported) return;
    const refreshPermission = () => setPermission(Notification.permission);
    window.addEventListener('focus', refreshPermission);
    return () => window.removeEventListener('focus', refreshPermission);
  }, [supported]);

  async function enableNotifications() {
    setPermissionError(false);
    setRequesting(true);
    try {
      const result = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
      setPermission(result);
      if (result === 'granted') change.mutate(true);
    } catch {
      setPermissionError(true);
    } finally {
      setRequesting(false);
    }
  }

  const enabled = prefs?.calendar_desktop_notifications === true;
  return (
    <section className="settings-group" aria-labelledby="calendar-notifications-title">
      <h2 id="calendar-notifications-title">Calendar reminders</h2>
      <p>Outpost shows reminders in the app while a tab is open. You can also receive desktop notifications.</p>
      <p role="status">
        {isError ? 'Could not load notification settings.'
          : !supported || permissionError ? 'Desktop notifications are unavailable in this browser or connection.'
          : permission === 'denied' ? 'Desktop notifications are blocked in your browser’s site settings.'
          : enabled && permission === 'granted' ? 'Desktop notifications are on.'
          : 'Desktop notifications are off.'}
      </p>
      {prefs && <div className="calendar-event-actions">
        {supported && permission !== 'denied' && (!enabled || permission !== 'granted') &&
          <button type="button" className="secondary-button" disabled={requesting || change.isPending}
            onClick={() => void enableNotifications()}>Enable desktop notifications</button>}
        {enabled && <button type="button" className="secondary-button" disabled={requesting || change.isPending}
          onClick={() => change.mutate(false)}>Disable desktop notifications</button>}
      </div>}
      {change.error && <p role="alert">{change.error.message}</p>}
    </section>
  );
}
