import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { TimeZoneField } from '../calendar/time-zone-field';
import { calendarTimeZones, zoneLabel } from '../calendar/time-zones';
import { SettingName, useSavedMarks } from '../components/ui/switch-row';
import {
  formatDateTime,
  formatMinutesOfDay,
  formatNumericDate,
  formatShortDate,
  formatTime,
  getBrowserTimeZone,
  parseDateFormat,
  parseTimeFormat,
  parseWeekStart,
  setDateTimePreferences,
  type DateFormat,
  type TimeFormat,
  type WeekStart,
} from '../lib/date-time';
import { useNow } from '../lib/use-now';
import { savePreferences } from './save-preferences';
import './date-time.css';
import './settings.css';

type DateTimePreferencePatch = Pick<
  components['schemas']['PreferencePatch'],
  'calendar_timezone' | 'calendar_time_format' | 'calendar_week_start' | 'date_format'
>;

// Unambiguous civil sample date (month 12, day 9) so MM/DD vs DD/MM is immediately obvious.
const SAMPLE_DATE = '2026-12-09';
const SAMPLE_MINUTES = 14 * 60 + 30;

export function DateTimeSettings({ userID }: { userID: string }) {
  const client = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs, isError } = useQuery(options);
  const marks = useSavedMarks();
  // Show each pick immediately while sequential mutations commit with the latest ETag.
  const [draft, setDraft] = useState<DateTimePreferencePatch>({});
  const mutationKey = ['settings', 'date-time', userID];

  const change = useMutation({
    mutationKey,
    scope: { id: mutationKey.join(':') },
    mutationFn: async (body: DateTimePreferencePatch) => {
      const current = client.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      const saved = await savePreferences(
        client,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          body,
          params: { header: { 'If-Match': current.etag } },
        }),
        'Date & time preferences changed in another session. Try again.',
      );
      setDateTimePreferences(saved);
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

  const browserZone = useMemo(() => getBrowserTimeZone(), []);
  const savedZone = prefs?.calendar_timezone ?? '';
  const timeZones = useMemo(
    () => calendarTimeZones(browserZone, savedZone),
    [browserZone, savedZone],
  );

  const timeZone = draft.calendar_timezone ?? savedZone;
  const dateFormat: DateFormat = parseDateFormat(draft.date_format ?? prefs?.date_format);
  const timeFormat: TimeFormat = parseTimeFormat(
    draft.calendar_time_format ?? prefs?.calendar_time_format,
  );
  const weekStart: WeekStart = parseWeekStart(
    draft.calendar_week_start ?? prefs?.calendar_week_start,
  );

  const now = useNow(timeZone || browserZone);

  const dateFormatID = useId();
  const timeFormatID = useId();
  const weekStartID = useId();
  const previewTitleID = useId();

  const zoneSectionError = Boolean(
    change.error && change.variables && 'calendar_timezone' in change.variables,
  );
  const formatsSectionError = Boolean(change.error && !zoneSectionError);

  const dateFormatOptions = useMemo(() => {
    const autoShort = formatShortDate(SAMPLE_DATE, { dateFormat: 'auto' });
    const autoNumeric = formatNumericDate(SAMPLE_DATE, { dateFormat: 'auto' });
    const mdyShort = formatShortDate(SAMPLE_DATE, { dateFormat: 'mdy' });
    const mdyNumeric = formatNumericDate(SAMPLE_DATE, { dateFormat: 'mdy' });
    const dmyShort = formatShortDate(SAMPLE_DATE, { dateFormat: 'dmy' });
    const dmyNumeric = formatNumericDate(SAMPLE_DATE, { dateFormat: 'dmy' });
    const ymdNumeric = formatNumericDate(SAMPLE_DATE, { dateFormat: 'ymd' });
    return [
      { value: 'auto' as const, label: `Auto — Browser default (${autoShort} · ${autoNumeric})` },
      { value: 'mdy' as const, label: `MM/DD/YYYY (${mdyShort} · ${mdyNumeric})` },
      { value: 'dmy' as const, label: `DD/MM/YYYY (${dmyShort} · ${dmyNumeric})` },
      { value: 'ymd' as const, label: `YYYY-MM-DD (${ymdNumeric})` },
    ];
  }, []);

  const timeFormat12Label = useMemo(
    () => `12-hour (${formatMinutesOfDay(SAMPLE_MINUTES, { timeFormat: '12h' })})`,
    [],
  );
  const timeFormat24Label = useMemo(
    () => `24-hour (${formatMinutesOfDay(SAMPLE_MINUTES, { timeFormat: '24h' })})`,
    [],
  );

  const previewPrefs = useMemo(
    () => ({ timezone: timeZone, dateFormat, timeFormat, weekStart }),
    [timeZone, dateFormat, timeFormat, weekStart],
  );

  function save(patch: DateTimePreferencePatch) {
    setDraft((current) => ({ ...current, ...patch }));
    change.mutate(patch);
  }

  return (
    <>
      <section
        className="settings-group date-time-settings"
        data-testid="date-time-settings"
        aria-labelledby="settings-date-time-zone"
      >
        <h2 id="settings-date-time-zone">Time zone</h2>
        <p className="muted settings-help">
          Used across Calendar, Mail, Tasks, Notes, and reminders. Leave on browser auto-detect to
          follow this device’s time zone.
        </p>
        {isError && <p role="alert">Could not load Date &amp; time preferences.</p>}
        <div id="date-time-zone" className="account-field date-time-zone">
          <TimeZoneField
            label="Time zone"
            labelNode={(htmlFor) => (
              <SettingName htmlFor={htmlFor} saved={marks.count('calendar_timezone')}>
                Time zone
              </SettingName>
            )}
            emptyLabel={`Browser auto-detect (${zoneLabel(browserZone)})`}
            emptySublabel={browserZone}
            emptyKeywords={`browser auto-detect auto detect automatic default local ${browserZone} ${zoneLabel(browserZone)}`}
            showEmptyOnClear
            inputTestID="date-time-zone-input"
            value={timeZone}
            zones={timeZones}
            disabled={!prefs}
            onChange={(next) => save({ calendar_timezone: next })}
          />
          <div className="date-time-zone-meta">
            <span>
              {timeZone ? `Active time zone: ${timeZone}` : `Detected from browser: ${browserZone}`}
            </span>
            {timeZone && (
              <button
                type="button"
                className="text-button"
                data-testid="date-time-zone-reset"
                disabled={!prefs}
                onClick={() => save({ calendar_timezone: '' })}
              >
                Use browser time zone
              </button>
            )}
          </div>
        </div>
        {zoneSectionError && change.error && (
          <p className="inline-error" role="alert">
            {change.error.message}
          </p>
        )}
      </section>

      <section
        className="settings-group"
        data-testid="date-time-formats"
        aria-labelledby="settings-date-time-formats"
      >
        <h2 id="settings-date-time-formats">Formats</h2>
        <div id="date-time-date-format" className="account-field">
          <SettingName htmlFor={dateFormatID} saved={marks.count('date_format')}>
            Date format
          </SettingName>
          <select
            id={dateFormatID}
            data-testid="date-time-date-format-select"
            value={dateFormat}
            disabled={!prefs}
            onChange={(event) => save({ date_format: parseDateFormat(event.currentTarget.value) })}
          >
            {dateFormatOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <div className="date-time-settings-fields">
          <div id="date-time-time-format" className="account-field">
            <SettingName htmlFor={timeFormatID} saved={marks.count('calendar_time_format')}>
              Time format
            </SettingName>
            <select
              id={timeFormatID}
              data-testid="date-time-time-format-select"
              value={timeFormat}
              disabled={!prefs}
              onChange={(event) =>
                save({ calendar_time_format: parseTimeFormat(event.currentTarget.value) })
              }
            >
              <option value="12h">{timeFormat12Label}</option>
              <option value="24h">{timeFormat24Label}</option>
            </select>
          </div>
          <div id="date-time-week-start" className="account-field">
            <SettingName htmlFor={weekStartID} saved={marks.count('calendar_week_start')}>
              Week starts on
            </SettingName>
            <select
              id={weekStartID}
              data-testid="date-time-week-start-select"
              value={weekStart}
              disabled={!prefs}
              onChange={(event) =>
                save({ calendar_week_start: parseWeekStart(event.currentTarget.value) })
              }
            >
              <option value="sunday">Sunday</option>
              <option value="monday">Monday</option>
            </select>
          </div>
        </div>

        <div
          className="date-time-preview"
          data-testid="date-time-preview"
          role="group"
          aria-labelledby={previewTitleID}
        >
          <span id={previewTitleID} className="date-time-preview-title">
            Live preview
          </span>
          <dl className="date-time-preview-grid">
            <div className="date-time-preview-row">
              <dt>Short date</dt>
              <dd data-testid="date-time-preview-short">{formatShortDate(now, previewPrefs)}</dd>
            </div>
            <div className="date-time-preview-row">
              <dt>Numeric date</dt>
              <dd data-testid="date-time-preview-numeric">
                {formatNumericDate(now, previewPrefs)}
              </dd>
            </div>
            <div className="date-time-preview-row">
              <dt>Time</dt>
              <dd data-testid="date-time-preview-time">{formatTime(now, previewPrefs)}</dd>
            </div>
            <div className="date-time-preview-row">
              <dt>Date &amp; time</dt>
              <dd data-testid="date-time-preview-datetime">{formatDateTime(now, previewPrefs)}</dd>
            </div>
          </dl>
        </div>

        {formatsSectionError && change.error && (
          <p className="inline-error" role="alert">
            {change.error.message}
          </p>
        )}
      </section>
    </>
  );
}
