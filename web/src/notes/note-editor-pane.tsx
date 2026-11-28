import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useBlocker, useNavigate } from '@tanstack/react-router';
import type { EditorView } from '@codemirror/view';
import { AlertTriangle, ArrowLeft, Check, Copy, FolderInput, RotateCcw } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { APIError } from '../api/result';
import { preferencesQuery } from '../api/queries';
import { isIndexing } from '../drive/listing';
import { DriveOrganizeDialog, runDriveAction } from '../drive/organize';
import {
  getNoteRequest,
  NoteConflictError,
  renameNoteRequest,
  saveNoteRequest,
  toMarkdownFilename,
  type NoteConflictDetails,
  type NoteDocument,
} from './api';
import type { EditorMode } from './editor-buffer';
import { NoteTemplateDialog } from './templates';

const MarkdownEditor = lazy(() => import('./markdown-editor').then((m) => ({ default: m.MarkdownEditor })));

const AUTOSAVE_DELAY_MS = 450;

let lastCopyAnnouncement = '';

function legacyCopyText(text: string): boolean {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

export interface NoteEditorPaneProps {
  userID: string;
  itemID: string;
  surface: 'notes' | 'drive';
  backFolder?: string;
  autoFocusTitle?: boolean;
  onTitleFocused?: () => void;
  onOpen?: (note: NoteDocument) => void;
}

export function NoteEditorPane({
  userID,
  itemID,
  surface,
  backFolder,
  autoFocusTitle = false,
  onTitleFocused,
  onOpen,
}: NoteEditorPaneProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [doc, setDoc] = useState<NoteDocument | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'indexing' | 'not_found' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [mode, setMode] = useState<EditorMode>('styled');
  const [moveOpen, setMoveOpen] = useState(false);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const [insertTemplate, setInsertTemplate] = useState<(source: string) => void>();
  const openTemplate = useCallback((insert: (source: string) => void) => {
    setInsertTemplate(() => insert);
  }, []);

  const [titleValue, setTitleValue] = useState('');
  const [renameError, setRenameError] = useState('');
  const [renaming, setRenaming] = useState(false);

  const [saveState, setSaveState] = useState<'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict'>('idle');
  const [saveError, setSaveError] = useState('');
  const [conflict, setConflict] = useState<NoteConflictDetails | null>(null);
  const [reloadingLatest, setReloadingLatest] = useState(false);
  const [reloadError, setReloadError] = useState('');

  const [copyFeedback, setCopyFeedback] = useState<{ state: 'idle' | 'copied' | 'failed'; message: string }>({
    state: 'idle',
    message: '',
  });
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const reloadDialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelReloadButtonRef = useRef<HTMLButtonElement | null>(null);
  const leaveDialogRef = useRef<HTMLDialogElement | null>(null);
  const stayButtonRef = useRef<HTMLButtonElement | null>(null);

  const mountedRef = useRef(true);
  const activeItemRef = useRef(itemID);
  const etagRef = useRef('');
  const savedContentRef = useRef('');
  const draftContentRef = useRef('');
  const savedNameRef = useRef('');
  const savedTitleRef = useRef('');
  const conflictRef = useRef<NoteConflictDetails | null>(null);
  const savingRef = useRef(false);
  const inFlightSaveRef = useRef<Promise<void> | null>(null);
  const renamingRef = useRef(false);
  const queuedSaveRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shouldFocusTitleRef = useRef(autoFocusTitle);
  shouldFocusTitleRef.current = autoFocusTitle;

  const titleID = useId();
  const titleErrorID = useId();
  const reloadDialogTitleID = useId();
  const leaveDialogTitleID = useId();

  const clearTimers = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (savedBadgeTimerRef.current) {
      clearTimeout(savedBadgeTimerRef.current);
      savedBadgeTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimers();
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [clearTimers]);

  const applyLoadedDocument = useCallback((loaded: NoteDocument, bumpEpoch: boolean) => {
    etagRef.current = loaded.etag;
    savedContentRef.current = loaded.content;
    draftContentRef.current = loaded.content;
    savedNameRef.current = loaded.name;
    savedTitleRef.current = loaded.title;
    conflictRef.current = null;
    queuedSaveRef.current = false;
    setDoc(loaded);
    setTitleValue(loaded.title);
    setRenameError('');
    setConflict(null);
    setSaveState('idle');
    setSaveError('');
    setReloadError('');
    setLoadError('');
    setLoadState('ready');
    if (bumpEpoch) {
      setReloadEpoch((n) => n + 1);
    }
  }, []);

  const loadDocument = useCallback(async (signal?: AbortSignal, afterMove = false) => {
    if (!afterMove) setLoadState('loading');
    setLoadError('');
    clearTimers();
    try {
      const loaded = await getNoteRequest(itemID, signal);
      if (signal?.aborted || !mountedRef.current || activeItemRef.current !== itemID) return;

      // Enforce Notes vs Drive standalone routing by live Note Folder membership.
      if (surface === 'drive' && loaded.in_note_folder) {
        void navigate({ to: '/notes/$noteId', params: { noteId: loaded.id }, replace: true });
        return;
      }
      if (surface === 'notes' && !loaded.in_note_folder) {
        void navigate({
          to: '/drive',
          search: { folder: loaded.parent_id || undefined, file: loaded.id },
          replace: true,
        });
        return;
      }

      if (afterMove && loaded.content === savedContentRef.current && loaded.name === savedNameRef.current) {
        etagRef.current = loaded.etag;
        setDoc(loaded);
      } else {
        applyLoadedDocument(loaded, true);
      }
      onOpen?.(loaded);
    } catch (error) {
      if (signal?.aborted || !mountedRef.current || activeItemRef.current !== itemID) return;
      if (isIndexing(error)) {
        setLoadState('indexing');
        return;
      }
      if (error instanceof APIError && error.status === 404) {
        setLoadState('not_found');
        return;
      }
      setLoadState('error');
      setLoadError(error instanceof APIError ? error.message : 'Could not open this Markdown file.');
    }
  }, [applyLoadedDocument, clearTimers, itemID, navigate, onOpen, surface]);

  useEffect(() => {
    activeItemRef.current = itemID;
    const controller = new AbortController();
    void loadDocument(controller.signal);
    return () => {
      controller.abort();
      clearTimers();
    };
  }, [itemID, loadDocument, clearTimers]);

  // Retry cleanly while Workspace startup scan is still indexing.
  useEffect(() => {
    if (loadState !== 'indexing') return;
    const timer = setTimeout(() => {
      void loadDocument();
    }, 1000);
    return () => clearTimeout(timer);
  }, [loadState, loadDocument]);

  // Focus and select the inline title immediately when capturing a new Untitled note.
  useEffect(() => {
    if (loadState !== 'ready' || !doc || !shouldFocusTitleRef.current) return;
    const input = titleInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
    onTitleFocused?.();
  }, [loadState, doc, onTitleFocused]);

  const flushSave = useCallback(async () => {
    if (conflictRef.current) return;
    if (savingRef.current || renamingRef.current) {
      queuedSaveRef.current = true;
      return;
    }
    const contentToSave = draftContentRef.current;
    if (contentToSave === savedContentRef.current) {
      setSaveState((prev) => (prev === 'dirty' ? 'idle' : prev));
      return;
    }
    const etagToSend = etagRef.current;
    if (!etagToSend) return;

    const currentItem = itemID;
    savingRef.current = true;
    queuedSaveRef.current = false;
    setSaveState('saving');
    setSaveError('');
    if (savedBadgeTimerRef.current) {
      clearTimeout(savedBadgeTimerRef.current);
      savedBadgeTimerRef.current = null;
    }

    const runSave = (async () => {
      try {
        const result = await saveNoteRequest(currentItem, contentToSave, etagToSend);
        if (!mountedRef.current || activeItemRef.current !== currentItem) return;
        etagRef.current = result.etag;
        savedContentRef.current = contentToSave;
        setDoc((prev) => (prev ? { ...prev, ...result, content: contentToSave } : prev));
        void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
        void queryClient.invalidateQueries({ queryKey: ['drive', userID] });

        if (draftContentRef.current !== savedContentRef.current || queuedSaveRef.current) {
          queuedSaveRef.current = false;
          saveTimerRef.current = setTimeout(() => {
            saveTimerRef.current = null;
            void flushSave();
          }, AUTOSAVE_DELAY_MS);
          setSaveState('dirty');
        } else {
          setSaveState('saved');
          savedBadgeTimerRef.current = setTimeout(() => {
            savedBadgeTimerRef.current = null;
            if (mountedRef.current && activeItemRef.current === currentItem) {
              setSaveState((prev) => (prev === 'saved' ? 'idle' : prev));
            }
          }, 2000);
        }
      } catch (error) {
        if (!mountedRef.current || activeItemRef.current !== currentItem) return;
        if (error instanceof NoteConflictError) {
          clearTimers();
          queuedSaveRef.current = false;
          conflictRef.current = error.conflict;
          setConflict(error.conflict);
          setSaveState('conflict');
          setSaveError('');
        } else {
          setSaveState('error');
          setSaveError(error instanceof APIError ? error.message : 'Could not save changes.');
        }
      } finally {
        savingRef.current = false;
        inFlightSaveRef.current = null;
        if (
          mountedRef.current &&
          activeItemRef.current === currentItem &&
          !conflictRef.current &&
          queuedSaveRef.current &&
          !renamingRef.current &&
          !saveTimerRef.current
        ) {
          queuedSaveRef.current = false;
          saveTimerRef.current = setTimeout(() => {
            saveTimerRef.current = null;
            void flushSave();
          }, AUTOSAVE_DELAY_MS);
        }
      }
    })();
    inFlightSaveRef.current = runSave;
    await runSave;
  }, [clearTimers, itemID, queryClient, userID]);

  const scheduleAutosave = useCallback(() => {
    if (conflictRef.current) return;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (draftContentRef.current === savedContentRef.current) {
      if (!savingRef.current) setSaveState('idle');
      return;
    }
    if (!savingRef.current) setSaveState('dirty');
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      void flushSave();
    }, AUTOSAVE_DELAY_MS);
  }, [flushSave]);

  const handleEditorChange = useCallback((nextContent: string) => {
    draftContentRef.current = nextContent;
    if (conflictRef.current) {
      return;
    }
    scheduleAutosave();
  }, [scheduleAutosave]);

  // Flush pending clean edits before in-app navigation, require explicit
  // discard confirmation when a conflict or failed save has unsaved text, and
  // warn on browser unload while edits are unsaved or conflicted.
  const navBlocker = useBlocker({
    shouldBlockFn: async () => {
      if (conflictRef.current) return true;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (inFlightSaveRef.current) {
        await inFlightSaveRef.current;
      }
      if (!conflictRef.current && draftContentRef.current !== savedContentRef.current && etagRef.current) {
        await flushSave();
      }
      return Boolean(conflictRef.current) || draftContentRef.current !== savedContentRef.current;
    },
    enableBeforeUnload: () =>
      Boolean(conflictRef.current) ||
      savingRef.current ||
      draftContentRef.current !== savedContentRef.current,
    withResolver: true,
  });

  useEffect(() => {
    const dialog = leaveDialogRef.current;
    if (!dialog) return;
    if (navBlocker.status === 'blocked') {
      if (!dialog.open) {
        dialog.showModal();
        stayButtonRef.current?.focus();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [navBlocker.status]);

  const toggleMode = useCallback(() => {
    setMode((prev) => (prev === 'styled' ? 'raw' : 'styled'));
  }, []);

  const commitRename = useCallback(async (focusBodyAfter = false) => {
    if (!doc || renamingRef.current || conflictRef.current) return;
    const nextFileName = toMarkdownFilename(titleValue);
    if (!nextFileName) {
      setRenameError('Enter a note title.');
      return;
    }
    if (nextFileName === savedNameRef.current) {
      setRenameError('');
      if (titleValue !== savedTitleRef.current) {
        setTitleValue(savedTitleRef.current);
      }
      if (focusBodyAfter) editorViewRef.current?.focus();
      return;
    }

    // Pause any pending debounced body save while renaming so the rename does
    // not race with a body write or rewrite any bytes.
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const currentItem = itemID;
    renamingRef.current = true;
    setRenaming(true);
    setRenameError('');
    if (inFlightSaveRef.current) {
      await inFlightSaveRef.current;
      if (!mountedRef.current || activeItemRef.current !== currentItem || conflictRef.current) {
        renamingRef.current = false;
        setRenaming(false);
        return;
      }
    }
    try {
      const result = await renameNoteRequest(currentItem, nextFileName, etagRef.current || undefined);
      if (!mountedRef.current || activeItemRef.current !== currentItem) return;
      etagRef.current = result.etag;
      savedNameRef.current = result.name;
      savedTitleRef.current = result.title;
      setTitleValue(result.title);
      setDoc((prev) => (prev ? { ...prev, ...result } : prev));
      void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
      void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      if (focusBodyAfter) editorViewRef.current?.focus();
    } catch (error) {
      if (!mountedRef.current || activeItemRef.current !== currentItem) return;
      if (error instanceof NoteConflictError) {
        clearTimers();
        queuedSaveRef.current = false;
        conflictRef.current = error.conflict;
        setConflict(error.conflict);
        setSaveState('conflict');
        setRenameError('');
      } else {
        setRenameError(error instanceof APIError ? error.message : 'Could not rename this note.');
      }
    } finally {
      renamingRef.current = false;
      setRenaming(false);
      if (
        mountedRef.current &&
        activeItemRef.current === currentItem &&
        !conflictRef.current &&
        draftContentRef.current !== savedContentRef.current
      ) {
        scheduleAutosave();
      }
    }
  }, [clearTimers, doc, itemID, queryClient, scheduleAutosave, titleValue, userID]);

  const handleTitleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void commitRename(true);
  };

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setTitleValue(savedTitleRef.current);
      setRenameError('');
      editorViewRef.current?.focus();
    }
  };

  const handleCopyUnsaved = async () => {
    const text = draftContentRef.current;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      } else {
        ok = legacyCopyText(text);
      }
    } catch {
      ok = legacyCopyText(text);
    }

    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    let message = ok ? 'Copied' : 'Copy failed';
    if (message === lastCopyAnnouncement) {
      message += '\u00A0';
    }
    lastCopyAnnouncement = message;
    setCopyFeedback({ state: ok ? 'copied' : 'failed', message });
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) {
        setCopyFeedback({ state: 'idle', message: '' });
      }
    }, 2500);
  };

  const openReloadConfirm = () => {
    setReloadError('');
    const dialog = reloadDialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
      cancelReloadButtonRef.current?.focus();
    }
  };

  const closeReloadConfirm = () => {
    const dialog = reloadDialogRef.current;
    if (dialog?.open) {
      dialog.close();
    }
  };

  const confirmReloadLatest = async () => {
    if (reloadingLatest) return;
    setReloadingLatest(true);
    setReloadError('');
    try {
      const fresh = await getNoteRequest(itemID);
      if (!mountedRef.current || activeItemRef.current !== itemID) return;
      applyLoadedDocument(fresh, true);
      closeReloadConfirm();
      void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
      void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
    } catch (error) {
      if (!mountedRef.current || activeItemRef.current !== itemID) return;
      setReloadError(error instanceof APIError ? error.message : 'Could not load the latest version from storage.');
    } finally {
      if (mountedRef.current) {
        setReloadingLatest(false);
      }
    }
  };

  async function refreshLocations() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['notes', userID] }),
      queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
    ]);
  }

  async function moveNote(destination?: string) {
    if (!doc) return;
    clearTimers();
    await inFlightSaveRef.current;
    if (!conflictRef.current && draftContentRef.current !== savedContentRef.current) await flushSave();
    if (renamingRef.current || conflictRef.current || draftContentRef.current !== savedContentRef.current) {
      throw new Error('Finish saving the note before moving it.');
    }
    await runDriveAction({ kind: 'move', items: [doc] }, destination);
    await loadDocument(undefined, true);
    void refreshLocations();
  }

  const backTarget = backFolder ?? (doc?.parent_id || undefined);

  if (loadState === 'loading' || loadState === 'indexing') {
    return (
      <section className="work-surface notes-editor-surface" aria-label="Markdown editor">
        {surface === 'drive' && (
          <div className="notes-drive-bar">
            <Link to="/drive" search={{ folder: backFolder }} className="drive-back">
              <ArrowLeft size={16} aria-hidden="true" />Back to folder
            </Link>
          </div>
        )}
        <p className="notes-editor-status" role="status">
          {loadState === 'indexing' ? 'Indexing files…' : 'Opening note…'}
        </p>
      </section>
    );
  }

  if (loadState === 'not_found' || loadState === 'error' || !doc) {
    return (
      <section className="work-surface notes-editor-surface" aria-label="Markdown editor">
        {surface === 'drive' && (
          <div className="notes-drive-bar">
            <Link to="/drive" search={{ folder: backFolder }} className="drive-back">
              <ArrowLeft size={16} aria-hidden="true" />Back to folder
            </Link>
          </div>
        )}
        <div className="notes-editor-message">
          <p role="alert">
            {loadState === 'not_found' ? 'This Markdown file is no longer available.' : (loadError || 'Could not open this Markdown file.')}
          </p>
          {loadState === 'error' && (
            <button type="button" className="secondary-button" onClick={() => void loadDocument()}>
              Try again
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="work-surface notes-editor-surface" aria-label={doc.title} data-testid="note-editor-pane">
      <header className="notes-editor-header">
        <div className="notes-editor-meta">
          {surface === 'drive' && (
            <Link to="/drive" search={{ folder: backTarget }} className="notes-back-link">
              <ArrowLeft size={15} aria-hidden="true" />Back to folder
            </Link>
          )}
          <span className="notes-editor-path" data-testid="note-path"><bdi>{doc.path}</bdi></span>
        </div>

        <div className="notes-editor-controls">
          <span className="notes-save-status" role="status" data-testid="note-save-status">
            {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved' : saveState === 'conflict' ? 'Autosave paused' : ''}
          </span>
          <div role="toolbar" aria-label="Note editor controls" className="notes-toolbar">
            {surface === 'notes' && <button type="button" className="icon-button" aria-label="Move note" title="Move note"
              disabled={renaming || Boolean(conflict)} onClick={() => setMoveOpen(true)}>
              <FolderInput size={17} aria-hidden="true" />
            </button>}
            <div role="group" aria-label="Editor mode" className="notes-mode-group">
              <button
                type="button"
                className="notes-mode-button"
                aria-pressed={mode === 'styled'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setMode('styled')}
              >
                Styled
              </button>
              <button
                type="button"
                className="notes-mode-button"
                aria-pressed={mode === 'raw'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setMode('raw')}
              >
                Raw
              </button>
            </div>
          </div>
        </div>
      </header>

      {moveOpen && <DriveOrganizeDialog userID={userID} action={{ kind: 'move', items: [doc] }}
        close={() => setMoveOpen(false)} refresh={refreshLocations} submit={async (_, destination) => moveNote(destination)} />}

      {conflict && (
        <div className="notes-conflict-banner" role="alert" data-testid="note-conflict-banner">
          <AlertTriangle size={18} aria-hidden="true" />
          <div className="notes-conflict-copy">
            <strong>This note changed in storage</strong>
            <p>{conflict.detail} Autosave is paused so the external version is preserved.</p>
          </div>
          <div className="notes-conflict-actions">
            <span className="notes-copy-wrap">
              <button
                type="button"
                className="secondary-button"
                data-copied={copyFeedback.state === 'copied' || undefined}
                data-failed={copyFeedback.state === 'failed' || undefined}
                onClick={() => void handleCopyUnsaved()}
              >
                {copyFeedback.state === 'copied' ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                Copy unsaved text
              </button>
              <span className="notes-copy-status" role="status" data-visible={copyFeedback.message ? 'true' : 'false'}>
                {copyFeedback.message}
              </span>
            </span>
            <button type="button" className="primary-button" onClick={openReloadConfirm}>
              <RotateCcw size={15} aria-hidden="true" />Reload latest
            </button>
          </div>
        </div>
      )}

      {saveState === 'error' && saveError && (
        <div className="notes-error-banner" role="alert">
          <span>{saveError}</span>
          <button type="button" className="secondary-button" onClick={() => void flushSave()}>
            Retry save
          </button>
        </div>
      )}

      <div className="notes-editor-column">
        <form className="notes-title-form" onSubmit={handleTitleSubmit}>
          <label htmlFor={titleID} className="sr-only">Note title</label>
          <input
            ref={titleInputRef}
            id={titleID}
            type="text"
            className="notes-title-input"
            data-testid="note-title-input"
            value={titleValue}
            disabled={renaming || !!conflict}
            aria-invalid={renameError ? 'true' : undefined}
            aria-describedby={renameError ? titleErrorID : undefined}
            placeholder="Untitled"
            autoComplete="off"
            onChange={(event) => {
              setTitleValue(event.currentTarget.value);
              if (renameError) setRenameError('');
            }}
            onBlur={() => void commitRename(false)}
            onKeyDown={handleTitleKeyDown}
          />
          {renameError && (
            <p id={titleErrorID} className="notes-title-error" role="alert">
              {renameError}
            </p>
          )}
        </form>

        <Suspense fallback={<p className="notes-editor-status" role="status">Loading editor…</p>}>
          <MarkdownEditor
            key={`${doc.id}:${reloadEpoch}`}
            docKey={`${doc.id}:${reloadEpoch}`}
            note={doc}
            userID={userID}
            initialContent={doc.content}
            mode={mode}
            propertiesDisabled={Boolean(conflict)}
            onChange={handleEditorChange}
            onToggleMode={toggleMode}
            editorViewRef={editorViewRef}
            openTemplate={prefs?.notes_templates_folder_id ? openTemplate : undefined}
          />
        </Suspense>
      </div>

      {insertTemplate && prefs?.notes_templates_folder_id && <NoteTemplateDialog
        userID={userID} folderID={prefs.notes_templates_folder_id}
        action={{ kind: 'insert', itemID, insert: insertTemplate }} close={() => setInsertTemplate(undefined)} />}

      <dialog
        ref={reloadDialogRef}
        className="notes-confirm-dialog"
        aria-labelledby={reloadDialogTitleID}
        data-testid="reload-latest-dialog"
      >
        <div className="notes-confirm-content">
          <h1 id={reloadDialogTitleID}>Reload latest version?</h1>
          <p>
            Reloading from storage will permanently discard your unsaved edits in this browser tab.
            Copy your unsaved text first if you want to keep it.
          </p>
          {reloadError && <p className="inline-error" role="alert">{reloadError}</p>}
          <div className="account-actions">
            <button
              ref={cancelReloadButtonRef}
              type="button"
              className="secondary-button"
              disabled={reloadingLatest}
              onClick={closeReloadConfirm}
            >
              Cancel
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={reloadingLatest}
              onClick={() => void confirmReloadLatest()}
            >
              {reloadingLatest ? 'Reloading…' : 'Discard and reload'}
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={leaveDialogRef}
        className="notes-confirm-dialog"
        aria-labelledby={leaveDialogTitleID}
        data-testid="leave-unsaved-dialog"
        onCancel={(event) => {
          event.preventDefault();
          navBlocker.reset?.();
        }}
      >
        <div className="notes-confirm-content">
          <h1 id={leaveDialogTitleID}>Leave without saving?</h1>
          <p>
            You have unsaved changes in this note. Stay to copy or resolve them, or discard your unsaved edits and leave.
          </p>
          <div className="account-actions">
            <button
              ref={stayButtonRef}
              type="button"
              className="secondary-button"
              onClick={() => navBlocker.reset?.()}
            >
              Stay on note
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => navBlocker.proceed?.()}
            >
              Discard and leave
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}
