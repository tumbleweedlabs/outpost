import { X } from 'lucide-react';
import { flushSync } from 'react-dom';
import { useId, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';

// A loose check: the server does the real parsing. This only flags chips that
// are plainly not an address so the user sees it before sending.
const looksLikeAddress = /^[^\s@<>]+@[^\s@<>]+$/u;

export function addressOf(entry: string): string {
  const match = /<([^<>]+)>\s*$/u.exec(entry);
  return (match?.[1] ?? entry).trim();
}

export function isValidRecipient(entry: string): boolean {
  const address = addressOf(entry);
  const local = address.slice(0, address.lastIndexOf('@'));
  // A dot may not start or end the part before @, or sit beside another dot.
  return looksLikeAddress.test(address) && !/^\.|\.\.|\.$/u.test(local);
}

export function splitRecipients(text: string): string[] {
  // Split on commas and semicolons that sit outside quotes and angle brackets,
  // so "Doe, Jane" <jane@example.com> stays one entry.
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angle = 0;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === '<') angle++;
    else if (!quoted && char === '>') angle = Math.max(0, angle - 1);
    if (!quoted && angle === 0 && (char === ',' || char === ';' || char === '\n')) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

export function RecipientField({
  label,
  values,
  onChange,
  autoFocus,
  trailing,
}: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  autoFocus?: boolean;
  trailing?: ReactNode;
}) {
  const inputID = useId();
  const [text, setText] = useState('');

  function commit(raw: string) {
    const entries = splitRecipients(raw);
    if (entries.length > 0) onChange([...values, ...entries]);
    setText('');
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      // Sending with an address still being typed: make it a chip first, and
      // render it now so the send that this key starts includes it.
      if (text.trim()) flushSync(() => commit(text));
      return;
    }
    if ((event.key === 'Enter' && !event.metaKey && !event.ctrlKey) || event.key === ',' || event.key === ';') {
      if (text.trim()) {
        event.preventDefault();
        commit(text);
      } else if (event.key !== 'Enter') {
        event.preventDefault();
      }
      return;
    }
    if (event.key === 'Backspace' && text === '' && values.length > 0) {
      event.preventDefault();
      onChange(values.slice(0, -1));
    }
  }

  function onPaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData('text');
    if (splitRecipients(pasted).length > 1) {
      event.preventDefault();
      commit(text + pasted);
    }
  }

  return (
    <div className="compose-field compose-recipients">
      <label htmlFor={inputID} className="compose-field-label">{label}</label>
      <ul className="compose-chips" aria-label={`${label} recipients`}>
        {values.map((value, index) => {
          const valid = isValidRecipient(value);
          return (
            <li key={`${value}-${index}`} className="compose-chip" data-invalid={valid ? undefined : 'true'}
              title={valid ? value : `${value} is not an email address`}>
              <span className="compose-chip-text">{value}</span>
              <button type="button" className="compose-chip-remove" aria-label={`Remove ${value}`}
                onClick={() => onChange(values.filter((_, i) => i !== index))}>
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          );
        })}
        <li className="compose-chip-input">
          <input
            id={inputID}
            type="text"
            inputMode="email"
            autoComplete="off"
            spellCheck={false}
            autoFocus={autoFocus}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onBlur={() => { if (text.trim()) commit(text); }}
          />
        </li>
      </ul>
      {trailing}
    </div>
  );
}
