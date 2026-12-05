import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError } from '../api/result';
import { isIndexing } from '../drive/listing';
import { useWorkspaceEventDispatcher } from '../realtime/use-workspace-events';
import {
  createNoteRequest, getNoteRequest, NoteConflictError, renameNoteRequest, saveNoteRequest,
  type NoteDocument,
} from './api';
import { formatLinkUpdates } from './link-updates';
import {
  noteDraftAccess, readNoteDraft, writeNoteDraft, type NoteDraft, type RecoveryAction, type RecoveryAttempt,
} from './note-recovery';

type Problem = { kind: 'missing' } | { kind: 'conflict'; latest?: NoteDocument };
type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved';

type View = {
  doc: NoteDocument | null;
  source: { content: string; revision: number };
  loading: 'opening' | 'indexing' | 'ready' | 'error';
  problem: Problem | null;
  comparisonDraft: string;
  offline: boolean;
  local: 'pending' | 'stored' | 'failed';
  status: SaveStatus;
  isDirty: boolean;
  notice: string;
  error: string;
  working: boolean;
};

const autosaveDelay = 450;
const retryDelay = 2000;
const recoveryDelay = 150;

function isMissing(error: unknown) {
  return error instanceof APIError && (error.status === 404 || error.code === 'not_markdown');
}

function isDisconnected(error: unknown) {
  return error instanceof TypeError ||
    error instanceof APIError && [502, 503, 504].includes(error.status);
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof APIError ? error.message : fallback;
}

function fileCopyName(doc: NoteDocument, conflict: boolean) {
  const now = new Date();
  const part = (value: number) => String(value).padStart(2, '0');
  const date = `${now.getFullYear()}-${part(now.getMonth() + 1)}-${part(now.getDate())}`;
  const time = `${part(now.getHours())}-${part(now.getMinutes())}`;
  const suffix = conflict ? ` (conflict ${date} ${time}).md` : ' (recovered).md';
  const title = doc.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'Recovered note';
  const encoder = new TextEncoder();
  let bytes = encoder.encode(suffix).length;
  let stem = '';
  for (const character of title) {
    bytes += encoder.encode(character).length;
    if (bytes > 255) break;
    stem += character;
  }
  return stem + suffix;
}

export function useNoteSession(userID: string, itemID: string) {
  const queryClient = useQueryClient();
  const dispatcher = useWorkspaceEventDispatcher();
  const [view, setView] = useState<View>({
    doc: null, source: { content: '', revision: 0 }, loading: 'opening', problem: null, comparisonDraft: '',
    offline: false, local: 'pending', status: 'idle', isDirty: false, notice: '', error: '', working: false,
  });
  const session = useRef({
    active: false,
    base: null as NoteDocument | null,
    draft: '',
    problem: null as Problem | null,
    offline: false,
    validate: false,
    validating: false,
    refreshQueued: false,
    reader: null as AbortController | null,
    refreshPromise: null as Promise<void> | null,
    recovery: null as Promise<NoteDraft | undefined> | null,
    draftAccess: null as ReturnType<typeof noteDraftAccess> | null,
    attempt: undefined as RecoveryAttempt | undefined,
    attemptedSave: undefined as string | undefined,
    saveFailed: false,
    operation: null as Promise<unknown> | null,
    saveTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    refreshTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    savedTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    recoveryTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    noticeTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    storageRevision: 0,
  }).current;

  const dirty = () => Boolean(session.base && (
    session.draft !== session.base.content ||
    (session.attemptedSave !== undefined && session.draft !== session.attemptedSave)
  ));
  const update = (changes: Partial<View>) => {
    if (session.active) setView((current) => ({ ...current, ...changes, isDirty: dirty() }));
  };
  const draft = () => session.draft;

  function accessDraft() {
    session.draftAccess ??= noteDraftAccess(userID, itemID).catch((error: unknown) => {
      session.draftAccess = null;
      throw error;
    });
    return session.draftAccess;
  }

  function persistDraft() {
    clearTimeout(session.recoveryTimer);
    session.recoveryTimer = undefined;
    const revision = ++session.storageRevision;
    const entry = session.base && dirty() ? {
      base: session.base, content: session.draft, conflicted: session.problem?.kind === 'conflict',
      attempt: session.attempt, attemptedSave: session.attemptedSave,
    } : undefined;
    if (entry) update({ local: 'pending' });
    return accessDraft().then((access) => writeNoteDraft(access, entry)).then(
      () => { if (revision === session.storageRevision) update({ local: 'stored' }); },
      () => { if (revision === session.storageRevision) update({ local: 'failed' }); },
    );
  }

  function announce(notice: string) {
    clearTimeout(session.noticeTimer);
    update({ notice });
    session.noticeTimer = setTimeout(() => update({ notice: '' }), 4000);
  }

  function clearSaveTimer() {
    clearTimeout(session.saveTimer);
    session.saveTimer = undefined;
  }

  function setProblem(problem: Problem | null) {
    session.problem = problem;
    if (problem) clearSaveTimer();
    update({ problem, comparisonDraft: problem ? session.draft : '' });
  }

  function showDraft() {
    const { base, draft } = session;
    setView((current) => ({
      ...current, loading: 'ready', doc: base,
      source: { revision: current.source.revision + 1, content: draft },
    }));
  }

  function adopt(loaded: NoteDocument) {
    const resetEditor = !session.base || session.draft !== loaded.content;
    const clearStatus = resetEditor || dirty() || session.problem;
    clearSaveTimer();
    session.base = loaded;
    session.draft = loaded.content;
    session.attempt = undefined;
    session.attemptedSave = undefined;
    session.saveFailed = false;
    setProblem(null);
    update({ doc: loaded, error: '', loading: 'ready', ...(clearStatus ? { status: 'idle' } : {}) });
    if (resetEditor) showDraft();
  }

  function invalidateLists() {
    void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
    void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
  }

  function requestRefresh(validate = false, delay = 50) {
    if (!session.active) return;
    session.validate ||= validate;
    // A new event can shorten a delayed connectivity retry.
    clearTimeout(session.refreshTimer);
    session.refreshTimer = setTimeout(() => void refresh(), delay);
  }

  function disconnected() {
    session.offline = true;
    session.validate = true;
    clearSaveTimer();
    update({ offline: true, status: 'idle' });
    if (dirty()) void persistDraft();
    requestRefresh(true, retryDelay);
  }

  async function refresh() {
    if (session.operation || session.reader) {
      session.refreshQueued = true;
      return;
    }
    const reader = new AbortController();
    session.reader = reader;
    const mustValidate = session.validate;
    session.validate = false;
    session.validating = mustValidate;
    const previous = session.base;
    let resumeSave = false;

    const run = (async () => {
      try {
        const recovery = session.recovery;
        const [latest, restored] = await Promise.all([
          getNoteRequest(itemID, reader.signal).catch((error: unknown) => error),
          recovery,
        ]);
        if (!session.active || reader.signal.aborted) return;
        if (restored && (!previous && (isMissing(latest) || isDisconnected(latest) || isNoteDocument(latest)))) {
          session.base = restored.base;
          session.draft = restored.content;
          session.attempt = restored.attempt;
          session.attemptedSave = restored.attemptedSave;
          update({ local: 'stored' });
          if (restored.conflicted) setProblem({ kind: 'conflict' });
          showDraft();
        }
        if (isNoteDocument(latest)) {
          session.recovery = null;
          session.offline = false;
          update({ offline: false });
          // Storage can commit a write even when the response never reaches
          // the browser. New edits then belong on top of that committed version.
          const attemptedSave = session.attemptedSave;
          const acknowledged = attemptedSave === latest.content;
          session.attemptedSave = undefined;
          if (acknowledged) {
            session.base = latest;
            session.saveFailed = false;
            setProblem(null);
          }
          const base = session.base;
          const moved = Boolean(previous && previous.path !== latest.path);
          const changed = Boolean(previous && previous.content !== latest.content);
          const problem = session.problem;
          if ((problem?.kind === 'conflict' && session.draft !== latest.content) ||
              (dirty() && base?.content !== latest.content && session.draft !== latest.content &&
              (mustValidate || restored || session.saveFailed || problem?.kind === 'missing'))) {
            setProblem({ kind: 'conflict', latest });
            // Follow the item's live location while keeping the base bytes and
            // ETag against which local changes were made.
            session.base = base ? { ...latest, content: base.content, etag: base.etag } : latest;
            update({ doc: session.base, error: '' });
            if (dirty()) persistDraft();
          } else if (!dirty() || session.draft === latest.content) {
            const wasDirty = dirty();
            adopt(latest);
            if (restored || wasDirty || attemptedSave !== undefined) persistDraft();
            if (moved) announce(`Moved to ${latest.path}`);
            else if (changed && !acknowledged) announce('Updated from storage');
          } else if (base) {
            // A move or metadata-only edit can change the ETag. With the same
            // bytes it is safe to keep writing against the new location.
            const sameBytes = latest.content === base.content;
            session.base = sameBytes ? latest : { ...latest, content: base.content, etag: base.etag };
            setProblem(null);
            update({ doc: session.base });
            if (moved) announce(`Moved to ${latest.path}`);
            if (attemptedSave !== undefined || (sameBytes && (latest.etag !== base.etag || moved))) persistDraft();
            resumeSave = sameBytes || mustValidate || Boolean(restored) || problem?.kind === 'missing';
          }
          return;
        }
        if (isMissing(latest)) {
          session.recovery = null;
          session.offline = false;
          setProblem({ kind: 'missing' });
          update({ offline: false, loading: 'ready', error: '' });
          if (session.base && !dirty()) showDraft();
        } else if (isDisconnected(latest) || isIndexing(latest)) {
          if (!session.base) {
            update({
              loading: isIndexing(latest) ? 'indexing' : 'error',
              error: errorMessage(latest, 'Could not connect to storage.'),
            });
          }
          disconnected();
        } else {
          session.offline = false;
          update({
            loading: session.base ? 'ready' : 'error',
            offline: false,
            error: errorMessage(latest, 'Could not open this Markdown file.'),
          });
        }
      } finally {
        if (session.reader === reader) {
          session.reader = null;
          session.refreshPromise = null;
          session.validating = false;
          if (session.refreshQueued) {
            session.refreshQueued = false;
            requestRefresh();
          }
          if (resumeSave) scheduleSave();
        }
      }
    })();
    session.refreshPromise = run;
    await run;
  }

  const refreshFromEvent = useEffectEvent((validate: boolean) => requestRefresh(validate));
  const persistHiddenDraft = useEffectEvent(() => {
    if (document.visibilityState === 'hidden' && session.recoveryTimer) void persistDraft();
  });

  useEffect(() => {
    session.active = true;
    session.recovery = accessDraft().then(readNoteDraft).catch(() => undefined);
    const reconnect = () => refreshFromEvent(true);
    const offline = () => {
      session.offline = true;
      session.validate = true;
      clearTimeout(session.saveTimer);
      session.saveTimer = undefined;
      update({ offline: true });
    };
    window.addEventListener('online', reconnect);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', persistHiddenDraft);
    refreshFromEvent(true);
    return () => {
      session.active = false;
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', persistHiddenDraft);
      if (session.recoveryTimer) void persistDraft();
      session.reader?.abort();
      session.reader = null;
      clearTimeout(session.saveTimer);
      clearTimeout(session.refreshTimer);
      clearTimeout(session.savedTimer);
      clearTimeout(session.noticeTimer);
    };
  }, [itemID, session, userID]);

  useEffect(() => {
    if (!dispatcher || dispatcher.userID !== userID) return;
    return dispatcher.subscribeNoteRefresh(itemID, (reconnect) => refreshFromEvent(reconnect));
  }, [dispatcher, itemID, userID]);

  function runOperation<T>(action: () => Promise<T>): Promise<T> | undefined {
    if (session.operation || !session.active) return;
    if (session.reader) {
      session.reader.abort();
      session.reader = null;
      session.validate ||= session.validating;
      session.validating = false;
      session.refreshQueued = true;
    }
    const operation = action().finally(() => {
      session.operation = null;
      if (session.refreshQueued) {
        session.refreshQueued = false;
        requestRefresh();
      }
      update({ working: false });
    });
    session.operation = operation;
    update({ working: true });
    return operation;
  }

  function scheduleSave() {
    clearSaveTimer();
    if (!dirty() || session.problem || session.offline || session.validate || session.validating) return;
    update({ status: 'dirty' });
    session.saveTimer = setTimeout(() => void flushSave(), autosaveDelay);
  }

  function onChange(content: string) {
    if (content !== session.draft) session.attempt = undefined;
    session.draft = content;
    ++session.storageRevision;
    update(!session.recoveryTimer ? { local: 'pending' } : {});
    clearTimeout(session.recoveryTimer);
    session.recoveryTimer = setTimeout(() => void persistDraft(), recoveryDelay);
    if (session.problem?.kind === 'conflict') update({ comparisonDraft: content });
    if (!session.operation) scheduleSave();
  }

  function reportWriteFailure(error: unknown, fallback: string) {
    if (error instanceof NoteConflictError) {
      setProblem({ kind: 'conflict' });
      if (dirty()) persistDraft();
      requestRefresh();
    } else if (isMissing(error)) {
      // The item may be between paths while the scanner reconciles its ID.
      // Re-read it by ID, then show the deletion actions if it is still absent.
      setProblem({ kind: 'missing' });
      requestRefresh(true);
    } else if (isDisconnected(error)) {
      disconnected();
    } else {
      session.saveFailed = true;
      update({ error: errorMessage(error, fallback) });
    }
  }

  async function save(etag: string) {
    await runOperation(async () => {
      clearSaveTimer();
      clearTimeout(session.savedTimer);
      clearTimeout(session.noticeTimer);
      const content = session.draft;
      session.attemptedSave = content;
      session.saveFailed = false;
      update({ status: 'saving', error: '', notice: '' });
      try {
        const saved = await saveNoteRequest(itemID, content, etag);
        if (!session.active) return;
        session.attemptedSave = undefined;
        session.base = { ...saved, content };
        setProblem(null);
        update({ doc: session.base, status: 'saved' });
        persistDraft();
        invalidateLists();
        if (dirty()) {
          scheduleSave();
        } else {
          session.savedTimer = setTimeout(() => update({ status: 'idle' }), 2000);
        }
      } catch (error) {
        if (!session.active) return;
        if (!isDisconnected(error)) {
          session.attemptedSave = undefined;
          if (!dirty()) persistDraft();
        }
        update({ status: 'idle' });
        reportWriteFailure(error, 'Could not save changes.');
      }
    });
  }

  async function flushSave() {
    await session.operation?.catch(() => undefined);
    if (session.validating && session.refreshPromise) {
      await session.refreshPromise.catch(() => undefined);
    }
    while (!session.problem && !session.offline && !session.validate && !session.validating && session.base && dirty()) {
      await save(session.base.etag);
      if (!session.active || session.saveFailed || session.problem || session.offline) break;
    }
  }

  async function rename(name: string) {
    await session.operation?.catch(() => undefined);
    return await runOperation(async () => {
      if (!session.base || session.problem || session.offline) return false;
      if (name === session.base.name) return true;
      clearSaveTimer();
      try {
        const saved = await renameNoteRequest(itemID, name, session.base.etag);
        if (!session.active) return false;
        const base = session.base;
        const { content, link_updates, ...metadata } = saved;
        if (content === undefined || content === base.content) {
          session.base = { ...metadata, content: base.content };
          update({ doc: session.base, error: '' });
        } else if (dirty() && session.draft !== content) {
          setProblem({ kind: 'conflict', latest: { ...metadata, content } });
          session.base = { ...metadata, content: base.content, etag: base.etag };
          update({ doc: session.base, error: '' });
        } else {
          adopt({ ...metadata, content });
        }
        if (dirty()) persistDraft();
        const message = formatLinkUpdates(link_updates);
        if (message) announce(message);
        invalidateLists();
        return true;
      } catch (error) {
        if (!session.active) return false;
        if (!isDisconnected(error) && !isMissing(error) && !(error instanceof NoteConflictError)) throw error;
        reportWriteFailure(error, 'Could not rename this note.');
        return false;
      } finally {
        if (session.active) scheduleSave();
      }
    });
  }

  async function reloadLatest() {
    return await runOperation(async () => {
      try {
        const latest = await getNoteRequest(itemID);
        if (!session.active) return false;
        adopt(latest);
        persistDraft();
        invalidateLists();
        return true;
      } catch (error) {
        if (!session.active) return false;
        if (isMissing(error)) {
          setProblem({ kind: 'missing' });
          return true;
        }
        throw error;
      }
    });
  }

  async function createRecovery(action: RecoveryAction) {
    return await runOperation(async () => {
      const base = session.base;
      if (!base || !dirty()) return;
      const content = session.draft;
      const conflict = session.problem?.kind === 'conflict';
      let params = session.attempt?.action === action ? session.attempt.params : {
        parentID: base.parent_id || undefined,
        name: action === 'recreate' ? base.name : fileCopyName(base, conflict),
        driveDestination: true, autoNumber: action === 'copy',
        idempotencyKey: newIdempotencyKey(),
      };
      update({ error: '', notice: '' });
      clearTimeout(session.noticeTimer);
      try {
        let created: NoteDocument;
        session.attempt = { action, params };
        await persistDraft();
        try {
          created = await createNoteRequest({ ...params, content });
        } catch (error) {
          // If the original parent also disappeared, Save as copy still has
          // a safe destination. Recreate must keep the original path.
          if (action !== 'copy' || !params.parentID || !isMissing(error) || session.draft !== content) throw error;
          params = { ...params, parentID: undefined, idempotencyKey: newIdempotencyKey() };
          session.attempt = { action, params };
          await persistDraft();
          created = await createNoteRequest({ ...params, content });
        }
        if (!session.active) return;
        session.attempt = undefined;
        invalidateLists();
        if (session.draft !== content) {
          announce(`Saved ${created.path}. Newer edits are still open.`);
          return;
        }
        await discard();
        return created;
      } catch (error) {
        if (!session.active) return;
        update({ error: errorMessage(error, 'Could not save the recovery file. Your draft is still open.') });
      }
    });
  }

  function discard() {
    clearSaveTimer();
    session.draft = session.base?.content ?? '';
    session.attempt = undefined;
    session.attemptedSave = undefined;
    setProblem(null);
    return persistDraft();
  }

  return {
    ...view, dirty, draft, onChange, flushSave, rename, reloadLatest, createRecovery, discard,
    refresh: () => requestRefresh(true, 0),
    overwrite: (etag: string) => save(etag),
    pending: () => Boolean(session.operation),
  };
}

function isNoteDocument(value: unknown): value is NoteDocument {
  return typeof value === 'object' && value !== null && 'content' in value && 'etag' in value;
}
