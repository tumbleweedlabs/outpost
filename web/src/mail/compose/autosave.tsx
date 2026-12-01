import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { APIError } from '../../api/result';
import { deleteDraft, fieldsFromDraft, getDraft, isBlank, saveDraft, type ComposeFields, type DraftRef } from './drafts';

// How often the draft saves by itself while it is being changed.
export const autosaveDelayMs = 2000;

// What the footer shows about the stored copy. A conflict stops autosave
// until the User picks a side, so neither copy is ever overwritten silently.
export type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'conflict'; gone: boolean };

function isConflict(error: unknown): error is APIError {
  return error instanceof APIError && (error.status === 412 || error.status === 404);
}

// useDraft keeps one stored draft in step with the sheet. Saves run one at a
// time, a save with nothing new is skipped, and an untouched new message is
// never stored. Besides the set moments (closing, minimizing, popping out,
// opening another message, leaving the tab, sending), the draft saves itself
// every autosaveDelayMs while it is being changed.
//
// Every save carries the version it last saw. When another tab or device
// saved in between, the save fails instead of overwriting, and the sheet asks
// which copy to keep.
export function useDraft(initial: DraftRef | undefined, initialFields: ComposeFields) {
  const ref = useRef<DraftRef | null>(initial ?? null);
  const [savedAtOpen] = useState(() => (initial ? JSON.stringify(initialFields) : ''));
  const savedFields = useRef(savedAtOpen);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const [state, setState] = useState<SaveState>({ kind: 'idle' });
  const conflicted = useRef(false);
  // Set once the User discards, so a save already waiting in the queue or on
  // the autosave timer never stores the draft again.
  const discarded = useRef(false);

  const save = useCallback((fields: ComposeFields, force = false): Promise<DraftRef | null> => {
    const run = async () => {
      if (discarded.current) return null;
      const snapshot = JSON.stringify(fields);
      if (ref.current && snapshot === savedFields.current) return ref.current;
      if (!fields.accountID || (!ref.current && !force && isBlank(fields))) return ref.current;
      setState({ kind: 'saving' });
      try {
        const draft = await saveDraft(ref.current, fields);
        ref.current = { id: draft.id, etag: draft.etag };
        savedFields.current = snapshot;
        setState({ kind: 'saved' });
        return ref.current;
      } catch (error) {
        if (ref.current && isConflict(error)) {
          conflicted.current = true;
          setState({ kind: 'conflict', gone: error.status === 404 });
          throw new Error(error.status === 404
            ? 'This draft was sent or deleted somewhere else.'
            : 'This draft was changed somewhere else.');
        }
        setState({ kind: 'idle' });
        throw error;
      }
    };
    const next = queue.current.then(run, run);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  // autosave is the timed save. It never runs while a conflict waits for the
  // User.
  const autosave = useCallback((fields: ComposeFields) => {
    if (conflicted.current) return;
    void save(fields).catch(() => undefined);
  }, [save]);

  const discard = useCallback(async () => {
    discarded.current = true;
    try {
      await queue.current;
      if (ref.current) await deleteDraft(ref.current);
    } catch (error) {
      discarded.current = false; // the sheet stays open, so saving resumes
      throw error;
    }
    ref.current = null;
  }, []);

  // keepMine saves the sheet's copy over the newer one, after the User chose
  // to. A draft deleted elsewhere is stored again as a new draft.
  const keepMine = useCallback(async (fields: ComposeFields) => {
    await queue.current;
    if (state.kind === 'conflict' && state.gone) {
      ref.current = null;
    } else if (ref.current) {
      try {
        const theirs = await getDraft(ref.current.id);
        ref.current = { id: theirs.id, etag: theirs.etag };
      } catch (error) {
        if (error instanceof APIError && error.status === 404) ref.current = null;
        else throw error;
      }
    }
    savedFields.current = '';
    conflicted.current = false;
    return save(fields, true);
  }, [save, state]);

  // loadTheirs drops the sheet's copy and returns the stored one.
  const loadTheirs = useCallback(async (): Promise<ComposeFields | null> => {
    await queue.current;
    if (!ref.current) return null;
    const theirs = await getDraft(ref.current.id);
    const fields = fieldsFromDraft(theirs);
    ref.current = { id: theirs.id, etag: theirs.etag };
    savedFields.current = JSON.stringify(fields);
    conflicted.current = false;
    setState({ kind: 'saved' });
    return fields;
  }, []);

  return useMemo(() => ({ save, autosave, discard, keepMine, loadTheirs, state }), [save, autosave, discard, keepMine, loadTheirs, state]);
}

// useAutosave saves `fields` autosaveDelayMs after the first change, and
// again every autosaveDelayMs while changes keep coming, so steady typing is
// saved too. Each timer saves the newest fields.
export function useAutosave(fields: ComposeFields, autosave: (fields: ComposeFields) => void) {
  const first = useRef(true);
  const latest = useRef(fields);
  const latestAutosave = useRef(autosave);
  const timer = useRef<number | null>(null);
  latest.current = fields;
  latestAutosave.current = autosave;
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      latestAutosave.current(latest.current);
    }, autosaveDelayMs);
  }, [fields]);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);
}

// SaveStatus is the footer's quiet note about the stored copy. "Saving…" is
// hidden from screen readers so only the settled "Saved" is announced.
export function SaveStatus({ state }: { state: SaveState }) {
  if (state.kind === 'saving') return <span aria-hidden="true">Saving…</span>;
  if (state.kind === 'saved') return <>Saved</>;
  return null;
}

// SaveConflict stops the sheet when its save lost to a newer one, and lets
// the User pick which copy to keep.
export function SaveConflict({ gone, onKeepMine, onLoadTheirs }: {
  gone: boolean;
  onKeepMine: () => void;
  onLoadTheirs: () => void;
}) {
  return (
    <div className="compose-conflict" role="alert" data-testid="compose-conflict">
      <p>
        {gone
          ? 'This draft was sent or deleted in another window. Your changes here are not saved.'
          : 'This draft was changed in another window or on another device. Your changes here are not saved yet.'}
      </p>
      <div className="compose-conflict-actions">
        <button type="button" className="secondary-button" onClick={onKeepMine}>
          {gone ? 'Save as a new draft' : 'Keep my version'}
        </button>
        {!gone && (
          <button type="button" className="secondary-button" onClick={onLoadTheirs}>
            Load the other version
          </button>
        )}
      </div>
    </div>
  );
}
