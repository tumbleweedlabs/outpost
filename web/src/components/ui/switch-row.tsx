/*
 * SwitchRow: one on/off setting that saves the moment it is flipped. The
 * label and an optional line of help sit on the left, the switch on the right.
 * `note` is a second line for the setting's state, such as "Blocked by the
 * browser", and is read out with the switch.
 *
 *   <SwitchRow label="New mail notifications" description="…" checked={on}
 *     onChange={(next) => save(next)} />
 *
 * SavedMark: a small "Saved" that fades after a moment. Put it beside
 * controls that save on change, and bump `count` after each save; it stays
 * in the page as the polite status, so a screen reader hears it once.
 *
 *   const [saves, setSaves] = useState(0);
 *   <SavedMark count={saves} />
 */
import { Check } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import './switch-row.css';

export function SwitchRow({ label, description, note, checked, disabled = false, busy = false, onChange }: {
  label: ReactNode; description?: ReactNode; note?: ReactNode;
  checked: boolean; disabled?: boolean; busy?: boolean; onChange: (checked: boolean) => void;
}) {
  const id = useId();
  const described = [description && id + '-description', note && id + '-note'].filter(Boolean).join(' ') || undefined;
  return (
    <div className="switch-row" data-disabled={disabled || undefined}>
      <label className="switch-row-label" htmlFor={id}>{label}</label>
      {description && <p id={id + '-description'} className="switch-row-description">{description}</p>}
      {note && <p id={id + '-note'} className="switch-row-note">{note}</p>}
      <input id={id} className="ui-switch" type="checkbox" role="switch" checked={checked}
        disabled={disabled} aria-busy={busy || undefined} aria-describedby={described}
        onChange={(event) => { if (!busy) onChange(event.currentTarget.checked); }} />
    </div>
  );
}

export function SavedMark({ count }: { count: number }) {
  return (
    <span className="saved-mark" role="status">
      {count > 0 && <span key={count} className="saved-mark-text"><Check size={14} aria-hidden="true" />Saved</span>}
    </span>
  );
}
