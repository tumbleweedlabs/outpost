import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { APIError } from '../api/result';

/**
 * Edits a Drive name in place: in its row for a rename, or in a draft row for
 * a new folder. The part before the extension starts selected (a folder's
 * whole name). Enter saves, Escape cancels, and leaving the field saves a
 * changed name or cancels an unchanged one. A failed save keeps the editor
 * open with the error under it.
 */
export function DriveNameEditor({
  name = '',
  initialValue,
  initialError = '',
  kind,
  label,
  save,
  cancel,
}: {
  name?: string;
  initialValue?: string;
  initialError?: string;
  kind: 'file' | 'folder';
  label: string;
  save: (name: string) => Promise<void>;
  cancel: () => void;
}) {
  const startValue = initialValue ?? name;
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);
  const [hidden, setHidden] = useState(startValue.startsWith('.'));
  const errorID = useId();

  useEffect(() => {
    const field = input.current;
    if (!field) return;
    field.focus();
    field.setSelectionRange(0, selectionEnd(startValue, kind));
  }, [startValue, kind]);

  async function commit() {
    if (pending.current) return;
    const value = input.current?.value ?? '';
    if (initialValue === undefined && value === name) {
      cancel();
      return;
    }
    if (!value.trim()) {
      setError('Enter a name.');
      return;
    }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await save(value);
    } catch (reason) {
      setError(
        reason instanceof APIError || reason instanceof Error
          ? reason.message
          : 'Could not save the name. Try again.',
      );
      input.current?.focus();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Keys typed here belong to the field, not the list around it.
    event.stopPropagation();
    // Enter and Escape belong to an input method while it is composing text.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void commit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (!pending.current) cancel();
    }
  }

  const describedBy =
    [error && errorID, hidden && errorID + '-hidden'].filter(Boolean).join(' ') || undefined;
  return (
    <div className="drive-name-editor" data-busy={busy || undefined}>
      <input
        ref={input}
        type="text"
        aria-label={label}
        defaultValue={startValue}
        readOnly={busy}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        onChange={(event) => {
          setHidden(event.target.value.startsWith('.'));
          if (error) setError('');
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          // An open error keeps the editor until Enter or Escape.
          if (!pending.current && !error) void commit();
        }}
      />
      {error && (
        <p id={errorID} className="drive-name-error" role="alert">
          {error}
        </p>
      )}
      {hidden && !error && (
        <p id={errorID + '-hidden'} className="drive-name-note">
          This name starts with a dot and will be hidden in Drive.
        </p>
      )}
    </div>
  );
}

/** Where the selection ends: before the extension of a file, at the end of a folder. */
export function selectionEnd(name: string, kind: 'file' | 'folder') {
  if (kind === 'folder') return name.length;
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? dot : name.length;
}

/** A menu's final focus while a name editor is open: the editor, not the menu's trigger. */
export function nameEditorFocus() {
  return document.querySelector<HTMLElement>('.drive-name-editor input') ?? true;
}
