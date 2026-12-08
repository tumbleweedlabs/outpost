/*
 * Workbench Scratchpad panel backed by the user's pinned Notes/Scratchpad.md.
 *
 * Calls POST /api/v1/notes/scratchpad on open, shares a single same-tab
 * NoteSession instance with NoteEditorPane via note-session-registry.ts, and
 * lazy-loads CodeMirror inside the Workbench chunk so it never enters entry,
 * workspace, or /mail.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { AlertTriangle, ExternalLink, FilePlus2, Lock, RotateCcw } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from 'react';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError } from '../api/result';
import { IconButton, Tip } from '../components/ui/icon-button';
import { showToast } from '../components/ui/toast';
import { isIndexing } from '../drive/listing';
import { useDriveUploads } from '../drive/uploads';
import {
  createNoteCreatedRequest,
  openScratchpadRequest,
  toMarkdownFilename,
  type NoteDocument,
} from '../notes/api';
import { frontmatterRange } from '../notes/frontmatter';
import { sharedNoteSessionRegistry, useNoteSession } from '../notes/use-note-session';
import { useUnloadBlocker } from '../shell/unload-guard';
import './workbench-scratchpad.css';

const ScratchpadMarkdownEditor = lazy(() =>
  import('../notes/markdown-editor').then((module) => ({ default: module.MarkdownEditor })),
);

const MAX_TITLE_CHARS = 80;
const MAX_TITLE_BYTES = 180;
const FALLBACK_PROMOTED_TITLE = 'Scratchpad note';

function stripInlineMarkdown(line: string): string {
  return line
    // [[Target|Alias]] -> Alias, [[Target]] -> Target
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    // [label](url) -> label
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // inline code / emphasis / strike / highlight wrappers
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|~~|==)([^\n]+?)\1/g, '$2')
    .replace(/(^|\s)(\*|_)([^\s*_](?:[^\n]*?[^\s*_])?)\2(?=\s|$|[.,!?;:])/g, '$1$3');
}

function sanitizeTitleCandidate(rawLine: string): string {
  const withoutBlockPrefix = rawLine
    .trim()
    // Blockquotes (`> `)
    .replace(/^(?:>\s*)+/, '')
    // ATX headings (`# `, `## `, ... and optional closing ` ##`)
    .replace(/^#{1,6}[ \t]+/, '')
    .replace(/[ \t]+#+[ \t]*$/, '')
    // Unordered, ordered, or task list markers (`- `, `* `, `+ `, `1. `, `- [x] `)
    .replace(/^(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, '');

  const cleaned = stripInlineMarkdown(withoutBlockPrefix)
    // Remove filesystem-illegal and control characters.
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (!cleaned) return '';

  // Skip thematic breaks like "---" or "***" that leave no letters/digits.
  if (/^[-_*=~\s]+$/.test(cleaned)) return '';

  const encoder = new TextEncoder();
  let bytes = 0;
  let chars = 0;
  let out = '';
  for (const ch of cleaned) {
    const chBytes = encoder.encode(ch).length;
    if (chars + 1 > MAX_TITLE_CHARS || bytes + chBytes > MAX_TITLE_BYTES) break;
    out += ch;
    chars += 1;
    bytes += chBytes;
  }
  return out.replace(/\.+$/, '').trim();
}

/**
 * Derives a safe Note title from the first heading or usable non-empty line in
 * Scratchpad content (skipping leading YAML frontmatter). Returns an empty
 * string when the Scratchpad itself is blank.
 */
export function deriveScratchpadNoteTitle(content: string): string {
  if (!content.trim()) return '';
  const fm = frontmatterRange(content);
  const bodyStart = fm ? fm.bodyFrom : content.startsWith('\uFEFF') ? 1 : 0;
  const body = content.slice(bodyStart);
  if (!body.trim()) return FALLBACK_PROMOTED_TITLE;

  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const candidate = sanitizeTitleCandidate(line);
    if (candidate) return candidate;
  }
  return FALLBACK_PROMOTED_TITLE;
}

function isReadOnlyError(error: unknown): boolean {
  return error instanceof APIError && error.code === 'storage_read_only';
}

// Track the last opened Scratchpad note ID per user so switching back to the
// Scratchpad tab doesn't refetch every Notes and Drive list unless Scratchpad
// was newly created or recreated with a different ID.
const lastOpenedScratchpadByUser = new Map<string, string>();

export interface WorkbenchScratchpadPanelProps {
  userID: string;
}

type OpenState =
  | { kind: 'loading' }
  | { kind: 'indexing' }
  | { kind: 'readonly-unavailable' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; doc: NoteDocument };

export function WorkbenchScratchpadPanel({ userID }: WorkbenchScratchpadPanelProps) {
  const queryClient = useQueryClient();
  const [openState, setOpenState] = useState<OpenState>({ kind: 'loading' });
  const [attemptSeq, setAttemptSeq] = useState(0);

  const retryOpen = useCallback(() => {
    setOpenState({ kind: 'loading' });
    setAttemptSeq((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let indexingTimer: number | undefined;
    const controller = new AbortController();

    async function load() {
      setOpenState((prev) => (prev.kind === 'indexing' ? prev : { kind: 'loading' }));
      try {
        const doc = await openScratchpadRequest(controller.signal);
        if (cancelled) return;
        setOpenState({ kind: 'ready', doc });
        if (lastOpenedScratchpadByUser.get(userID) !== doc.id) {
          lastOpenedScratchpadByUser.set(userID, doc.id);
          void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
          void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
        }
      } catch (error) {
        if (cancelled || controller.signal.aborted) return;
        if (isIndexing(error)) {
          setOpenState({ kind: 'indexing' });
          indexingTimer = window.setTimeout(() => {
            if (!cancelled) void load();
          }, 1000);
          return;
        }
        if (isReadOnlyError(error)) {
          setOpenState({ kind: 'readonly-unavailable' });
          return;
        }
        setOpenState({
          kind: 'error',
          message: error instanceof APIError ? error.message : 'Could not open Scratchpad.',
        });
      }
    }

    void load();

    return () => {
      cancelled = true;
      controller.abort();
      if (indexingTimer !== undefined) window.clearTimeout(indexingTimer);
    };
  }, [attemptSeq, queryClient, userID]);

  if (openState.kind === 'loading' || openState.kind === 'indexing') {
    return (
      <div className="workbench-scratchpad-panel" data-testid="workbench-scratchpad">
        <div className="workbench-scratchpad-state">
          <p role="status">
            {openState.kind === 'indexing' ? 'Indexing files…' : 'Opening Scratchpad…'}
          </p>
        </div>
      </div>
    );
  }

  if (openState.kind === 'readonly-unavailable') {
    return (
      <div className="workbench-scratchpad-panel" data-testid="workbench-scratchpad">
        <div className="workbench-scratchpad-state" data-testid="workbench-scratchpad-readonly-unavailable">
          <p className="workbench-scratchpad-state-title">Scratchpad unavailable</p>
          <p role="status">
            This Workspace is read-only, so a new Scratchpad note cannot be created.
          </p>
        </div>
      </div>
    );
  }

  if (openState.kind === 'error') {
    return (
      <div className="workbench-scratchpad-panel" data-testid="workbench-scratchpad">
        <div className="workbench-scratchpad-state">
          <p role="alert">{openState.message}</p>
          <button
            type="button"
            className="secondary-button"
            data-testid="workbench-scratchpad-retry"
            onClick={retryOpen}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  return (
    <WorkbenchScratchpadEditor
      key={`${userID}:${openState.doc.id}`}
      userID={userID}
      itemID={openState.doc.id}
      onReopen={retryOpen}
    />
  );
}

interface WorkbenchScratchpadEditorProps {
  userID: string;
  itemID: string;
  onReopen: () => void;
}

function WorkbenchScratchpadEditor({ userID, itemID, onReopen }: WorkbenchScratchpadEditorProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { canWrite, readOnly } = useDriveUploads();
  const writeLocked = readOnly || !canWrite;
  const session = useNoteSession(userID, itemID, { readOnly: writeLocked });
  const editorOrigin = useId();

  const [promoting, setPromoting] = useState(false);
  const [promoteError, setPromoteError] = useState('');
  const mountedRef = useRef(true);
  const pendingPromoteRef = useRef<{ name: string | undefined; content: string; key: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useUnloadBlocker(() => !writeLocked && (session.dirty() || session.pending()));

  const handleEditorChange = useCallback((nextContent: string) => {
    if (writeLocked) return;
    setPromoteError('');
    session.onChange(nextContent, editorOrigin);
  }, [editorOrigin, session.onChange, writeLocked]);

  const handleEditorBlur = useCallback(() => {
    if (writeLocked) return;
    if (session.dirty()) {
      void session.flushSave();
    }
  }, [session.dirty, session.flushSave, writeLocked]);

  const handleOpenInNotes = useCallback(() => {
    void navigate({
      to: '/notes/$noteId',
      params: { noteId: itemID },
      search: {},
    });
  }, [itemID, navigate]);

  const handleSaveAsNote = useCallback(async () => {
    if (
      readOnly ||
      !canWrite ||
      !session.doc ||
      promoting ||
      session.offline ||
      session.problem
    ) {
      return;
    }
    const initialDraft = session.draft();
    if (!initialDraft.trim()) return;

    setPromoting(true);
    setPromoteError('');

    // Hold a short-lived lease across the async promote + clear sequence so
    // closing Workbench mid-flight still clears and flushes Scratchpad cleanly.
    const opLease = sharedNoteSessionRegistry.acquire(userID, itemID, {
      onListsChanged: () => {
        void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
        void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      },
    });

    try {
      await session.flushSave();
      const afterFlush = session.getSnapshot();
      if (session.dirty() || session.pending() || afterFlush.problem || afterFlush.offline) {
        if (mountedRef.current) {
          setPromoteError(
            afterFlush.error || 'Could not save your Scratchpad changes before creating a note.',
          );
        }
        return;
      }

      const content = session.draft();
      if (!content.trim()) return;

      const derivedTitle = deriveScratchpadNoteTitle(content);
      const name = derivedTitle ? toMarkdownFilename(derivedTitle) : undefined;
      let idempotencyKey: string;
      if (
        pendingPromoteRef.current &&
        pendingPromoteRef.current.name === name &&
        pendingPromoteRef.current.content === content
      ) {
        idempotencyKey = pendingPromoteRef.current.key;
      } else {
        idempotencyKey = newIdempotencyKey();
        pendingPromoteRef.current = { name, content, key: idempotencyKey };
      }

      const created = await createNoteCreatedRequest({
        name,
        content,
        autoNumber: true,
        idempotencyKey,
      });

      pendingPromoteRef.current = null;
      void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
      void queryClient.invalidateQueries({ queryKey: ['drive', userID] });

      const newerEditsKept = session.draft() !== content;
      if (!newerEditsKept) {
        session.onChange('', null);
        await session.flushSave();
      }

      showToast({
        message: `Saved as ${created.title}`,
        detail: newerEditsKept ? 'Newer Scratchpad edits were kept.' : undefined,
        action: {
          label: 'Open note',
          run: () => {
            void navigate({
              to: '/notes/$noteId',
              params: { noteId: created.id },
              search: {},
            });
          },
        },
      });
    } catch (error) {
      if (mountedRef.current) {
        setPromoteError(
          error instanceof APIError
            ? error.message
            : 'Could not save Scratchpad as a note. Your Scratchpad text is still here.',
        );
      }
    } finally {
      opLease.release({ flush: true });
      if (mountedRef.current) {
        setPromoting(false);
      }
    }
  }, [canWrite, itemID, navigate, promoting, queryClient, readOnly, session, userID]);

  const { doc, problem, working } = session;
  const missing = problem?.kind === 'missing';
  const conflict = problem?.kind === 'conflict';
  const hasContent = session.draftContent.trim().length > 0;
  const canPromote =
    canWrite &&
    !readOnly &&
    Boolean(doc) &&
    hasContent &&
    !promoting &&
    !session.offline &&
    !problem;

  const statusText = readOnly
    ? 'Read-only'
    : problem
      ? 'Autosave paused'
      : session.offline
        ? session.dirty() && session.local === 'stored'
          ? 'Offline · saved locally'
          : 'Offline'
        : promoting
          ? 'Saving note…'
          : session.status === 'saving'
            ? 'Saving…'
            : session.notice || (session.status === 'saved' ? 'Saved' : '');

  if (!doc) {
    return (
      <div className="workbench-scratchpad-panel" data-testid="workbench-scratchpad">
        <div className="workbench-scratchpad-state">
          {session.loading === 'opening' || session.loading === 'indexing' ? (
            <p role="status">
              {session.loading === 'indexing' ? 'Indexing files…' : 'Opening Scratchpad…'}
            </p>
          ) : missing ? (
            <>
              <p role="status">Scratchpad was deleted or is no longer available.</p>
              {!readOnly && (
                <button
                  type="button"
                  className="secondary-button"
                  data-testid="workbench-scratchpad-reopen"
                  onClick={onReopen}
                >
                  Reopen Scratchpad
                </button>
              )}
            </>
          ) : (
            <>
              <p role="alert">{session.error || 'Could not open Scratchpad.'}</p>
              <button
                type="button"
                className="secondary-button"
                data-testid="workbench-scratchpad-retry"
                onClick={session.refresh}
              >
                Try again
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="workbench-scratchpad-panel" data-testid="workbench-scratchpad">
      <div className="workbench-scratchpad-toolbar">
        <span
          className="workbench-scratchpad-status"
          role="status"
          data-testid="workbench-scratchpad-status"
          data-alert={Boolean(problem || session.offline) || undefined}
        >
          {statusText}
        </span>
        <div className="workbench-scratchpad-actions">
          <IconButton
            icon={ExternalLink}
            label="Open Scratchpad in Notes"
            data-testid="workbench-scratchpad-open-notes"
            onClick={handleOpenInNotes}
          />
          <Tip
            side="bottom"
            label={
              readOnly
                ? 'This Workspace is read-only'
                : hasContent
                  ? 'Save Scratchpad as a new Note and clear it'
                  : 'Write something in Scratchpad first'
            }
          >
            <button
              type="button"
              className="workbench-scratchpad-promote"
              data-testid="workbench-scratchpad-save-as-note"
              disabled={!canPromote}
              onClick={() => void handleSaveAsNote()}
            >
              <FilePlus2 size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>Save as Note</span>
            </button>
          </Tip>
        </div>
      </div>

      {readOnly && (
        <div
          className="workbench-scratchpad-banner"
          role="status"
          data-testid="workbench-scratchpad-readonly-banner"
        >
          <span className="workbench-scratchpad-banner-text">
            <Lock size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>This Workspace is read-only. Changes cannot be saved.</span>
          </span>
        </div>
      )}

      {problem && (
        <div
          className="workbench-scratchpad-banner"
          data-tone="warn"
          role="alert"
          data-testid="workbench-scratchpad-problem"
        >
          <span className="workbench-scratchpad-banner-text">
            <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {conflict
                ? 'Scratchpad changed in storage.'
                : 'Scratchpad is missing from storage.'}
            </span>
          </span>
          <span className="workbench-scratchpad-banner-actions">
            {conflict && (
              <button
                type="button"
                className="workbench-scratchpad-banner-btn"
                disabled={working}
                onClick={() => void session.reloadLatest()}
              >
                <RotateCcw size={12} strokeWidth={1.75} aria-hidden="true" /> Reload
              </button>
            )}
            {missing && !readOnly && (
              <button
                type="button"
                className="workbench-scratchpad-banner-btn"
                disabled={working}
                onClick={onReopen}
              >
                Reopen
              </button>
            )}
            <button
              type="button"
              className="workbench-scratchpad-banner-btn"
              onClick={handleOpenInNotes}
            >
              Resolve in Notes
            </button>
          </span>
        </div>
      )}

      {(promoteError || session.error) && (
        <div
          className="workbench-scratchpad-banner"
          data-tone="error"
          role="alert"
          data-testid="workbench-scratchpad-error"
        >
          <span className="workbench-scratchpad-banner-text">
            {promoteError || session.error}
          </span>
          {!problem && !readOnly && session.dirty() && (
            <button
              type="button"
              className="workbench-scratchpad-banner-btn"
              onClick={() => void session.flushSave()}
            >
              Retry save
            </button>
          )}
        </div>
      )}

      {!readOnly && session.dirty() && session.local === 'failed' && (
        <div className="workbench-scratchpad-banner" data-tone="error" role="alert">
          <span className="workbench-scratchpad-banner-text">
            This browser could not store a recovery draft. Keep Scratchpad open until it saves.
          </span>
        </div>
      )}

      <div className="workbench-scratchpad-editor">
        <Suspense
          fallback={
            <div className="workbench-scratchpad-state">
              <p role="status">Loading editor…</p>
            </div>
          }
        >
          <ScratchpadMarkdownEditor
            standalone
            docKey={`${doc.id}:${session.source.revision}`}
            userID={userID}
            initialContent={session.draftContent}
            liveContent={session.draftContent}
            liveOrigin={session.draftOrigin}
            editorOrigin={editorOrigin}
            readOnly={writeLocked || missing}
            placeholder="Jot down quick notes…"
            ariaLabel="Scratchpad"
            className="workbench-scratchpad-editor-host"
            testID="workbench-scratchpad-editor"
            onChange={handleEditorChange}
            onBlur={handleEditorBlur}
          />
        </Suspense>
      </div>
    </div>
  );
}
