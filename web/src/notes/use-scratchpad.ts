/*
 * Shared same-tab Scratchpad session and Save-as-Note promotion helpers.
 *
 * Kept lightweight (no CodeMirror or notes.css static imports) so both
 * WorkbenchScratchpadPanel and NotesScratchpadPane share a single live
 * NoteSession instance backed by GET/PUT /api/v1/notes/scratchpad.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError } from '../api/result';
import { showToast } from '../components/ui/toast';
import { useWorkspaceEventDispatcher } from '../realtime/use-workspace-events';
import { isWorkspaceSSEHealthy } from '../routing/query-client';
import { useAppActivitySlotLifecycle } from '../shell/app-activity-context';
import {
  createNoteCreatedRequest,
  createNoteRequest,
  getScratchpadRequest,
  saveScratchpadRequest,
  toMarkdownFilename,
  type NoteDocument,
  type NoteSaveResult,
  type ScratchpadDocument,
} from './api';
import { frontmatterRange } from './frontmatter';
import { noteDraftAccess, readNoteDraft, writeNoteDraft } from './note-recovery';
import {
  createNoteSession,
  type NoteSessionConnectivity,
  type NoteSessionRecoveryStorage,
  type NoteSessionTimers,
  type NoteSessionTransport,
} from './note-session';
import { createNoteSessionRegistry, type NoteSessionLease } from './note-session-registry';

export const SCRATCHPAD_SESSION_ID = 'scratchpad';

const MAX_TITLE_CHARS = 80;
const MAX_TITLE_BYTES = 180;
const FALLBACK_PROMOTED_TITLE = 'Scratchpad note';

const utf8Encoder = new TextEncoder();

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
    .replace(/[<>:"/\\|?*]|(?=\p{ASCII})\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (!cleaned) return '';

  // Skip thematic breaks like "---" or "***" that leave no letters/digits.
  if (/^[-_*=~\s]+$/.test(cleaned)) return '';

  let bytes = 0;
  let chars = 0;
  let out = '';
  for (const ch of cleaned) {
    const chBytes = utf8Encoder.encode(ch).length;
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

function scratchpadToNoteDocument(doc: ScratchpadDocument): NoteDocument {
  return {
    id: SCRATCHPAD_SESSION_ID,
    name: 'Scratchpad.md',
    title: 'Scratchpad',
    path: 'Scratchpad.md',
    size_bytes: utf8Encoder.encode(doc.content).length,
    modified_at: doc.updated_at ?? '',
    etag: doc.etag,
    in_note_folder: false,
    content: doc.content,
  };
}

function scratchpadToSaveResult(doc: ScratchpadDocument): NoteSaveResult {
  return {
    id: SCRATCHPAD_SESSION_ID,
    name: 'Scratchpad.md',
    title: 'Scratchpad',
    path: 'Scratchpad.md',
    size_bytes: utf8Encoder.encode(doc.content).length,
    modified_at: doc.updated_at ?? '',
    etag: doc.etag,
    in_note_folder: false,
  };
}

const scratchpadTransport: NoteSessionTransport = {
  getNote: (_itemID, signal) => getScratchpadRequest(signal).then(scratchpadToNoteDocument),
  saveNote: (_itemID, content, etag) =>
    saveScratchpadRequest(content, etag).then(scratchpadToSaveResult),
  renameNote: () => Promise.reject(new Error('Scratchpad cannot be renamed.')),
  createNote: createNoteRequest,
};

const browserTimers: NoteSessionTimers = {
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
};

const browserConnectivity: NoteSessionConnectivity = {
  subscribe({ onOnline, onOffline, onHidden }) {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') onHidden();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  },
};

function createScratchpadRecoveryStorage(userID: string): NoteSessionRecoveryStorage {
  let draftAccess: ReturnType<typeof noteDraftAccess> | null = null;

  function accessDraft() {
    draftAccess ??= noteDraftAccess(userID, SCRATCHPAD_SESSION_ID).catch((error: unknown) => {
      draftAccess = null;
      throw error;
    });
    return draftAccess;
  }

  return {
    readDraft: () => accessDraft().then(readNoteDraft),
    writeDraft: (entry) => accessDraft().then((access) => writeNoteDraft(access, entry)),
  };
}

export const sharedScratchpadSessionRegistry = createNoteSessionRegistry(
  (userID, itemID, hooks, seed) => {
    const initialDoc = seed?.initialDoc ?? null;
    const seedQC = seed?.queryClient;
    let allowFreshCacheOnce = Boolean(initialDoc && seed?.skipInitialFetchIfFresh);
    const scratchpadKey = ['notes', userID, 'scratchpad'] as const;

    const transport: NoteSessionTransport = seedQC
      ? {
          async getNote(_id, signal) {
            if (allowFreshCacheOnce) {
              allowFreshCacheOnce = false;
              const q = seedQC
                .getQueryCache()
                .find<ScratchpadDocument>({ queryKey: scratchpadKey, exact: true });
              const cached = q?.state.status === 'success' ? q.state.data : undefined;
              if (cached && q && !q.state.isInvalidated && isWorkspaceSSEHealthy()) {
                return scratchpadToNoteDocument(cached);
              }
            }
            allowFreshCacheOnce = false;
            const doc = await getScratchpadRequest(signal);
            seedQC.setQueryData(scratchpadKey, doc);
            return scratchpadToNoteDocument(doc);
          },
          async saveNote(_id, content, etag) {
            const saved = await saveScratchpadRequest(content, etag);
            seedQC.setQueryData(scratchpadKey, saved);
            return scratchpadToSaveResult(saved);
          },
          renameNote: scratchpadTransport.renameNote,
          createNote: createNoteRequest,
        }
      : scratchpadTransport;

    const session = createNoteSession({
      itemID,
      initialDoc,
      transport,
      recovery: createScratchpadRecoveryStorage(userID),
      timers: browserTimers,
      connectivity: browserConnectivity,
      subscribeRefresh: hooks.subscribeRefresh,
      onListsChanged: hooks.onListsChanged,
      newIdempotencyKey,
    });

    if (seedQC) {
      hooks.onBeforeStart?.(() => {
        const snap = session.getSnapshot();
        allowFreshCacheOnce = !snap.problem && !snap.offline;
      });
    }

    return session;
  },
);

export interface UseScratchpadSessionOptions {
  isPreservedOnHide?: () => boolean;
}

export function useScratchpadSession(userID: string, options: UseScratchpadSessionOptions = {}) {
  const queryClient = useQueryClient();
  const dispatcher = useWorkspaceEventDispatcher();
  const registerSlotResource = useAppActivitySlotLifecycle();
  const matchingDispatcher = dispatcher && dispatcher.userID === userID ? dispatcher : null;

  const dispatcherRef = useRef(matchingDispatcher);
  dispatcherRef.current = matchingDispatcher;

  const isPreservedOnHideRef = useRef(options.isPreservedOnHide);
  isPreservedOnHideRef.current = options.isPreservedOnHide;

  const registerSlotResourceRef = useRef(registerSlotResource);
  registerSlotResourceRef.current = registerSlotResource;

  const cachedQuery = queryClient.getQueryCache().find<ScratchpadDocument>({
    queryKey: ['notes', userID, 'scratchpad'],
    exact: true,
  });
  const cachedScratchpad =
    cachedQuery?.state.status === 'success' ? cachedQuery.state.data : undefined;
  const skipInitialFetchIfFresh = Boolean(
    cachedScratchpad && cachedQuery && !cachedQuery.state.isInvalidated && isWorkspaceSSEHealthy(),
  );
  const entry = sharedScratchpadSessionRegistry.getOrCreate(userID, SCRATCHPAD_SESSION_ID, {
    initialDoc: cachedScratchpad ? scratchpadToNoteDocument(cachedScratchpad) : null,
    queryClient,
    skipInitialFetchIfFresh,
  });
  const { session } = entry;

  const view = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);

  const leaseRef = useRef<NoteSessionLease | null>(null);
  const hiddenHoldCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    hiddenHoldCleanupRef.current?.();
    hiddenHoldCleanupRef.current = null;
    const lease = sharedScratchpadSessionRegistry.retain(entry, {
      dispatcher: dispatcherRef.current,
      readOnly: false,
    });
    leaseRef.current = lease;
    return () => {
      if (leaseRef.current === lease) leaseRef.current = null;
      const preserveAcrossHide = Boolean(isPreservedOnHideRef.current?.());
      const holdToken = preserveAcrossHide ? Symbol('scratchpad-activity-hide') : undefined;
      lease.release({ flush: true, hiddenHoldToken: holdToken });
      if (holdToken) {
        let released = false;
        let unregisterSlot: (() => void) | null = null;
        const releaseHold = () => {
          if (released) return;
          released = true;
          unregisterSlot?.();
          unregisterSlot = null;
          sharedScratchpadSessionRegistry.releasePreservedHidden(
            userID,
            SCRATCHPAD_SESSION_ID,
            holdToken,
          );
        };
        unregisterSlot =
          registerSlotResourceRef.current?.({
            isAttached: () => Boolean(isPreservedOnHideRef.current?.()),
            destroy: releaseHold,
          }) ?? null;
        hiddenHoldCleanupRef.current = releaseHold;
      }
    };
  }, [entry, userID]);

  useEffect(() => {
    leaseRef.current?.update({ dispatcher: matchingDispatcher, readOnly: false });
  }, [matchingDispatcher]);

  return {
    ...view,
    getSnapshot: session.getSnapshot,
    dirty: session.dirty,
    draft: session.draft,
    onChange: session.onChange,
    flushSave: session.flushSave,
    reloadLatest: session.reloadLatest,
    createRecovery: session.createRecovery,
    discard: session.discard,
    refresh: session.refresh,
    overwrite: session.overwrite,
    pending: session.pending,
  };
}

export type ScratchpadSessionHandle = ReturnType<typeof useScratchpadSession>;

interface SharedPromoteState {
  promoting: boolean;
  pending: { name: string | undefined; content: string; key: string } | null;
  listeners: Set<() => void>;
}

const sharedPromoteByUser = new Map<string, SharedPromoteState>();

function getSharedPromoteState(userID: string): SharedPromoteState {
  let state = sharedPromoteByUser.get(userID);
  if (!state) {
    state = { promoting: false, pending: null, listeners: new Set() };
    sharedPromoteByUser.set(userID, state);
  }
  return state;
}

function setSharedPromoting(state: SharedPromoteState, next: boolean) {
  if (state.promoting === next) return;
  state.promoting = next;
  for (const listener of state.listeners) listener();
}

export function useSaveScratchpadAsNote(
  userID: string,
  session: ScratchpadSessionHandle,
  options: { canWrite: boolean; readOnly: boolean },
) {
  const { canWrite, readOnly } = options;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const promoteState = getSharedPromoteState(userID);
  const promoting = useSyncExternalStore(
    useCallback(
      (onStoreChange) => {
        promoteState.listeners.add(onStoreChange);
        return () => {
          promoteState.listeners.delete(onStoreChange);
        };
      },
      [promoteState],
    ),
    () => promoteState.promoting,
    () => promoteState.promoting,
  );
  const [promoteError, setPromoteError] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearPromoteError = useCallback(() => {
    setPromoteError('');
  }, []);

  const saveAsNote = useCallback(async () => {
    if (
      readOnly ||
      !canWrite ||
      !session.doc ||
      promoteState.promoting ||
      session.offline ||
      session.problem
    ) {
      return;
    }
    const initialDraft = session.draft();
    if (!initialDraft.trim()) return;

    setSharedPromoting(promoteState, true);
    setPromoteError('');

    // Hold a short-lived lease across the async promote + clear sequence so
    // closing Workbench or navigating away mid-flight still clears and flushes cleanly.
    const opLease = sharedScratchpadSessionRegistry.acquire(userID, SCRATCHPAD_SESSION_ID);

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
        promoteState.pending &&
        promoteState.pending.name === name &&
        promoteState.pending.content === content
      ) {
        idempotencyKey = promoteState.pending.key;
      } else {
        idempotencyKey = newIdempotencyKey();
        promoteState.pending = { name, content, key: idempotencyKey };
      }

      const created = await createNoteCreatedRequest({
        name,
        content,
        autoNumber: true,
        idempotencyKey,
      });

      promoteState.pending = null;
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
      setSharedPromoting(promoteState, false);
    }
  }, [canWrite, navigate, promoteState, queryClient, readOnly, session, userID]);

  return {
    promoting,
    promoteError,
    clearPromoteError,
    saveAsNote,
  };
}
