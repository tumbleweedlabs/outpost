import { useId, useRef, useState } from 'react';

export function CopyValue({
  label,
  value,
  multiline = false,
}: {
  label: string;
  value: string;
  multiline?: boolean;
}) {
  const id = useId();
  const [feedback, setFeedback] = useState('');
  const input = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const props = { id, value, readOnly: true, spellCheck: false, autoComplete: 'off' };
  return (
    <div className="account-field copy-value">
      <label htmlFor={id}>{label}</label>
      {multiline ? (
        <textarea
          {...props}
          ref={(element) => {
            input.current = element;
          }}
          rows={Math.min(8, value.split('\n').length)}
        />
      ) : (
        <input
          {...props}
          ref={(element) => {
            input.current = element;
          }}
        />
      )}
      <div className="account-actions">
        <button
          className="secondary-button"
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setFeedback('Copied.');
            } catch {
              input.current?.focus();
              input.current?.select();
              setFeedback('Selected. Use your device’s Copy command.');
            }
          }}
        >
          Copy
        </button>
        <span role="status">{feedback}</span>
      </div>
    </div>
  );
}
