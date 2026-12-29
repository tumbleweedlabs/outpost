import { useEffect, useId, useState, type ReactNode } from 'react';
import type { WeekStart } from '../calendar/dates';
import type { TaskRecurrence, TaskRecurrenceInput } from './api/types';
import './dialog/dialog.css';

type RecurrenceFrequency = TaskRecurrence['frequency'];
type FrequencyOption = 'none' | RecurrenceFrequency;

export const CANONICAL_WEEKDAYS = [
  { code: 'MO', short: 'M', label: 'Monday' },
  { code: 'TU', short: 'T', label: 'Tuesday' },
  { code: 'WE', short: 'W', label: 'Wednesday' },
  { code: 'TH', short: 'T', label: 'Thursday' },
  { code: 'FR', short: 'F', label: 'Friday' },
  { code: 'SA', short: 'S', label: 'Saturday' },
  { code: 'SU', short: 'S', label: 'Sunday' },
] as const;

const UNIT_LABELS: Record<RecurrenceFrequency, [string, string]> = {
  daily: ['day', 'days'],
  weekly: ['week', 'weeks'],
  monthly: ['month', 'months'],
  yearly: ['year', 'years'],
};

const DEFAULT_SHOW_DAYS_BEFORE_DUE = 7;

export function orderedWeekdays(weekStart: WeekStart) {
  if (weekStart === 'sunday') {
    return [CANONICAL_WEEKDAYS[6], ...CANONICAL_WEEKDAYS.slice(0, 6)];
  }
  return [...CANONICAL_WEEKDAYS];
}

export function toggleRecurrenceWeekday(current: readonly string[], code: string): string[] {
  const active = new Set(current.map((c) => c.toUpperCase()));
  if (active.has(code)) {
    active.delete(code);
  } else {
    active.add(code);
  }
  return CANONICAL_WEEKDAYS.map((d) => d.code).filter((c) => active.has(c));
}

export function formatRecurrenceHistory(
  completionCount: number,
  lastCompletedAt: string | undefined,
  formatDate: (isoTimestamp: string) => string,
): string {
  const count = Math.max(0, Math.floor(completionCount || 0));
  const times = count === 1 ? '1 time' : `${count} times`;
  if (count > 0 && lastCompletedAt) {
    return `Done ${times} · last on ${formatDate(lastCompletedAt)}`;
  }
  return `Done ${times}`;
}

export function buildRecurrencePatch(
  current: TaskRecurrence | undefined,
  next: Partial<TaskRecurrenceInput> & { frequency: FrequencyOption; clearShowDays?: boolean },
): TaskRecurrenceInput {
  if (next.frequency === 'none') {
    return { frequency: 'none' };
  }
  const interval = Math.max(1, Math.min(999, Math.floor(next.interval ?? current?.interval ?? 1)));
  const out: TaskRecurrenceInput = {
    frequency: next.frequency,
    interval,
  };
  if (next.frequency === 'weekly') {
    const days = next.weekdays ?? (current?.frequency === 'weekly' ? (current.weekdays ?? []) : []);
    if (days.length > 0) {
      out.weekdays = days;
    }
  }
  if (next.frequency === 'monthly' || next.frequency === 'yearly') {
    if (!next.clearShowDays) {
      const showDays =
        next.show_days_before_due !== undefined
          ? next.show_days_before_due
          : current?.frequency === 'monthly' || current?.frequency === 'yearly'
            ? current.show_days_before_due
            : undefined;
      if (showDays !== undefined) {
        out.show_days_before_due = Math.max(0, Math.min(365, Math.floor(showDays)));
      }
    }
  }
  return out;
}

export function RecurringShowFromField({
  recurrence,
  disabled = false,
  onChange,
  footer,
}: {
  recurrence: TaskRecurrence;
  disabled?: boolean;
  onChange: (next: TaskRecurrenceInput) => void;
  footer?: ReactNode;
}) {
  const modeID = useId();
  const daysID = useId();
  const supportsLeadDays = recurrence.frequency === 'monthly' || recurrence.frequency === 'yearly';
  const hasLeadDays = supportsLeadDays && recurrence.show_days_before_due !== undefined;
  const [daysDraft, setDaysDraft] = useState<string>(
    recurrence.show_days_before_due !== undefined
      ? String(recurrence.show_days_before_due)
      : String(DEFAULT_SHOW_DAYS_BEFORE_DUE),
  );

  useEffect(() => {
    if (recurrence.show_days_before_due !== undefined) {
      setDaysDraft(String(recurrence.show_days_before_due));
    }
  }, [recurrence.show_days_before_due]);

  const commitDays = (raw: string) => {
    const parsed = Number.parseInt(raw.trim(), 10);
    const clamped = Number.isNaN(parsed)
      ? (recurrence.show_days_before_due ?? DEFAULT_SHOW_DAYS_BEFORE_DUE)
      : Math.max(0, Math.min(365, parsed));
    setDaysDraft(String(clamped));
    if (clamped !== recurrence.show_days_before_due) {
      onChange(
        buildRecurrencePatch(recurrence, {
          frequency: recurrence.frequency,
          show_days_before_due: clamped,
        }),
      );
    }
  };

  return (
    <div className="task-field" data-testid="task-recurrence-show-from">
      {supportsLeadDays ? (
        <>
          <label className="task-field-label" htmlFor={modeID}>
            Show on Board from
          </label>
          <select
            id={modeID}
            data-testid="task-recurrence-show-mode"
            disabled={disabled}
            value={hasLeadDays ? 'days' : 'week'}
            onChange={(event) => {
              if (event.currentTarget.value === 'days') {
                const parsed = Number.parseInt(daysDraft, 10);
                const lead = Number.isNaN(parsed)
                  ? DEFAULT_SHOW_DAYS_BEFORE_DUE
                  : Math.max(0, Math.min(365, parsed));
                setDaysDraft(String(lead));
                onChange(
                  buildRecurrencePatch(recurrence, {
                    frequency: recurrence.frequency,
                    show_days_before_due: lead,
                  }),
                );
              } else {
                onChange(
                  buildRecurrencePatch(recurrence, {
                    frequency: recurrence.frequency,
                    clearShowDays: true,
                  }),
                );
              }
            }}
          >
            <option value="week">Start of the week it’s due</option>
            <option value="days">Days before due</option>
          </select>
          {hasLeadDays && (
            <div className="task-recurrence-inline-row">
              <label htmlFor={daysID} className="task-recurrence-inline-label">
                Show
              </label>
              <input
                id={daysID}
                type="number"
                inputMode="numeric"
                min={0}
                max={365}
                className="task-recurrence-num"
                data-testid="task-recurrence-show-days"
                aria-label="Days before due"
                disabled={disabled}
                value={daysDraft}
                onChange={(event) => {
                  const val = event.currentTarget.value;
                  setDaysDraft(val);
                  const parsed = Number.parseInt(val, 10);
                  if (
                    !Number.isNaN(parsed) &&
                    parsed >= 0 &&
                    parsed <= 365 &&
                    parsed !== recurrence.show_days_before_due
                  ) {
                    onChange(
                      buildRecurrencePatch(recurrence, {
                        frequency: recurrence.frequency,
                        show_days_before_due: parsed,
                      }),
                    );
                  }
                }}
                onBlur={(event) => commitDays(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitDays(event.currentTarget.value);
                    event.currentTarget.blur();
                  }
                }}
              />
              <span className="task-recurrence-inline-label">
                {Number(daysDraft) === 1 ? 'day before due' : 'days before due'}
              </span>
            </div>
          )}
        </>
      ) : (
        <>
          <span className="task-field-label">Show on Board from</span>
          <span className="task-dialog-schedule-note" data-testid="task-recurrence-show-week-note">
            Start of the week it’s due
          </span>
        </>
      )}
      {footer}
    </div>
  );
}

export function RecurrencePicker({
  recurrence,
  hasDueDate,
  weekStart,
  disabled = false,
  stopping = false,
  onChange,
  onStopRepeating,
}: {
  recurrence?: TaskRecurrence;
  hasDueDate: boolean;
  weekStart: WeekStart;
  disabled?: boolean;
  stopping?: boolean;
  onChange: (next: TaskRecurrenceInput) => void;
  onStopRepeating: () => void;
}) {
  const freqID = useId();
  const intervalID = useId();
  const hintID = useId();
  const currentFreq: FrequencyOption = recurrence?.frequency ?? 'none';
  const currentInterval = recurrence?.interval ?? 1;
  const currentWeekdays = recurrence?.weekdays ?? [];

  const [intervalDraft, setIntervalDraft] = useState<string>(String(currentInterval));

  useEffect(() => {
    setIntervalDraft(String(currentInterval));
  }, [currentInterval]);

  const commitInterval = (raw: string) => {
    if (!recurrence) return;
    const parsed = Number.parseInt(raw.trim(), 10);
    const clamped = Number.isNaN(parsed) ? currentInterval : Math.max(1, Math.min(999, parsed));
    setIntervalDraft(String(clamped));
    if (clamped !== currentInterval) {
      onChange(
        buildRecurrencePatch(recurrence, {
          frequency: recurrence.frequency,
          interval: clamped,
        }),
      );
    }
  };

  const days = orderedWeekdays(weekStart);
  const unitLabels = recurrence ? UNIT_LABELS[recurrence.frequency] : UNIT_LABELS.weekly;
  const parsedInterval = Number.parseInt(intervalDraft, 10);
  const unitWord = parsedInterval === 1 ? unitLabels[0] : unitLabels[1];

  return (
    <div className="task-field task-recurrence" data-testid="task-recurrence-picker">
      <label className="task-field-label" htmlFor={freqID}>
        Repeat
      </label>
      <select
        id={freqID}
        data-testid="task-recurrence-frequency"
        disabled={disabled || (!hasDueDate && !recurrence)}
        aria-describedby={!hasDueDate && !recurrence ? hintID : undefined}
        value={currentFreq}
        onChange={(event) => {
          const val = event.currentTarget.value as FrequencyOption;
          if (val === 'none') {
            onStopRepeating();
            return;
          }
          onChange(buildRecurrencePatch(recurrence, { frequency: val }));
        }}
      >
        <option value="none">Does not repeat</option>
        <option value="daily">Daily</option>
        <option value="weekly">Weekly</option>
        <option value="monthly">Monthly</option>
        <option value="yearly">Yearly</option>
      </select>

      {!hasDueDate && !recurrence && (
        <span
          id={hintID}
          className="task-dialog-schedule-note"
          data-testid="task-recurrence-due-hint"
        >
          Set a due date to repeat
        </span>
      )}

      {recurrence && (
        <>
          <div className="task-recurrence-inline-row">
            <label htmlFor={intervalID} className="task-recurrence-inline-label">
              Every
            </label>
            <input
              id={intervalID}
              type="number"
              inputMode="numeric"
              min={1}
              max={999}
              className="task-recurrence-num"
              data-testid="task-recurrence-interval"
              aria-label="Repeat interval"
              disabled={disabled}
              value={intervalDraft}
              onChange={(event) => {
                const val = event.currentTarget.value;
                setIntervalDraft(val);
                const parsed = Number.parseInt(val, 10);
                if (
                  !Number.isNaN(parsed) &&
                  parsed >= 1 &&
                  parsed <= 999 &&
                  parsed !== currentInterval
                ) {
                  onChange(
                    buildRecurrencePatch(recurrence, {
                      frequency: recurrence.frequency,
                      interval: parsed,
                    }),
                  );
                }
              }}
              onBlur={(event) => commitInterval(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitInterval(event.currentTarget.value);
                  event.currentTarget.blur();
                }
              }}
            />
            <span className="task-recurrence-inline-label">{unitWord}</span>
          </div>

          {recurrence.frequency === 'weekly' && (
            <fieldset
              className="task-recurrence-weekdays"
              data-testid="task-recurrence-weekdays"
              disabled={disabled}
            >
              <legend className="sr-only">Repeat on weekdays</legend>
              {days.map((day) => {
                const checked = currentWeekdays.includes(day.code);
                return (
                  <label
                    key={day.code}
                    className="task-recurrence-day"
                    data-active={checked || undefined}
                    data-testid={`task-recurrence-day-${day.code}`}
                    title={day.label}
                  >
                    <input
                      type="checkbox"
                      className="sr-only"
                      aria-label={day.label}
                      checked={checked}
                      disabled={disabled}
                      onChange={() => {
                        const nextDays = toggleRecurrenceWeekday(currentWeekdays, day.code);
                        onChange(
                          buildRecurrencePatch(recurrence, {
                            frequency: 'weekly',
                            weekdays: nextDays,
                          }),
                        );
                      }}
                    />
                    <span aria-hidden="true">{day.short}</span>
                  </label>
                );
              })}
            </fieldset>
          )}

          <button
            type="button"
            className="secondary-button task-recurrence-stop"
            data-testid="task-recurrence-stop"
            disabled={disabled || stopping}
            onClick={onStopRepeating}
          >
            {stopping ? 'Stopping…' : 'Stop repeating'}
          </button>
        </>
      )}
    </div>
  );
}
