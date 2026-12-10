import { CalendarClock, ChevronDown } from 'lucide-react';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { useDateTimePreferences } from '../../lib/date-time';
import {
  customZonedTime,
  formatScheduledTime,
  timePresets,
  wallClockValue,
  type TimePreset,
} from '../time-presets';
import './scheduled.css';

interface ScheduleMenuProps {
  /** "split" on the composer's Send button, "reschedule" on a Scheduled view row. */
  variant: 'split' | 'reschedule';
  /** The User's time zone preference, in which the presets and custom picker work. */
  zone: string;
  /** The current scheduled time when rescheduling an existing entry. */
  currentDeliverAt?: string;
  disabled?: boolean;
  onSchedule: (deliverAt: Date) => void;
}

/**
 * Popover menu + custom date/time dialog for picking when a message should send.
 * Reuses the same Later today / Tomorrow / Next week / custom time logic as Snooze.
 */
export function ScheduleMenu({
  variant,
  zone,
  currentDeliverAt,
  disabled = false,
  onSchedule,
}: ScheduleMenuProps) {
  const menuID = useId();
  const triggerID = useId();
  const dateTimePrefs = useDateTimePreferences();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [presets, setPresets] = useState<TimePreset[]>(() => timePresets(new Date(), zone));
  const [custom, setCustom] = useState('');
  const [customError, setCustomError] = useState('');
  const enterOnOpen = useRef(false);

  const items = () =>
    Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);

  const close = () => {
    const menu = menuRef.current;
    if (menu?.matches(':popover-open')) menu.hidePopover();
  };

  const openFromKeyboard = () => {
    const menu = menuRef.current;
    if (!menu || menu.matches(':popover-open')) {
      items()[0]?.focus();
      return;
    }
    enterOnOpen.current = true;
    triggerRef.current?.click();
  };

  const choose = (deliverAt: Date) => {
    close();
    triggerRef.current?.focus();
    onSchedule(deliverAt);
  };

  const openCustom = () => {
    close();
    const start = presets.find((p) => p.id === 'tomorrow')?.at ?? new Date(Date.now() + 60 * 60 * 1000);
    setCustom(wallClockValue(currentDeliverAt ? new Date(currentDeliverAt) : start, zone));
    setCustomError('');
    dialogRef.current?.showModal();
  };

  const submitCustom = () => {
    const deliverAt = customZonedTime(custom, zone);
    if (!deliverAt) {
      setCustomError('Pick a date and time.');
      return;
    }
    if (deliverAt.getTime() <= Date.now()) {
      setCustomError('Pick a time in the future.');
      return;
    }
    dialogRef.current?.close();
    onSchedule(deliverAt);
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      triggerRef.current?.focus();
      return;
    }
    const list = items();
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === 'ArrowDown') next = (at + 1) % list.length;
    else if (event.key === 'ArrowUp') next = (at - 1 + list.length) % list.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = list.length - 1;
    else if (event.key === 'Tab') close();
    if (next >= 0) {
      event.preventDefault();
      list[next]?.focus();
    }
  };

  const isSplit = variant === 'split';
  const dialogTitle = isSplit ? 'Schedule send' : 'Reschedule send';
  const submitLabel = isSplit ? 'Schedule send' : 'Reschedule';

  return (
    <>
      <button
        ref={triggerRef}
        id={triggerID}
        type="button"
        className={isSplit ? 'primary-button compose-send-split-toggle' : 'secondary-button'}
        aria-label={isSplit ? 'Schedule send' : undefined}
        title={isSplit ? 'Schedule send' : undefined}
        aria-haspopup="menu"
        aria-expanded={expanded}
        disabled={disabled}
        popoverTarget={menuID}
        onClick={(event) => {
          if (disabled) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && menuRef.current?.matches(':popover-open')) {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            openFromKeyboard();
          }
        }}
        data-testid={isSplit ? 'compose-schedule-send' : 'mail-scheduled-reschedule'}
      >
        {isSplit ? (
          <ChevronDown size={15} aria-hidden="true" />
        ) : (
          <>
            <CalendarClock size={14} aria-hidden="true" />
            <span>Reschedule</span>
          </>
        )}
      </button>
      <div
        ref={menuRef}
        id={menuID}
        popover="auto"
        className="mail-schedule-menu"
        data-placement={isSplit ? 'above' : undefined}
        onBeforeToggle={(event) => {
          if (event.newState === 'open') setPresets(timePresets(new Date(), zone));
        }}
        onToggle={(event) => {
          const opened = event.newState === 'open';
          setExpanded(opened);
          if (opened && enterOnOpen.current) items()[0]?.focus();
          enterOnOpen.current = false;
        }}
      >
        <div role="menu" aria-labelledby={triggerID} onKeyDown={onMenuKeyDown}>
          <p className="mail-schedule-heading">
            {currentDeliverAt
              ? `Scheduled for ${formatScheduledTime(new Date(currentDeliverAt), zone, dateTimePrefs)}`
              : 'Schedule send…'}
          </p>
          {presets.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitem"
              className="mail-schedule-item"
              disabled={!p.at}
              onClick={() => p.at && choose(p.at)}
              onPointerMove={(event) => event.currentTarget.focus()}
            >
              <span>{p.label}</span>
              <small>{p.at ? formatScheduledTime(p.at, zone, dateTimePrefs) : p.note}</small>
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            className="mail-schedule-item"
            onClick={openCustom}
            onPointerMove={(event) => event.currentTarget.focus()}
          >
            <span>
              <CalendarClock size={14} aria-hidden="true" /> Pick a date and time…
            </span>
          </button>
        </div>
      </div>
      <dialog
        ref={dialogRef}
        className="mail-schedule-dialog"
        aria-labelledby={`${menuID}-custom`}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
        onClose={() => triggerRef.current?.focus()}
      >
        <form
          method="dialog"
          onSubmit={(event) => {
            event.preventDefault();
            submitCustom();
          }}
        >
          <h2 id={`${menuID}-custom`}>{dialogTitle}</h2>
          <label>
            <span>Date and time</span>
            <input
              type="datetime-local"
              value={custom}
              min={wallClockValue(new Date(), zone)}
              onChange={(event) => {
                setCustom(event.target.value);
                setCustomError('');
              }}
              aria-invalid={customError ? true : undefined}
              aria-describedby={`${menuID}-zone ${menuID}-error`}
              required
            />
          </label>
          <p id={`${menuID}-zone`} className="mail-schedule-zone">
            Times are in {zone.replaceAll('_', ' ')}.
          </p>
          <p id={`${menuID}-error`} className="mail-schedule-error" role="alert">
            {customError}
          </p>
          <div className="mail-schedule-dialog-actions">
            <button type="button" className="secondary-button" onClick={() => dialogRef.current?.close()}>
              Cancel
            </button>
            <button type="submit" className="primary-button">
              {submitLabel}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
