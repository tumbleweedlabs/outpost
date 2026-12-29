/*
 * SwitchRow: one on/off setting that saves the moment it is flipped. The
 * label and an optional line of help sit on the left, the switch on the right.
 * `note` is a second line for the setting's state, such as "Blocked by the
 * browser", and is read out with the switch.
 *
 *   <SwitchRow label="New mail notifications" description="…" checked={on}
 *     onChange={(next) => save(next)} />
 *
 * `saved` shows a SavedMark beside the label; pass the count from
 * useSavedMarks, so only the setting that saved says so.
 *
 * SavedMark: a small "Saved" that fades after a moment. It always sits right
 * after the name of the setting that saved (SettingName does that for other
 * controls), and `count` goes up after each save; it stays in the page as the
 * polite status, so a screen reader hears it once.
 *
 *   const marks = useSavedMarks();
 *   <SwitchRow … saved={marks.count('sort')} onChange={(on) => save(on, () => marks.saved('sort'))} />
 *   <SettingName htmlFor={id} saved={marks.count('layout')}>Layout</SettingName>
 */
import { Check } from 'lucide-react';
import { useCallback, useId, useState, type ReactNode } from 'react';
import './switch-row.css';

export function SwitchRow({
  label,
  description,
  note,
  checked,
  disabled = false,
  busy = false,
  saved,
  onChange,
}: {
  label: ReactNode;
  description?: ReactNode;
  note?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  busy?: boolean;
  saved?: number;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  const described =
    [description && id + '-description', note && id + '-note'].filter(Boolean).join(' ') ||
    undefined;
  return (
    <div className="switch-row" data-disabled={disabled || undefined}>
      <SettingName htmlFor={id} className="switch-row-label" saved={saved}>
        {label}
      </SettingName>
      {description && (
        <p id={id + '-description'} className="switch-row-description">
          {description}
        </p>
      )}
      {note && (
        <p id={id + '-note'} className="switch-row-note">
          {note}
        </p>
      )}
      <input
        id={id}
        className="ui-switch"
        type="checkbox"
        role="switch"
        aria-checked={checked}
        checked={checked}
        disabled={disabled}
        aria-busy={busy || undefined}
        aria-describedby={described}
        onChange={(event) => {
          if (!busy) onChange(event.currentTarget.checked);
        }}
      />
    </div>
  );
}

/** A setting's name, with its SavedMark right after it. */
export function SettingName({
  htmlFor,
  saved,
  className,
  children,
}: {
  htmlFor?: string;
  saved?: number;
  className?: string;
  children: ReactNode;
}) {
  const Name = htmlFor ? 'label' : 'span';
  return (
    <span className={'setting-name' + (className ? ' ' + className : '')}>
      <Name htmlFor={htmlFor}>{children}</Name>
      {saved !== undefined && <SavedMark count={saved} />}
    </span>
  );
}

/** Which setting saved last, so only its SavedMark shows. */
export function useSavedMarks() {
  const [last, setLast] = useState({ key: '', count: 0 });
  const saved = useCallback(
    (key: string) => setLast((prev) => ({ key, count: prev.count + 1 })),
    [],
  );
  return { saved, count: (key: string) => (last.key === key ? last.count : 0) };
}

export function SavedMark({ count }: { count: number }) {
  return (
    <span className="saved-mark" role="status">
      {count > 0 && (
        <span key={count} className="saved-mark-text">
          <Check size={14} aria-hidden="true" />
          Saved
        </span>
      )}
    </span>
  );
}
