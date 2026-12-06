import { useId, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { X } from 'lucide-react';
import { IconButton } from '../components/ui/icon-button';
import { Popover } from '../components/ui/popover';
import { useNarrowScreen } from './narrow';
import { formatDate, formatMinutes, type CalendarResource, type TimeFormat } from './dates';
import { isShellNavigationEvent } from './event-draft-store';
import { endSuggestions, parseClockTime, startSuggestions } from './quick-time';
import { calendarColor } from './schedule';

/** A new event being placed on the time grid, before it is saved. */
export type CreateDraft = {
  day: string;
  /** Minutes after midnight. The end can be 1440, midnight after the day. */
  start: number;
  end: number;
  allDay: boolean;
  summary: string;
  calendar_id: string;
};

const dayMinutes = 1440;

function TimeField({ label, minutes, format, options, onChange }: {
  label: string;
  minutes: number;
  format: TimeFormat;
  options: { value: string; label: string }[];
  onChange: (minutes: number) => void;
}) {
  const list = useId();
  const shown = formatMinutes(minutes % dayMinutes, format);
  // The typed text stays until it reads as a time; leaving the field shows
  // the time the draft holds.
  const [text, setText] = useState<string>();
  return (
    <label>{label}
      <input value={text ?? shown} list={list} inputMode="text" autoComplete="off" enterKeyHint="done"
        aria-invalid={text !== undefined && parseClockTime(text) === undefined || undefined}
        onChange={(event) => {
          const value = event.currentTarget.value;
          setText(value);
          const parsed = parseClockTime(value);
          if (parsed !== undefined) onChange(parsed);
        }}
        onBlur={() => setText(undefined)} />
      <datalist id={list}>
        {options.map((option) => <option key={option.value} value={option.value} label={option.label || undefined} />)}
      </datalist>
    </label>
  );
}

/**
 * The short event form shared by creating on the grid and editing in the
 * event popover: title, start and end, calendar and All day.
 */
export function QuickEventForm({ draft, calendars, format, pending, error, label, titleRef, pickDay = false, onChange, onSubmit, onMore, onCancel }: {
  draft: CreateDraft;
  calendars: CalendarResource[];
  format: TimeFormat;
  pending: boolean;
  error: string;
  label: string;
  titleRef: RefObject<HTMLInputElement | null>;
  /** Shows the day as a date field, for a new event that did not start on the grid. */
  pickDay?: boolean;
  onChange: (draft: CreateDraft) => void;
  onSubmit: () => void;
  onMore: () => void;
  /** Shown as a Cancel button when given. */
  onCancel?: () => void;
}) {
  const calendar = calendars.find(({ id }) => id === draft.calendar_id);
  const update = (change: Partial<CreateDraft>) => onChange({ ...draft, ...change });

  function setStart(start: number) {
    // Moving the start keeps the length, as a calendar block would.
    const length = draft.end - draft.start;
    const next = Math.min(start, dayMinutes - 15);
    update({ start: next, end: Math.min(dayMinutes, next + length) });
  }

  function setEnd(end: number) {
    // An end at or before the start is read as the next morning only at midnight.
    const next = end === 0 ? dayMinutes : end;
    if (next > draft.start) update({ end: next });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pending) onSubmit();
  }

  return (
    <form onSubmit={submit} aria-busy={pending}>
      <fieldset disabled={pending} className="calendar-event-fields" aria-label={label}>
        <label>Event title
          <input ref={titleRef} required value={draft.summary} maxLength={255} placeholder="New event" enterKeyHint="done"
            onChange={(event) => update({ summary: event.currentTarget.value })} />
        </label>
        {pickDay ? <label>Date
          {/* Reads "Thu, Dec 3"; a tap opens the native picker. The real field shows when focused from the keyboard. */}
          <span className="calendar-quick-date">
            <span aria-hidden="true">{formatDate(draft.day, { weekday: 'short', month: 'short', day: 'numeric' })}</span>
            <input type="date" required value={draft.day}
              onClick={(event) => { try { event.currentTarget.showPicker(); } catch { /* the field still takes typing */ } }}
              onChange={(event) => { if (event.currentTarget.value) update({ day: event.currentTarget.value }); }} />
          </span>
        </label> : <p className="calendar-quick-day">{formatDate(draft.day, { weekday: 'long', month: 'long', day: 'numeric' })}</p>}
        {!draft.allDay && <div className="calendar-quick-times">
          <TimeField label="Start" minutes={draft.start} format={format} options={startSuggestions(format)} onChange={setStart} />
          <span aria-hidden="true">–</span>
          <TimeField label="End" minutes={draft.end} format={format} options={endSuggestions(draft.start, format)} onChange={setEnd} />
        </div>}
        <div className="calendar-quick-row">
          <label className="calendar-quick-calendar">
            <span className="calendar-swatch" style={calendarColor(calendar?.color ?? 'transparent')} aria-hidden="true" />
            <span className="sr-only">Calendar</span>
            <select value={draft.calendar_id} onChange={(event) => update({ calendar_id: event.currentTarget.value })}>
              {calendars.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <label className="calendar-event-all-day">
            <input type="checkbox" checked={draft.allDay} onChange={(event) => update({ allDay: event.currentTarget.checked })} /> All day
          </label>
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="calendar-event-actions">
          <button className="secondary-button" type="button" onClick={onMore}>More options</button>
          {onCancel && <button className="secondary-button" type="button" onClick={onCancel}>Cancel</button>}
          <button className="primary-button" type="submit">Save</button>
        </div>
      </fieldset>
    </form>
  );
}

/**
 * The popover beside a draft on the time grid, or a bottom sheet on a phone.
 * Enter saves, Escape cancels, and clicking away keeps a titled draft as an
 * event and drops an untitled one.
 */
export function QuickCreate({ draft, calendars, format, pending, error, showDay = false, anchor, onChange, onSave, onCancel, onMore }: {
  draft: CreateDraft;
  calendars: CalendarResource[];
  format: TimeFormat;
  pending: boolean;
  error: string;
  showDay?: boolean;
  anchor?: HTMLElement | null;
  onChange: (draft: CreateDraft) => void;
  onSave: () => void;
  onCancel: () => void;
  onMore: () => void;
}) {
  const title = useRef<HTMLInputElement>(null);
  const headingId = useId();
  // A saved draft hands focus to its new event; the page focuses it once it shows.
  const saved = useRef(false);
  const save = () => { saved.current = true; onSave(); };
  const narrow = useNarrowScreen();

  useLayoutEffect(() => {
    if (narrow) title.current?.focus();
  }, [narrow]);

  function closed(open: boolean, reason?: string, event?: Event) {
    if (open || pending) return;
    // Clicking or focusing the Workspace Header or Navigation Rail preserves the
    // draft for cross-Pillar navigation rather than auto-saving or dropping it.
    if (isShellNavigationEvent(reason, event)) return;
    if (reason !== 'escape-key' && draft.summary.trim()) save();
    else { saved.current = false; onCancel(); }
  }

  const form = <QuickEventForm label="New event" titleRef={title} onSubmit={save} pickDay={narrow || showDay}
    {...{ draft, calendars, format, pending, error, onChange, onMore }} />;
  if (narrow) return (
    <div
      className="calendar-event-dialog-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) closed(false, 'outside-press', event.nativeEvent);
      }}
    >
      <dialog
        open
        data-draft-editor="true"
        data-testid="calendar-quick-create"
        className="calendar-event-dialog calendar-quick-sheet"
        aria-labelledby={headingId}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
            event.preventDefault();
            closed(false, 'escape-key');
          }
        }}
      >
        <div className="calendar-quick-sheet-head">
          <h2 id={headingId}>New event</h2>
          <IconButton icon={X} label="Close" onClick={() => closed(false, 'close-press')} />
        </div>
        {form}
      </dialog>
    </div>
  );
  return (
    <Popover label="New event" open
      anchor={() => document.querySelector('.calendar-draft')
        ?? (anchor?.isConnected ? anchor : null)
        ?? new DOMRect(window.innerWidth / 2 - 176, 96, 352, 0)}
      side="right" align="start"
      initialFocus={title} finalFocus={() => !saved.current} onOpenChange={closed} className="calendar-quick-create" testID="calendar-quick-create">
      {form}
    </Popover>
  );
}
