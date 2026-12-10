import { AlarmClockOff, CalendarClock, Clock } from 'lucide-react';
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { customWakeAt, formatWakeAt, snoozePresets, wallClockValue, type SnoozePreset } from './snooze-times';
import { IconButton } from '../../components/ui/icon-button';
import { useDateTimePreferences } from '../../lib/date-time';
import './snooze.css';

export interface SnoozeMenuHandle {
  /** Opens the menu with its first choice focused, as the B shortcut does. */
  open: () => void;
}

interface SnoozeMenuProps {
  /** "icon" in the bulk bar, "toolbar" in the reader. */
  variant: 'icon' | 'toolbar';
  /** The User's Snooze key, shown in the tooltip. */
  shortcut?: string;
  /** The User's time zone preference, in which the presets are worked out. */
  zone: string;
  /** The current wake time, when the rows are already snoozed. */
  snoozedUntil?: string;
  /** Offers Unsnooze, which brings the mail back to the Inbox now. */
  canUnsnooze?: boolean;
  pending?: boolean;
  onSnooze: (wakeAt: Date) => void;
  onUnsnooze?: () => void;
}

/**
 * The Snooze button and its menu: Later today, Tomorrow, Next week and a
 * custom time, each showing when the mail comes back.
 */
export const SnoozeMenu = forwardRef<SnoozeMenuHandle, SnoozeMenuProps>(function SnoozeMenu(
  { variant, shortcut, zone, snoozedUntil, canUnsnooze = false, pending = false, onSnooze, onUnsnooze },
  ref,
) {
  const menuID = useId();
  const triggerID = useId();
  const dateTimePrefs = useDateTimePreferences();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  // Worked out when the menu opens, so the times shown are current.
  const [presets, setPresets] = useState<SnoozePreset[]>(() => snoozePresets(new Date(), zone));
  const [custom, setCustom] = useState('');
  const [customError, setCustomError] = useState('');
  const enterOnOpen = useRef(false);

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);

  const open = useCallback(() => {
    const menu = menuRef.current;
    if (!menu || menu.matches(':popover-open')) {
      items()[0]?.focus();
      return;
    }
    enterOnOpen.current = true;
    triggerRef.current?.click();
  }, []);
  useImperativeHandle(ref, () => ({ open }), [open]);

  const close = () => {
    const menu = menuRef.current;
    if (menu?.matches(':popover-open')) menu.hidePopover();
  };

  const choose = (wakeAt: Date) => {
    close();
    triggerRef.current?.focus();
    onSnooze(wakeAt);
  };

  const openCustom = () => {
    close();
    const start = presets.find((p) => p.id === 'tomorrow')?.wakeAt ?? new Date(Date.now() + 60 * 60 * 1000);
    setCustom(wallClockValue(snoozedUntil ? new Date(snoozedUntil) : start, zone));
    setCustomError('');
    dialogRef.current?.showModal();
  };

  const submitCustom = () => {
    const wakeAt = customWakeAt(custom, zone);
    if (!wakeAt) {
      setCustomError('Pick a date and time.');
      return;
    }
    if (wakeAt.getTime() <= Date.now()) {
      setCustomError('Pick a time in the future.');
      return;
    }
    dialogRef.current?.close();
    onSnooze(wakeAt);
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items();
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

  return (
    <>
      <IconButton
        ref={triggerRef}
        id={triggerID}
        icon={Clock}
        label="Snooze"
        shortcut={shortcut}
        aria-haspopup="menu"
        aria-expanded={expanded}
        aria-disabled={pending || undefined}
        popoverTarget={menuID}
        onClick={(event) => {
          if (pending) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            open();
          }
        }}
        data-testid={`mail-snooze-${variant}`}
      />
      <div
        ref={menuRef}
        id={menuID}
        popover="auto"
        className="mail-snooze-menu"
        onBeforeToggle={(event) => {
          if (event.newState === 'open') setPresets(snoozePresets(new Date(), zone));
        }}
        onToggle={(event) => {
          const opened = event.newState === 'open';
          setExpanded(opened);
          if (opened && enterOnOpen.current) items()[0]?.focus();
          enterOnOpen.current = false;
        }}
      >
        <div role="menu" aria-labelledby={triggerID} onKeyDown={onMenuKeyDown}>
          {snoozedUntil ? (
            <p className="mail-snooze-current">Snoozed until {formatWakeAt(new Date(snoozedUntil), zone, dateTimePrefs)}</p>
          ) : (
            <p className="mail-snooze-current">Snooze until…</p>
          )}
          {presets.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitem"
              className="mail-snooze-item"
              disabled={!p.wakeAt}
              onClick={() => p.wakeAt && choose(p.wakeAt)}
              onPointerMove={(event) => event.currentTarget.focus()}
            >
              <span>{p.label}</span>
              <small>{p.wakeAt ? formatWakeAt(p.wakeAt, zone, dateTimePrefs) : p.note}</small>
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            className="mail-snooze-item"
            onClick={openCustom}
            onPointerMove={(event) => event.currentTarget.focus()}
          >
            <span>
              <CalendarClock size={14} aria-hidden="true" /> Pick a date and time…
            </span>
          </button>
          {canUnsnooze && onUnsnooze ? (
            <button
              type="button"
              role="menuitem"
              className="mail-snooze-item"
              onClick={() => {
                close();
                triggerRef.current?.focus();
                onUnsnooze();
              }}
              onPointerMove={(event) => event.currentTarget.focus()}
            >
              <span>
                <AlarmClockOff size={14} aria-hidden="true" /> Unsnooze now
              </span>
            </button>
          ) : null}
        </div>
      </div>
      <dialog ref={dialogRef} className="mail-snooze-dialog" aria-labelledby={`${menuID}-custom`} onClose={() => triggerRef.current?.focus()}>
        <form
          method="dialog"
          onSubmit={(event) => {
            event.preventDefault();
            submitCustom();
          }}
        >
          <h2 id={`${menuID}-custom`}>Snooze until</h2>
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
          <p id={`${menuID}-zone`} className="mail-snooze-zone">
            Times are in {zone.replaceAll('_', ' ')}.
          </p>
          <p id={`${menuID}-error`} className="mail-snooze-error" role="alert">
            {customError}
          </p>
          <div className="mail-snooze-dialog-actions">
            <button type="button" className="secondary-button" onClick={() => dialogRef.current?.close()}>
              Cancel
            </button>
            <button type="submit" className="primary-button">
              Snooze
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
});

/**
 * Standalone modal Snooze picker dialog used from the right-click context menu
 * (and keyboard shortcut when no toolbar Snooze trigger is mounted).
 */
export function SnoozePickerDialog({
  zone,
  snoozedUntil,
  canUnsnooze = false,
  onSnooze,
  onUnsnooze,
  onClose,
}: {
  zone: string;
  snoozedUntil?: string;
  canUnsnooze?: boolean;
  onSnooze: (wakeAt: Date) => void;
  onUnsnooze?: () => void;
  onClose: () => void;
}) {
  const titleID = useId();
  const dateTimePrefs = useDateTimePreferences();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [presets] = useState<SnoozePreset[]>(() => snoozePresets(new Date(), zone));
  const [showCustom, setShowCustom] = useState(false);
  const [custom, setCustom] = useState(() => {
    const start = snoozePresets(new Date(), zone).find((p) => p.id === 'tomorrow')?.wakeAt ?? new Date(Date.now() + 60 * 60 * 1000);
    return wallClockValue(snoozedUntil ? new Date(snoozedUntil) : start, zone);
  });
  const [customError, setCustomError] = useState('');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const choose = (wakeAt: Date) => {
    dialogRef.current?.close();
    onSnooze(wakeAt);
  };

  const submitCustom = () => {
    const wakeAt = customWakeAt(custom, zone);
    if (!wakeAt) {
      setCustomError('Pick a date and time.');
      return;
    }
    if (wakeAt.getTime() <= Date.now()) {
      setCustomError('Pick a time in the future.');
      return;
    }
    choose(wakeAt);
  };

  return (
    <dialog
      ref={dialogRef}
      className="mail-snooze-dialog"
      aria-labelledby={titleID}
      data-testid="mail-snooze-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={onClose}
    >
      {showCustom ? (
        <form
          method="dialog"
          onSubmit={(event) => {
            event.preventDefault();
            submitCustom();
          }}
        >
          <h2 id={titleID}>Snooze until</h2>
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
              aria-describedby={`${titleID}-zone ${titleID}-error`}
              required
            />
          </label>
          <p id={`${titleID}-zone`} className="mail-snooze-zone">
            Times are in {zone.replaceAll('_', ' ')}.
          </p>
          <p id={`${titleID}-error`} className="mail-snooze-error" role="alert">
            {customError}
          </p>
          <div className="mail-snooze-dialog-actions">
            <button type="button" className="secondary-button" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="primary-button">
              Snooze
            </button>
          </div>
        </form>
      ) : (
        <div className="grid gap-1">
          <h2 id={titleID} className="mail-snooze-current">
            {snoozedUntil ? `Snoozed until ${formatWakeAt(new Date(snoozedUntil), zone, dateTimePrefs)}` : 'Snooze until…'}
          </h2>
          {presets.map((p) => (
            <button
              key={p.id}
              type="button"
              className="mail-snooze-item"
              disabled={!p.wakeAt}
              onClick={() => p.wakeAt && choose(p.wakeAt)}
            >
              <span>{p.label}</span>
              <small>{p.wakeAt ? formatWakeAt(p.wakeAt, zone, dateTimePrefs) : p.note}</small>
            </button>
          ))}
          <button
            type="button"
            className="mail-snooze-item"
            onClick={() => {
              setCustomError('');
              setShowCustom(true);
            }}
          >
            <span>
              <CalendarClock size={14} aria-hidden="true" /> Pick a date and time…
            </span>
          </button>
          {canUnsnooze && onUnsnooze && (
            <button
              type="button"
              className="mail-snooze-item"
              onClick={() => {
                dialogRef.current?.close();
                onUnsnooze();
              }}
            >
              <span>
                <AlarmClockOff size={14} aria-hidden="true" /> Unsnooze now
              </span>
            </button>
          )}
          <div className="mail-snooze-dialog-actions pt-2">
            <button type="button" className="secondary-button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
