import { useId, useState } from 'react';
import { formatSize } from '../drive/views';

/*
 * A storage size typed as an amount and a unit (MB, GB, TB), never bytes.
 * The form receives the size in bytes under `name`; zero means no limit.
 */

const units = [
  ['MB', 1e6],
  ['GB', 1e9],
  ['TB', 1e12],
] as const;
type Unit = (typeof units)[number][0];

/** Storage warnings begin at this share of the threshold. */
export const warningShare = 0.85;

function split(bytes: number): { amount: string; unit: Unit } {
  if (bytes <= 0) return { amount: '10', unit: 'GB' };
  for (const [unit, size] of [...units].reverse()) {
    if (bytes >= size) return { amount: String(Number((bytes / size).toPrecision(6))), unit };
  }
  return { amount: String(Number((bytes / 1e6).toPrecision(6))), unit: 'MB' };
}

export function SizeField({
  label,
  name,
  initialBytes,
  disabled = false,
}: {
  label: string;
  name: string;
  /** Zero means no limit. */
  initialBytes: number;
  disabled?: boolean;
}) {
  const start = split(initialBytes);
  const [limited, setLimited] = useState(initialBytes > 0);
  const [amount, setAmount] = useState(start.amount);
  const [unit, setUnit] = useState<Unit>(start.unit);
  const amountID = useId();
  const helpID = useId();
  const parsed = Number(amount);
  const bytes =
    limited && Number.isFinite(parsed) && parsed > 0
      ? Math.round(parsed * units.find(([name]) => name === unit)![1])
      : 0;
  return (
    <fieldset className="admin-size-field" disabled={disabled}>
      <legend>{label}</legend>
      <label className="check-field">
        <input
          type="checkbox"
          checked={!limited}
          onChange={(event) => setLimited(!event.target.checked)}
        />
        <span>No limit</span>
      </label>
      {limited && (
        <div className="admin-size-inputs">
          <label htmlFor={amountID} className="sr-only">
            Amount
          </label>
          <input
            id={amountID}
            type="number"
            inputMode="decimal"
            min={0.001}
            step="any"
            required
            value={amount}
            aria-describedby={helpID}
            onChange={(event) => setAmount(event.target.value)}
          />
          <select
            aria-label="Unit"
            value={unit}
            onChange={(event) => setUnit(event.target.value as Unit)}
          >
            {units.map(([name]) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
      )}
      <p id={helpID} className="muted">
        {limited && bytes > 0
          ? `Warnings begin at ${formatSize(bytes * warningShare)}. Uploads stay available.`
          : 'Nobody is warned about their storage.'}
      </p>
      <input type="hidden" name={name} value={bytes} />
    </fieldset>
  );
}

/** A threshold in plain words. */
export function thresholdText(bytes: number) {
  return bytes > 0 ? 'Warn at ' + formatSize(bytes) : 'No limit';
}
