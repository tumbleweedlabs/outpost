import { useId } from 'react';
import { type TimeFormat } from '../../calendar/dates';
import { formatTaskTime } from '../api/format';
import type { TaskReminder, TaskReminderInput } from '../api/types';
import './dialog.css';

export type TimedReminderPreset = 'at_time' | '5m' | '15m' | '30m' | '60m' | '1d' | 'none';
export type DateReminderPreset = 'none' | 'on_day' | 'day_before';
export type ReminderSelectValue = TimedReminderPreset | DateReminderPreset | 'custom';

export interface TaskReminderDefaults {
  timed: TimedReminderPreset;
  date: DateReminderPreset;
  dateTime: string;
}

const TIMED_REMINDER_PRESETS: readonly { value: TimedReminderPreset; label: string }[] = [
  { value: 'at_time', label: 'At the due time' },
  { value: '5m', label: '5 minutes before' },
  { value: '15m', label: '15 minutes before' },
  { value: '30m', label: '30 minutes before' },
  { value: '60m', label: '60 minutes before' },
  { value: '1d', label: '1 day before' },
  { value: 'none', label: 'No reminder' },
];

export function reminderToSelectValue(
  reminder: TaskReminder | undefined,
  hasDueTime: boolean,
  defaultDateTime = '09:00',
): ReminderSelectValue {
  if (!reminder || reminder.kind === 'none') return 'none';
  if (hasDueTime) {
    switch (reminder.kind) {
      case 'at_time':
        return 'at_time';
      case 'minutes_before':
        switch (reminder.offset_minutes) {
          case 5:
            return '5m';
          case 15:
            return '15m';
          case 30:
            return '30m';
          case 60:
            return '60m';
          default:
            return 'custom';
        }
      case 'days_before':
        return !reminder.offset_minutes || reminder.offset_minutes === 1440 ? '1d' : 'custom';
      default:
        return 'none';
    }
  }
  switch (reminder.kind) {
    case 'on_day':
      return reminder.time && reminder.time !== defaultDateTime ? 'custom' : 'on_day';
    case 'day_before':
      return reminder.time && reminder.time !== defaultDateTime ? 'custom' : 'day_before';
    default:
      return 'none';
  }
}

export function selectValueToReminderInput(
  value: ReminderSelectValue,
  customReminder?: TaskReminder,
): TaskReminderInput {
  switch (value) {
    case 'at_time':
      return { kind: 'at_time' };
    case '5m':
      return { kind: 'minutes_before', offset_minutes: 5 };
    case '15m':
      return { kind: 'minutes_before', offset_minutes: 15 };
    case '30m':
      return { kind: 'minutes_before', offset_minutes: 30 };
    case '60m':
      return { kind: 'minutes_before', offset_minutes: 60 };
    case '1d':
      return { kind: 'days_before', offset_minutes: 1440 };
    case 'on_day':
      return { kind: 'on_day' };
    case 'day_before':
      return { kind: 'day_before' };
    case 'custom':
      if (customReminder && customReminder.kind !== 'none') {
        return {
          kind: customReminder.kind,
          ...(customReminder.offset_minutes !== undefined
            ? { offset_minutes: customReminder.offset_minutes }
            : {}),
          ...(customReminder.time !== undefined ? { time: customReminder.time } : {}),
        };
      }
      return { kind: 'none' };
    case 'none':
    default:
      return { kind: 'none' };
  }
}

function customReminderLabel(reminder: TaskReminder, timeFormat: TimeFormat): string {
  if (reminder.kind === 'on_day' || reminder.kind === 'day_before') {
    const formatted = formatTaskTime(reminder.time || '09:00', timeFormat);
    return reminder.kind === 'on_day'
      ? `On the day at ${formatted}`
      : `The day before at ${formatted}`;
  }
  if (reminder.kind === 'days_before') {
    const days = Math.max(1, Math.round((reminder.offset_minutes ?? 1440) / 1440));
    return days === 1 ? '1 day before' : `${days} days before`;
  }
  const mins = reminder.offset_minutes ?? 0;
  return mins === 1 ? '1 minute before' : `${mins} minutes before`;
}

export function TaskReminderField({
  hasDueDate,
  hasDueTime,
  reminder,
  defaults,
  timeFormat,
  disabled = false,
  onChange,
}: {
  hasDueDate: boolean;
  hasDueTime: boolean;
  reminder?: TaskReminder;
  defaults: TaskReminderDefaults;
  timeFormat: TimeFormat;
  disabled?: boolean;
  onChange: (nextReminder: TaskReminderInput) => void;
}) {
  const selectID = useId();
  const defaultDateHHMM = defaults.dateTime || '09:00';
  const value = hasDueDate ? reminderToSelectValue(reminder, hasDueTime, defaultDateHHMM) : 'none';
  const defaultDateTimeLabel = formatTaskTime(defaultDateHHMM, timeFormat);

  const dateOptions: readonly { value: DateReminderPreset; label: string }[] = [
    { value: 'none', label: 'No reminder' },
    { value: 'on_day', label: `On the day at ${defaultDateTimeLabel}` },
    { value: 'day_before', label: `The day before at ${defaultDateTimeLabel}` },
  ];

  const defaultValue = hasDueTime ? defaults.timed : defaults.date;
  const activeOptions = hasDueTime ? TIMED_REMINDER_PRESETS : dateOptions;
  const defaultLabel =
    activeOptions.find((opt) => opt.value === defaultValue)?.label ?? 'No reminder';

  return (
    <div className="task-field">
      <label className="task-field-label" htmlFor={selectID}>
        Reminder
      </label>
      <select
        id={selectID}
        aria-label="Reminder"
        data-testid="task-dialog-reminder"
        data-reminder-mode={hasDueDate ? (hasDueTime ? 'timed' : 'date') : 'none'}
        value={value}
        disabled={!hasDueDate || disabled}
        onChange={(event) => {
          const nextValue = event.currentTarget.value as ReminderSelectValue;
          onChange(selectValueToReminderInput(nextValue, reminder));
        }}
      >
        {!hasDueDate ? (
          <option value="none">No reminder</option>
        ) : (
          <>
            {activeOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.value === defaultValue ? `${opt.label} (Default)` : opt.label}
              </option>
            ))}
            {value === 'custom' && reminder && (
              <option value="custom">{customReminderLabel(reminder, timeFormat)}</option>
            )}
          </>
        )}
      </select>
      <span className="task-dialog-schedule-note" data-testid="task-dialog-reminder-hint">
        {!hasDueDate ? 'Set a due date first' : `Default: ${defaultLabel}`}
      </span>
    </div>
  );
}
