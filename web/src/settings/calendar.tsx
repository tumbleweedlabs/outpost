import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import type { TimeFormat, WeekStart } from '../calendar/dates';
import { calendarTimeZones } from '../calendar/time-zones';
import { SettingName, SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import { savePreferences } from './save-preferences';
import './calendar.css';

type CalendarPreferencePatch = Pick<
  components['schemas']['PreferencePatch'],
  'calendar_week_start' | 'calendar_time_format' | 'calendar_timezone' | 'calendar_birthdays_hidden'
>;

export function CalendarSettings({ userID }: { userID: string }) {
  const client = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs, isError } = useQuery(options);
  const marks = useSavedMarks();
  // Show each pick immediately while sequential mutations commit with the latest ETag.
  const [draft, setDraft] = useState<CalendarPreferencePatch>({});
  const mutationKey = ['settings', 'calendar', userID];
  const change = useMutation({
    mutationKey,
    scope: { id: mutationKey.join(':') },
    mutationFn: async (body: CalendarPreferencePatch) => {
      const current = client.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        client,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          body,
          params: { header: { 'If-Match': current.etag } },
        }),
        'Calendar preferences changed in another session. Try again.',
      );
    },
    onSuccess: (_data, body) => {
      for (const key of Object.keys(body)) marks.saved(key);
    },
    onError: () => {
      setDraft({});
    },
    onSettled: () => {
      if (client.isMutating({ mutationKey }) <= 1) setDraft({});
    },
  });

  const browserZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);
  const savedZone = prefs?.calendar_timezone ?? '';
  const timeZones = useMemo(() => calendarTimeZones(browserZone, savedZone), [browserZone, savedZone]);

  const weekStart: WeekStart = draft.calendar_week_start ?? prefs?.calendar_week_start ?? 'sunday';
  const timeFormat: TimeFormat = draft.calendar_time_format ?? prefs?.calendar_time_format ?? '12h';
  const timeZone = draft.calendar_timezone ?? savedZone;
  const birthdaysHidden = draft.calendar_birthdays_hidden ?? prefs?.calendar_birthdays_hidden ?? false;

  const weekStartID = useId();
  const timeFormatID = useId();
  const timeZoneID = useId();

  function save(patch: CalendarPreferencePatch) {
    setDraft((current) => ({ ...current, ...patch }));
    change.mutate(patch);
  }

  return (
    <>
      <section className="settings-group calendar-settings" data-testid="calendar-settings" aria-labelledby="settings-calendar-display">
        <h2 id="settings-calendar-display">Display</h2>
        {isError && <p role="alert">Could not load Calendar preferences.</p>}
        <div className="calendar-settings-fields">
          <div id="calendar-week-start" className="account-field">
            <SettingName htmlFor={weekStartID} saved={marks.count('calendar_week_start')}>Week starts on</SettingName>
            <select
              id={weekStartID}
              value={weekStart}
              disabled={!prefs}
              onChange={(event) => save({ calendar_week_start: event.currentTarget.value === 'monday' ? 'monday' : 'sunday' })}
            >
              <option value="sunday">Sunday</option>
              <option value="monday">Monday</option>
            </select>
          </div>
          <div id="calendar-time-format" className="account-field">
            <SettingName htmlFor={timeFormatID} saved={marks.count('calendar_time_format')}>Time format</SettingName>
            <select
              id={timeFormatID}
              value={timeFormat}
              disabled={!prefs}
              onChange={(event) => save({ calendar_time_format: event.currentTarget.value === '24h' ? '24h' : '12h' })}
            >
              <option value="12h">12 hour</option>
              <option value="24h">24 hour</option>
            </select>
          </div>
          <div id="calendar-time-zone" className="account-field calendar-settings-zone">
            <SettingName htmlFor={timeZoneID} saved={marks.count('calendar_timezone')}>Time zone</SettingName>
            <select
              id={timeZoneID}
              value={timeZone}
              disabled={!prefs}
              onChange={(event) => save({ calendar_timezone: event.currentTarget.value })}
            >
              <option value="">Browser ({browserZone})</option>
              {timeZones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
            </select>
          </div>
        </div>
        {change.error && <p className="inline-error" role="alert">{change.error.message}</p>}
      </section>

      <section id="calendar-birthdays" className="settings-group" aria-labelledby="settings-calendar-calendars">
        <h2 id="settings-calendar-calendars">Calendars</h2>
        <SwitchRow
          label="Show Birthdays calendar"
          description="Display birthdays from your Contacts as a read-only calendar."
          checked={!birthdaysHidden}
          disabled={!prefs}
          saved={marks.count('calendar_birthdays_hidden')}
          onChange={(on) => save({ calendar_birthdays_hidden: !on })}
        />
      </section>

      <p className="muted settings-help calendar-settings-links">
        Manage synced accounts, subscriptions, and CalDAV in <Link to="/settings/calendar-contacts">Calendar &amp; Contacts</Link>,
        and reminder alerts in <Link to="/settings/notifications">Notifications</Link>.
      </p>
    </>
  );
}
