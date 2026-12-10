import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { calendarsQuery as userCalendarsQuery } from '../calendar/calendars-query';
import type { TimeFormat, WeekStart } from '../calendar/dates';
import { getDefaultCalendarID, getWritableCalendars } from '../calendar/event-actions';
import { CalendarImportDialog } from '../calendar/import-dialog';
import { calendarTimeZones } from '../calendar/time-zones';
import { webcalHandlerTemplate } from '../calendar/webcal';
import { SettingName, SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import { savePreferences } from './save-preferences';
import '../calendar/calendar.css';
import './calendar.css';
import './settings.css';

type CalendarPreferencePatch = Pick<
  components['schemas']['PreferencePatch'],
  | 'calendar_week_start'
  | 'calendar_time_format'
  | 'calendar_timezone'
  | 'calendar_birthdays_enabled'
  | 'calendar_birthdays_dav_exposed'
  | 'calendar_tasks_enabled'
  | 'calendar_tasks_dav_exposed'
  | 'calendar_default_id'
  | 'calendar_auto_apply_trusted_mail_updates'
>;

const WEBCAL_HANDLER_STORAGE_KEY = 'outpost.protocolHandler.webcal';

type NavigatorWithUnregister = Navigator & {
  unregisterProtocolHandler?: (scheme: string, url: string) => void;
};

type WebcalHandlerState = 'idle' | 'remembered' | 'requested' | 'removed' | 'blocked' | 'unregister_failed';

function readWebcalHandlerStored(): boolean {
  try {
    return window.localStorage.getItem(WEBCAL_HANDLER_STORAGE_KEY) === 'requested';
  } catch {
    return false;
  }
}

function writeWebcalHandlerStored(requested: boolean): void {
  try {
    if (requested) window.localStorage.setItem(WEBCAL_HANDLER_STORAGE_KEY, 'requested');
    else window.localStorage.removeItem(WEBCAL_HANDLER_STORAGE_KEY);
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

function WebcalHandlerSetting() {
  const isSecure = typeof window !== 'undefined' && window.isSecureContext;
  const hasRegister = typeof navigator !== 'undefined' && typeof navigator.registerProtocolHandler === 'function';
  const supported = isSecure && hasRegister;
  const canUnregister = supported && typeof (navigator as NavigatorWithUnregister).unregisterProtocolHandler === 'function';

  const [state, setState] = useState<WebcalHandlerState>(() => (readWebcalHandlerStored() ? 'remembered' : 'idle'));

  function registerHandler() {
    if (!supported) return;
    try {
      navigator.registerProtocolHandler('webcal', webcalHandlerTemplate(window.location.origin));
      writeWebcalHandlerStored(true);
      setState('requested');
    } catch {
      setState('blocked');
    }
  }

  function unregisterHandler() {
    const unregister = (navigator as NavigatorWithUnregister).unregisterProtocolHandler;
    if (!supported || typeof unregister !== 'function') return;
    try {
      unregister.call(navigator, 'webcal', webcalHandlerTemplate(window.location.origin));
      writeWebcalHandlerStored(false);
      setState('removed');
    } catch {
      setState('unregister_failed');
    }
  }

  let statusText = '';
  let errorText = '';
  if (!supported) {
    statusText = !isSecure
      ? 'Registering a calendar link handler requires HTTPS. Open Outpost over HTTPS, or pick your default calendar app in your browser’s settings.'
      : 'This browser does not let websites register as calendar link handlers. Pick your default calendar app in your browser’s or system’s settings.';
  } else if (state === 'blocked') {
    errorText =
      'Your browser blocked registering Outpost for calendar links. Open Protocol handlers in your browser’s settings (chrome://settings/handlers in Chromium browsers) to allow it.';
  } else if (state === 'unregister_failed') {
    errorText =
      'Could not remove the handler from here. Open Protocol handlers in your browser’s settings (chrome://settings/handlers in Chromium browsers) and remove Outpost.';
  } else if (state === 'requested') {
    statusText =
      'Browser confirmation requested. Allow the prompt if it appeared — if nothing popped up, Outpost may already be set or blocked in your browser’s protocol handler settings.';
  } else if (state === 'remembered') {
    statusText =
      'You requested this in this browser. Browsers do not tell websites whether a handler is still active — check your browser’s protocol handler settings if calendar links do not open in Outpost.';
  } else if (state === 'removed') {
    statusText = 'Removed Outpost as this browser’s handler for calendar links.';
  } else {
    statusText =
      'Browsers do not tell websites whether Outpost is already your default calendar link handler. Select the button above and allow the browser prompt.';
  }

  return (
    <section
      id="webcal-handler"
      className="settings-group"
      aria-labelledby="calendar-handler-title"
      data-testid="calendar-handler-setting"
    >
      <h2 id="calendar-handler-title">Default calendar link handler</h2>
      <p className="muted settings-help">
        Open <code>webcal:</code> links in this browser with Outpost Calendar subscriptions.
      </p>
      <div className="account-actions">
        <button
          type="button"
          className="secondary-button"
          data-testid="calendar-handler-register"
          disabled={!supported}
          onClick={registerHandler}
        >
          Use Outpost for calendar links
        </button>
        {canUnregister && (state === 'requested' || state === 'remembered') && (
          <button
            type="button"
            className="secondary-button"
            data-testid="calendar-handler-unregister"
            onClick={unregisterHandler}
          >
            Remove handler
          </button>
        )}
      </div>
      {errorText ? (
        <p role="alert" className="inline-error settings-help" data-testid="calendar-handler-status">
          {errorText}
        </p>
      ) : (
        <p role="status" className="muted settings-help" data-testid="calendar-handler-status">
          {statusText}
        </p>
      )}
      <p className="muted settings-help" data-testid="calendar-handler-undo">
        To undo, open <code>chrome://settings/handlers</code> (or search for “Protocol handlers” in your browser’s
        settings) and remove Outpost.
      </p>
    </section>
  );
}

export function CalendarSettings({ userID }: { userID: string }) {
  const client = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs, isError } = useQuery(options);
  const calendarsQuery = useQuery(userCalendarsQuery(userID));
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
      if (
        'calendar_birthdays_enabled' in body
        || 'calendar_birthdays_dav_exposed' in body
        || 'calendar_tasks_enabled' in body
        || 'calendar_tasks_dav_exposed' in body
      ) {
        void client.invalidateQueries({ queryKey: ['dav-setup', userID] });
      }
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
  const birthdaysEnabled = draft.calendar_birthdays_enabled ?? prefs?.calendar_birthdays_enabled ?? true;
  const birthdaysDAVExposed = draft.calendar_birthdays_dav_exposed ?? prefs?.calendar_birthdays_dav_exposed ?? true;
  const tasksEnabled = draft.calendar_tasks_enabled ?? prefs?.calendar_tasks_enabled ?? true;
  const tasksDAVExposed = draft.calendar_tasks_dav_exposed ?? prefs?.calendar_tasks_dav_exposed ?? true;
  const autoApplyTrustedMailUpdates =
    draft.calendar_auto_apply_trusted_mail_updates ?? prefs?.calendar_auto_apply_trusted_mail_updates ?? false;
  const [importOpen, setImportOpen] = useState(false);
  const importButton = useRef<HTMLButtonElement>(null);
  const retry = useRef<{ body: string; key: string } | undefined>(undefined);

  function retryKey(body: object) {
    const serialized = JSON.stringify(body);
    if (retry.current?.body !== serialized) retry.current = { body: serialized, key: newIdempotencyKey() };
    return retry.current.key;
  }

  const writableCalendars = useMemo(() => getWritableCalendars(calendarsQuery.data ?? []), [calendarsQuery.data]);
  const fallbackCalendarID = useMemo(() => getDefaultCalendarID(calendarsQuery.data ?? []), [calendarsQuery.data]);
  const fallbackCalendarName = writableCalendars.find((calendar) => calendar.id === fallbackCalendarID)?.name;
  const savedDefaultID = prefs?.calendar_default_id ?? '';
  const validSavedDefault = savedDefaultID !== '' && writableCalendars.some((calendar) => calendar.id === savedDefaultID)
    ? savedDefaultID
    : '';
  const defaultCalendarID = draft.calendar_default_id ?? validSavedDefault;

  const weekStartID = useId();
  const timeFormatID = useId();
  const timeZoneID = useId();
  const defaultCalendarFieldID = useId();

  const calendarsSectionError = Boolean(
    change.error && change.variables && (
      'calendar_default_id' in change.variables
      || 'calendar_birthdays_enabled' in change.variables
      || 'calendar_birthdays_dav_exposed' in change.variables
      || 'calendar_tasks_enabled' in change.variables
      || 'calendar_tasks_dav_exposed' in change.variables
    ),
  );
  const invitationsSectionError = Boolean(
    change.error && change.variables && 'calendar_auto_apply_trusted_mail_updates' in change.variables,
  );
  const displaySectionError = Boolean(change.error && !calendarsSectionError && !invitationsSectionError);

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
        {displaySectionError && change.error && <p className="inline-error" role="alert">{change.error.message}</p>}
      </section>

      <section className="settings-group" aria-labelledby="settings-calendar-calendars">
        <h2 id="settings-calendar-calendars">Calendars</h2>
        <div id="calendar-default" className="account-field">
          <SettingName htmlFor={defaultCalendarFieldID} saved={marks.count('calendar_default_id')}>Default calendar</SettingName>
          <select
            id={defaultCalendarFieldID}
            data-testid="calendar-default-select"
            value={defaultCalendarID}
            disabled={!prefs || calendarsQuery.isPending || calendarsQuery.isError}
            onChange={(event) => save({ calendar_default_id: event.currentTarget.value })}
          >
            <option value="">Automatic</option>
            {writableCalendars.map((calendar) => (
              <option key={calendar.id} value={calendar.id}>{calendar.name}</option>
            ))}
          </select>
          <p className="muted settings-help">
            {fallbackCalendarName
              ? `Used for new events (currently ${fallbackCalendarName} when Automatic). Email invites you answer save here too when it is a local calendar; otherwise they use the calendar you last picked.`
              : 'Used for new events. Email invites you answer save here too when it is a local calendar; otherwise they use the calendar you last picked.'}
          </p>
          {calendarsQuery.isError && <p role="alert" className="inline-error">Could not load calendars.</p>}
        </div>
        <div className="calendar-virtual-group">
          <div id="calendar-birthdays">
            <SwitchRow
              label="Show Birthdays calendar"
              description="Display birthdays from your Contacts as a read-only calendar."
              checked={birthdaysEnabled}
              disabled={!prefs}
              saved={marks.count('calendar_birthdays_enabled')}
              onChange={(on) => save({ calendar_birthdays_enabled: on })}
            />
          </div>
          <div id="calendar-birthdays-dav" className="calendar-nested-switch">
            <SwitchRow
              label={<><span aria-hidden="true">Show on other devices</span><span className="sr-only">Show on other devices: Birthdays</span></>}
              description={birthdaysEnabled
                ? 'Include Birthdays as a read-only calendar in CalDAV apps such as Apple Calendar, DAVx⁵ or Thunderbird.'
                : 'Turn on the Birthdays calendar first to show it on other devices.'}
              checked={birthdaysDAVExposed}
              disabled={!prefs || !birthdaysEnabled}
              saved={marks.count('calendar_birthdays_dav_exposed')}
              onChange={(on) => save({ calendar_birthdays_dav_exposed: on })}
            />
          </div>
        </div>
        <div className="calendar-virtual-group">
          <div id="calendar-tasks">
            <SwitchRow
              label="Show Tasks calendar"
              description="Display tasks with due dates from Tasks as a read-only calendar."
              checked={tasksEnabled}
              disabled={!prefs}
              saved={marks.count('calendar_tasks_enabled')}
              onChange={(on) => save({ calendar_tasks_enabled: on })}
            />
          </div>
          <div id="calendar-tasks-dav" className="calendar-nested-switch">
            <SwitchRow
              label={<><span aria-hidden="true">Show on other devices</span><span className="sr-only">Show on other devices: Tasks</span></>}
              description={tasksEnabled
                ? 'Include Tasks as a read-only calendar in CalDAV apps such as Apple Calendar, DAVx⁵ or Thunderbird.'
                : 'Turn on the Tasks calendar first to show it on other devices.'}
              checked={tasksDAVExposed}
              disabled={!prefs || !tasksEnabled}
              saved={marks.count('calendar_tasks_dav_exposed')}
              onChange={(on) => save({ calendar_tasks_dav_exposed: on })}
            />
          </div>
        </div>
        {calendarsSectionError && change.error && <p className="inline-error" role="alert">{change.error.message}</p>}
      </section>

      <section
        className="settings-group"
        aria-labelledby="settings-calendar-invitations"
        data-testid="calendar-invitations-section"
      >
        <h2 id="settings-calendar-invitations">Email invitations</h2>
        <div id="calendar-auto-apply-trusted-mail-updates">
          <SwitchRow
            label="Automatically apply trusted invite updates"
            description="Apply verified email updates, cancellations, and guest replies automatically to events already in your local Calendars. Brand-new invites and time proposals wait for your review."
            checked={autoApplyTrustedMailUpdates}
            disabled={!prefs}
            saved={marks.count('calendar_auto_apply_trusted_mail_updates')}
            onChange={(on) => save({ calendar_auto_apply_trusted_mail_updates: on })}
          />
        </div>
        {invitationsSectionError && change.error && <p className="inline-error" role="alert">{change.error.message}</p>}
      </section>

      <section
        id="calendar-import"
        className="settings-group"
        aria-labelledby="settings-calendar-import"
        data-testid="calendar-import-section"
      >
        <h2 id="settings-calendar-import">Import</h2>
        <p className="muted settings-help">
          Import events from an iCalendar (<code>.ics</code>) file into an existing calendar or a new local calendar.
        </p>
        <div className="account-actions">
          <button
            ref={importButton}
            type="button"
            className="secondary-button"
            disabled={calendarsQuery.isPending}
            onClick={() => setImportOpen(true)}
          >
            Import events
          </button>
        </div>
        <CalendarImportDialog
          open={importOpen}
          userID={userID}
          calendars={writableCalendars}
          onClose={() => {
            setImportOpen(false);
            importButton.current?.focus();
          }}
          retryKey={retryKey}
        />
      </section>

      <WebcalHandlerSetting />

      <p className="muted settings-help calendar-settings-links">
        Manage synced accounts, subscriptions, and CalDAV in <Link to="/settings/calendar-contacts">Calendar &amp; Contacts</Link>,
        and reminder alerts in <Link to="/settings/notifications">Notifications</Link>.
      </p>
    </>
  );
}
