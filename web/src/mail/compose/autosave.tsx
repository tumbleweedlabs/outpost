import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { APIError } from '../../api/result';
import type { SignatureContent } from './signature';
import {
  deleteDraft,
  deleteDraftKeepalive,
  fieldsFromDraft,
  getDraft,
  isBlank,
  keptFiles,
  saveDraft,
  type ComposeFields,
  type DraftRef,
  type MailDraft,
} from './drafts';

// How often the draft saves by itself while it is being changed.
export const autosaveDelayMs = 2000;

// What the footer shows about the stored copy. A conflict stops autosave
// until the User picks a side, so neither copy is ever overwritten silently.
export type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'conflict'; gone: boolean };

function isCalendarNotFound(error: unknown): boolean {
  return (
    error instanceof APIError && error.status === 404 && /calendar not found/iu.test(error.message)
  );
}

function isConflict(error: unknown): error is APIError {
  if (isCalendarNotFound(error)) return false;
  return error instanceof APIError && (error.status === 412 || error.status === 404);
}

// The stored draft behind one open message. It lives outside the sheet so an
// inline reply that moves to the docked sheet keeps writing the same draft,
// and keeps a conflict or a discard it already had.
interface DraftKeeper {
  ref: DraftRef | null;
  savedFields: string;
  // The fields the message opened with. A reply nobody touched is never
  // stored, just like an empty new message.
  openedWith: string;
  queue: Promise<unknown>;
  state: SaveState;
  // Set once the User discards, so a save already waiting in the queue or on
  // the autosave timer never stores the draft again.
  discarded: boolean;
  // Ref-counted hold while an external discard request (bulk discard / Empty
  // Drafts) is in flight, suppressing timed autosaves and 404 conflict banners
  // without discarding the keeper if the request fails.
  discardPending: number;
  // Notifies whichever sheet instance is currently mounted for this session.
  onState?: (next: SaveState) => void;
}

const keepers = new Map<number, DraftKeeper>();

// markDraftKeeperDiscarded marks an open compose session's draft as discarded
// externally (for example via bulk discard or Empty Drafts) so any queued or
// timed autosave becomes a no-op and never 404s or resurrects the draft.
export function markDraftKeeperDiscarded(sessionKey: number) {
  const keeper = keepers.get(sessionKey);
  if (!keeper) return;
  keeper.discarded = true;
  keeper.ref = null;
}

// holdDraftKeeperDiscard pauses autosave and suppresses 404 conflict states on
// an open compose session while a discard request targeting it is in flight.
// Calling the returned release function resumes normal saving if the request
// fails (when `discarded` was not set).
export function holdDraftKeeperDiscard(sessionKey: number): () => void {
  const keeper = keepers.get(sessionKey);
  if (!keeper) return () => undefined;
  keeper.discardPending += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    keeper.discardPending = Math.max(0, keeper.discardPending - 1);
  };
}

// Test helper for asserting keeper hold/discard state without exposing the map.
export function getDraftKeeperFlagsForTest(
  sessionKey: number,
): { discarded: boolean; discardPending: number } | null {
  const keeper = keepers.get(sessionKey);
  return keeper ? { discarded: keeper.discarded, discardPending: keeper.discardPending } : null;
}

// Test helper to register a keeper for a session key outside a React render.
export function registerDraftKeeperForTest(sessionKey: number, ref: DraftRef | null) {
  keepers.set(sessionKey, {
    ref,
    savedFields: '',
    openedWith: '',
    queue: Promise.resolve(),
    state: { kind: 'idle' },
    discarded: false,
    discardPending: 0,
  });
}

// useDraft keeps one stored draft in step with the sheet. Saves run one at a
// time, a save with nothing new is skipped, and an untouched message is never
// stored. Besides the set moments (closing, minimizing, popping out, opening
// another message, leaving the tab, sending), the draft saves itself every
// autosaveDelayMs while it is being changed.
//
// Every save carries the version it last saw. When another tab or device
// saved in between, the save fails instead of overwriting, and the sheet asks
// which copy to keep.
// signature is the From identity's signature while the message carries it:
// left untouched, it does not count as something typed.
export function useDraft(
  sessionKey: number,
  initial: DraftRef | undefined,
  initialFields: ComposeFields,
  signature?: SignatureContent,
  onRefChange?: (ref: DraftRef | null) => void,
) {
  const signatureRef = useRef(signature);
  signatureRef.current = signature;
  const onRefChangeRef = useRef(onRefChange);
  onRefChangeRef.current = onRefChange;
  const [keeper] = useState(() => {
    const existing = keepers.get(sessionKey);
    if (existing) return existing;
    const opened = JSON.stringify(initialFields);
    const created: DraftKeeper = {
      ref: initial ?? null,
      savedFields: initial ? opened : '',
      openedWith: opened,
      queue: Promise.resolve(),
      state: { kind: 'idle' },
      discarded: false,
      discardPending: 0,
    };
    // Only the newest message needs its keeper; older ones are closed.
    keepers.clear();
    keepers.set(sessionKey, created);
    return created;
  });
  useEffect(() => {
    onRefChangeRef.current?.(keeper.ref);
  }, [keeper]);
  const [state, setShownState] = useState<SaveState>(keeper.state);
  useEffect(() => {
    keeper.onState = setShownState;
    setShownState(keeper.state);
    return () => {
      if (keeper.onState === setShownState) keeper.onState = undefined;
    };
  }, [keeper]);
  const setState = useCallback(
    (next: SaveState) => {
      keeper.state = next;
      keeper.onState?.(next);
    },
    [keeper],
  );

  const save = useCallback(
    (fields: ComposeFields, force = false): Promise<DraftRef | null> => {
      const run = async () => {
        if (keeper.discarded || keeper.discardPending > 0) return null;
        const snapshot = JSON.stringify(fields);
        if (keeper.ref && snapshot === keeper.savedFields) return keeper.ref;
        const untouched = isBlank(fields, signatureRef.current) || snapshot === keeper.openedWith;
        if (!fields.accountID || (!keeper.ref && !force && untouched)) return keeper.ref;
        setState({ kind: 'saving' });
        try {
          const draft = await saveDraft(keeper.ref, fields);
          if (keeper.discarded || keeper.discardPending > 0) return null;
          keeper.ref = { id: draft.id, etag: draft.etag };
          keeper.savedFields = snapshot;
          onRefChangeRef.current?.(keeper.ref);
          setState({ kind: 'saved' });
          return keeper.ref;
        } catch (error) {
          if (keeper.discarded || keeper.discardPending > 0) return null;
          if (keeper.ref && isConflict(error)) {
            setState({ kind: 'conflict', gone: error.status === 404 });
            throw new Error(
              error.status === 404
                ? 'This draft was sent or deleted somewhere else.'
                : 'This draft was changed somewhere else.',
            );
          }
          setState({ kind: 'idle' });
          throw error;
        }
      };
      const next = keeper.queue.then(run, run);
      keeper.queue = next.catch(() => undefined);
      return next;
    },
    [keeper, setState],
  );

  // autosave is the timed save. It never runs while a conflict waits for the
  // User or while an external discard request for this draft is in flight.
  const autosave = useCallback(
    (fields: ComposeFields) => {
      if (keeper.state.kind === 'conflict' || keeper.discarded || keeper.discardPending > 0) return;
      void save(fields).catch(() => undefined);
    },
    [keeper, save],
  );

  const discard = useCallback(async () => {
    keeper.discarded = true;
    try {
      await keeper.queue;
      if (keeper.ref) await deleteDraft(keeper.ref);
    } catch (error) {
      keeper.discarded = false; // the sheet stays open, so saving resumes
      throw error;
    }
    keeper.ref = null;
    onRefChangeRef.current?.(null);
  }, [keeper]);

  // Marks this draft discarded externally without issuing another DELETE.
  const markDiscarded = useCallback(() => {
    keeper.discarded = true;
    keeper.ref = null;
    onRefChangeRef.current?.(null);
  }, [keeper]);

  // Used during pop-out window teardown (pagehide), where async awaits cannot
  // finish. Marks discarded so visibilitychange/autosave never re-save.
  const discardKeepalive = useCallback(() => {
    if (keeper.discarded || !keeper.ref) return;
    keeper.discarded = true;
    deleteDraftKeepalive(keeper.ref);
    keeper.ref = null;
    onRefChangeRef.current?.(null);
  }, [keeper]);

  // Re-enables saving if the user typed new content while a blank-draft discard
  // was in flight and the sheet stayed open.
  const resume = useCallback(() => {
    keeper.discarded = false;
  }, [keeper]);

  // keepMine saves the sheet's copy over the newer one, after the User chose
  // to, and returns what it saved. A draft deleted elsewhere is stored again
  // as a new draft. Files removed elsewhere stay removed (keptFiles).
  const keepMine = useCallback(
    async (fields: ComposeFields): Promise<ComposeFields> => {
      await keeper.queue;
      let theirs: MailDraft | null = null;
      if (keeper.state.kind === 'conflict' && keeper.state.gone) {
        keeper.ref = null;
      } else if (keeper.ref) {
        try {
          theirs = await getDraft(keeper.ref.id);
          keeper.ref = { id: theirs.id, etag: theirs.etag };
        } catch (error) {
          if (error instanceof APIError && error.status === 404) keeper.ref = null;
          else throw error;
        }
      }
      const kept = keptFiles(fields, theirs);
      keeper.savedFields = '';
      setState({ kind: 'idle' });
      await save(kept, true);
      return kept;
    },
    [keeper, save, setState],
  );

  // loadTheirs drops the sheet's copy and returns the stored one.
  const loadTheirs = useCallback(async (): Promise<ComposeFields | null> => {
    await keeper.queue;
    if (!keeper.ref) return null;
    const theirs = await getDraft(keeper.ref.id);
    const fields = fieldsFromDraft(theirs);
    keeper.ref = { id: theirs.id, etag: theirs.etag };
    keeper.savedFields = JSON.stringify(fields);
    setState({ kind: 'saved' });
    return fields;
  }, [keeper, setState]);

  const currentRef = useCallback(() => keeper.ref, [keeper]);
  const hasStoredOrSaving = useCallback(
    () => keeper.ref !== null || keeper.state.kind === 'saving',
    [keeper],
  );
  const isUnsaved = useCallback(
    (fields: ComposeFields, sig?: SignatureContent) => {
      if (keeper.discarded) return false;
      const snapshot = JSON.stringify(fields);
      if (keeper.ref && snapshot === keeper.savedFields) return false;
      if (isBlank(fields, sig ?? signatureRef.current)) return false;
      return keeper.ref !== null || snapshot !== keeper.openedWith;
    },
    [keeper],
  );

  return useMemo(
    () => ({
      save,
      autosave,
      discard,
      markDiscarded,
      discardKeepalive,
      resume,
      keepMine,
      loadTheirs,
      currentRef,
      hasStoredOrSaving,
      isUnsaved,
      state,
    }),
    [
      save,
      autosave,
      discard,
      markDiscarded,
      discardKeepalive,
      resume,
      keepMine,
      loadTheirs,
      currentRef,
      hasStoredOrSaving,
      isUnsaved,
      state,
    ],
  );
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
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    },
    [],
  );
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
export function SaveConflict({
  gone,
  onKeepMine,
  onLoadTheirs,
}: {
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
