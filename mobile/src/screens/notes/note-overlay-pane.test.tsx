import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert, Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { WorkspaceRuntimeProvider, createStaticWorkspaceRuntime } from '@/core';
import { createTestMobileAppStores } from '@/core/runtime/test-harness';
import { warmDomHostRegistry } from '@/editor-dom';
import {
  buildDriveFolderHref,
  closeAllOverlayDetails,
  getOverlayDetailStack,
  openInAppLink,
} from '@/navigation';
import { shareLinksQueryKeys } from '@/shares';
import { createDiskFullGuard, openCacheDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import {
  createNotesReadThroughStore,
  createStoreCoreBundle,
  type NotesReadThroughStore,
  type NotesStoreFetchResult,
} from '@/stores';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider } from '@/theme';

import { DEFAULT_NOTES_EDITOR_PREFERENCES, NoteEditorPane } from './NoteEditorPane';
import { NoteOverlayPane } from './NoteOverlayPane';
import * as NotesMutations from './notes-mutations';
import type { NoteFolderList } from './notes-queries';

// The Expo "use dom" editor is a WebView on device; here it is a plain view that
// records what the native side asks of it.
const mockDom = {
  doc: '',
  reveals: [] as number[],
  modes: [] as string[],
  type: (_doc: string) => undefined as void,
};

jest.mock('@/markdown-editor/MarkdownEditorDom', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ReactMod = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native') as typeof import('react-native');
  const MockDom = ReactMod.forwardRef(function MockDom(
    props: {
      readonly onDomReady: () => void;
      readonly onDocChange: (doc: string, localRevision: number) => void;
      readonly onSnapshot: (requestId: string, doc: string) => void;
    },
    ref: React.Ref<unknown>,
  ) {
    const revRef = ReactMod.useRef(0);
    mockDom.type = (doc: string) => {
      mockDom.doc = doc;
      revRef.current += 1;
      props.onDocChange(doc, revRef.current);
    };
    const readyRef = ReactMod.useRef(false);
    ReactMod.useEffect(() => {
      if (!readyRef.current) {
        readyRef.current = true;
        props.onDomReady();
      }
    }, [props]);
    ReactMod.useImperativeHandle(ref, () => ({
      loadDocument: (payloadJson: unknown) => {
        if (typeof payloadJson !== 'string') return;
        const parsed = JSON.parse(payloadJson) as { doc?: string };
        if (typeof parsed.doc === 'string') mockDom.doc = parsed.doc;
      },
      requestSnapshot: (requestId: unknown) => {
        if (typeof requestId === 'string') props.onSnapshot(requestId, mockDom.doc);
      },
      setMode: (mode: unknown) => {
        if (typeof mode === 'string') mockDom.modes.push(mode);
      },
      revealSourceAt: (pos: unknown) => {
        if (typeof pos === 'number') mockDom.reveals.push(pos);
      },
      focusEditor: () => undefined,
      blurEditor: () => undefined,
      insertText: () => undefined,
    }));
    return ReactMod.createElement(View, { testID: 'mock-markdown-editor-dom' });
  });
  return { __esModule: true, default: MockDom };
});

const PLAN_CONTENT = '# Launch plan\n\nIntro\n';

function createNoteServer() {
  const requests: { method: string; path: string }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    requests.push({ method: request.method, path: url.pathname });
    if (request.method === 'GET' && url.pathname === '/api/v1/notes/nte_plan') {
      return new Response(
        JSON.stringify({
          id: 'nte_plan',
          title: 'Launch plan',
          name: 'Launch plan.md',
          path: 'Notes/Work/Launch plan.md',
          rel_path: 'Work/Launch plan.md',
          parent_id: 'itm_work',
          note_folder_id: 'itm_root',
          in_note_folder: true,
          content: PLAN_CONTENT,
          etag: '"v1"',
          modified_at: '2026-12-10T10:00:00Z',
          size_bytes: PLAN_CONTENT.length,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"v1"' } },
      );
    }
    return new Response(JSON.stringify({ title: 'Not found', status: 404 }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return {
    requests,
    apiClient: createOutpostClient({ baseUrl: 'https://outpost.example.test', fetch: fakeFetch }),
  };
}

function cacheActiveShareLinks(queryClient: QueryClient, itemId: string, count: number) {
  queryClient.setQueryData(shareLinksQueryKeys.list(itemId, 'current'), {
    pageParams: [null],
    pages: [
      {
        items: Array.from({ length: count }, (_, i) => ({
          id: `shr_${i}`,
          item_id: itemId,
          status: 'active',
          revoked_at: null,
        })),
      },
    ],
  });
}

async function renderOverlay(
  props: Partial<React.ComponentProps<typeof NoteOverlayPane>>,
  queryClient: QueryClient,
) {
  jest
    .spyOn(Dimensions, 'get')
    .mockReturnValue({ width: 390, height: 844, scale: 2, fontScale: 1 });
  const server = createNoteServer();
  const element = (isOffline: boolean) => (
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 20, right: 0, bottom: 20, left: 0 },
      }}
    >
      <QueryClientProvider client={queryClient}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <NoteOverlayPane
            noteId="nte_plan"
            apiClient={server.apiClient}
            cacheStore={null}
            queueEngine={null}
            notesStagingStore={null}
            isOffline={isOffline}
            onOpenNote={jest.fn()}
            onClose={jest.fn()}
            {...props}
          />
          <ToastHost />
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
  const view = await render(element(false));
  await waitFor(() =>
    expect(screen.getByTestId('note-title-input').props.value).toBe('Launch plan'),
  );
  return { view, server, goOffline: () => view.rerender(element(true)) };
}

function newQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
}

beforeEach(() => {
  resetToastStore();
  mockDom.doc = '';
  mockDom.reveals = [];
  mockDom.modes = [];
});

afterEach(() => {
  resetToastStore();
  jest.restoreAllMocks();
  closeAllOverlayDetails();
});

describe('NoteOverlayPane delete', () => {
  it('offline, warns via shared ConfirmSheet (never Alert.alert) before deleting a Note with cached Share Links and shows offline Trash toast', async () => {
    const trash = jest.spyOn(NotesMutations, 'trashNotes').mockResolvedValue({
      kind: 'queued',
      notes: [
        {
          id: 'nte_plan',
          title: 'Launch plan',
          name: 'Launch plan.md',
          path: 'Notes/Work/Launch plan.md',
          relPath: 'Work/Launch plan.md',
          parentId: 'itm_work',
          noteFolderId: 'itm_root',
          pinned: false,
          modifiedAt: '2026-12-10T10:00:00Z',
          preview: '',
          tags: [],
          sizeBytes: 24,
        },
      ],
      queued: [{ recordId: 'chg_del_1', noteId: 'nte_plan' }],
      offlineRecords: [],
    });
    const alert = jest.spyOn(Alert, 'alert');
    const onClose = jest.fn();
    const queryClient = newQueryClient();
    cacheActiveShareLinks(queryClient, 'nte_plan', 2);
    const { goOffline } = await renderOverlay({ onClose }, queryClient);
    await goOffline();

    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    await fireEvent.press(screen.getByTestId('note-actions-sheet-delete'));

    await waitFor(() => expect(screen.getByTestId('note-overlay-trash-confirm')).toBeTruthy());
    expect(alert).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('note-overlay-trash-confirm-confirm'));

    await waitFor(() => expect(trash).toHaveBeenCalledTimes(1));
    const [, notes, options] = trash.mock.calls[0]!;
    expect(notes.map((note) => note.id)).toEqual(['nte_plan']);
    expect(options.confirmedShares).toBe(true);
    expect(options.cachedActiveShareCounts.get('nte_plan')).toBe(2);
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.getByTestId('toast-message').props.accessibilityLabel).toBe(
        'Moved "Launch plan" to Trash · Offline',
      ),
    );
  });

  it('offline, cancelling the Share Link ConfirmSheet keeps the Note without calling Alert.alert', async () => {
    const trash = jest.spyOn(NotesMutations, 'trashNotes');
    const alert = jest.spyOn(Alert, 'alert');
    const queryClient = newQueryClient();
    cacheActiveShareLinks(queryClient, 'nte_plan', 1);
    const { goOffline } = await renderOverlay({}, queryClient);
    await goOffline();

    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    await fireEvent.press(screen.getByTestId('note-actions-sheet-delete'));

    await waitFor(() => expect(screen.getByTestId('note-overlay-trash-confirm')).toBeTruthy());
    expect(alert).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('note-overlay-trash-confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('note-overlay-trash-confirm')).toBeNull());
    expect(trash).not.toHaveBeenCalled();
  });

  it('offline with no cached Share Links, deletes without a warning and without claiming the User confirmed one', async () => {
    const trash = jest
      .spyOn(NotesMutations, 'trashNotes')
      .mockResolvedValue({ kind: 'queued', notes: [], queued: [], offlineRecords: [] });
    const alert = jest.spyOn(Alert, 'alert');
    const queryClient = newQueryClient();
    const { goOffline } = await renderOverlay({}, queryClient);
    await goOffline();

    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    await fireEvent.press(screen.getByTestId('note-actions-sheet-delete'));

    await waitFor(() => expect(trash).toHaveBeenCalledTimes(1));
    expect(alert).not.toHaveBeenCalled();
    expect(screen.queryByTestId('note-overlay-trash-confirm')).toBeNull();
    // Reconnect replay then checks `/drive/trash/impact` itself and pauses in Sync issues
    // if a Share Link was added on another device.
    expect(trash.mock.calls[0]![2].confirmedShares).toBe(false);
  });
});

describe('NoteOverlayPane Show in Drive and closing', () => {
  it('closes the overlay stack before opening the Note’s Drive folder', async () => {
    const navigateToHref = jest.fn(() => {
      // Drive must not open underneath a still-open overlay.
      expect(getOverlayDetailStack()).toHaveLength(0);
    });
    const queryClient = newQueryClient();
    openInAppLink('/notes/nte_plan', { label: 'Launch plan' });
    expect(getOverlayDetailStack()).toHaveLength(1);
    await renderOverlay({ navigateToHref }, queryClient);

    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    await fireEvent.press(screen.getByTestId('note-actions-sheet-show-in-drive'));

    await waitFor(() =>
      expect(navigateToHref).toHaveBeenCalledWith(
        buildDriveFolderHref({ folderId: 'itm_work', selectItemId: 'nte_plan' }),
      ),
    );
    expect(getOverlayDetailStack()).toHaveLength(0);
  });

  it('registers a beforeClose guard that saves the editor’s latest text before the overlay closes', async () => {
    let guard: (() => boolean | Promise<boolean>) | null = null;
    const onRegisterBeforeClose = jest.fn((next: (() => boolean | Promise<boolean>) | null) => {
      guard = next;
    });
    const queryClient = newQueryClient();
    const { view, server } = await renderOverlay({ onRegisterBeforeClose }, queryClient);
    await waitFor(() => expect(guard).not.toBeNull());
    expect(server.requests.some((r) => r.method === 'PUT')).toBe(false);

    // Typed text the editor has not reported yet (its change events are debounced).
    mockDom.doc = '# Launch plan\n\nIntro\n\nTyped just before closing\n';
    let allowed: boolean | undefined;
    await act(async () => {
      allowed = await guard!();
    });
    expect(allowed).toBe(true);
    // Closing took the editor's latest text and saved it.
    expect(server.requests.filter((r) => r.method === 'PUT').map((r) => r.path)).toEqual([
      '/api/v1/notes/nte_plan',
    ]);

    await view.unmount();
    expect(onRegisterBeforeClose).toHaveBeenLastCalledWith(null);
  });
});

describe('NoteOverlayPane warm WebView slot isolation', () => {
  it('uses the dedicated overlay slot so opening and closing a note overlay never clobbers or blocks the active tab primary slot', async () => {
    const queryClient = newQueryClient();
    const server = createNoteServer();
    jest
      .spyOn(Dimensions, 'get')
      .mockReturnValue({ width: 1024, height: 768, scale: 2, fontScale: 1 });

    // 1. Active NotesScreen tab claims the `primary` warm slot.
    const tabView = await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 1024, height: 768 },
          insets: { top: 20, right: 0, bottom: 20, left: 0 },
        }}
      >
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <NoteEditorPane
              target={{ kind: 'note', noteId: 'nte_plan', note: null }}
              apiClient={server.apiClient}
              cacheStore={null}
              queueEngine={null}
              notesStagingStore={null}
              isOffline={false}
              preferences={DEFAULT_NOTES_EDITOR_PREFERENCES}
              folders={[]}
              onOpenNote={jest.fn()}
              onTogglePin={jest.fn()}
              onDelete={jest.fn()}
              onMove={jest.fn()}
              notify={jest.fn()}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    await waitFor(() => expect(warmDomHostRegistry.owner('primary')).not.toBeNull());
    const tabPrimaryOwner = warmDomHostRegistry.owner('primary');
    expect(warmDomHostRegistry.owner('overlay')).toBeNull();

    // 2. Opening NoteOverlayPane claims `overlay`, leaving the active tab's `primary` owner untouched.
    const overlayView = await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 1024, height: 768 },
          insets: { top: 20, right: 0, bottom: 20, left: 0 },
        }}
      >
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <NoteOverlayPane
              noteId="nte_plan"
              apiClient={server.apiClient}
              cacheStore={null}
              queueEngine={null}
              notesStagingStore={null}
              isOffline={false}
              onOpenNote={jest.fn()}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    await waitFor(() => expect(warmDomHostRegistry.owner('overlay')).not.toBeNull());
    expect(warmDomHostRegistry.owner('primary')).toBe(tabPrimaryOwner);
    expect(warmDomHostRegistry.owner('overlay')).not.toBe(tabPrimaryOwner);

    // 3. Closing NoteOverlayPane releases `overlay` while the active tab still holds `primary`.
    await overlayView.unmount();
    expect(warmDomHostRegistry.owner('overlay')).toBeNull();
    expect(warmDomHostRegistry.owner('primary')).toBe(tabPrimaryOwner);

    await tabView.unmount();
    expect(warmDomHostRegistry.owner('primary')).toBeNull();
  });

  it('leaves the primary slot free when NoteOverlayPane opens before NotesScreen or DriveScreen', async () => {
    const queryClient = newQueryClient();
    const { view } = await renderOverlay({}, queryClient);

    await waitFor(() => expect(warmDomHostRegistry.owner('overlay')).not.toBeNull());
    expect(warmDomHostRegistry.owner('primary')).toBeNull();
    expect(warmDomHostRegistry.claim('primary', 'drive-tab')).toBe(true);
    warmDomHostRegistry.release('primary', 'drive-tab');

    await view.unmount();
    expect(warmDomHostRegistry.owner('overlay')).toBeNull();
  });
});

describe('NoteOverlayPane stores.notes folder snapshot & pinned hydration (#1771)', () => {
  it('reads envelope-wrapped NOTES_FOLDERS_SNAPSHOT_KEY and pinned state from real SQLite stores.notes via WorkspaceRuntimeProvider', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-note-overlay-store-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    let failFoldersEndpoint = false;
    const requests: { method: string; path: string }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      requests.push({ method: request.method, path: url.pathname });
      if (request.method === 'GET' && url.pathname === '/api/v1/notes/folders') {
        if (failFoldersEndpoint) {
          throw new TypeError('Network request failed');
        }
        return new Response(
          JSON.stringify({
            items: [
              { id: 'itm_root', name: 'Notes', path: 'Notes' },
              { id: 'itm_work', name: 'Work', path: 'Notes/Work' },
              { id: 'itm_ideas', name: 'Ideas', path: 'Notes/Ideas' },
            ],
            note_counts: [],
            pinned_count: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (request.method === 'GET' && url.pathname === '/api/v1/drive/items') {
        return new Response(JSON.stringify({ items: [], has_more: false, next_cursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (request.method === 'GET' && url.pathname === '/api/v1/notes/nte_plan') {
        return new Response(
          JSON.stringify({
            id: 'nte_plan',
            title: 'Launch plan',
            name: 'Launch plan.md',
            path: 'Notes/Work/Launch plan.md',
            rel_path: 'Work/Launch plan.md',
            parent_id: 'itm_work',
            note_folder_id: 'itm_root',
            in_note_folder: true,
            content: PLAN_CONTENT,
            etag: '"v1"',
            modified_at: '2026-12-10T10:00:00Z',
            size_bytes: PLAN_CONTENT.length,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"v1"' } },
        );
      }
      if (request.method === 'PUT' && url.pathname === '/api/v1/notes/nte_plan/pin') {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ title: 'Not found', status: 404 }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
    });
    const core = createStoreCoreBundle({
      storage: { cache: cacheStore } as never,
      createDiskFullGuard: () => createDiskFullGuard(),
      registerSessionTeardown: () => () => undefined,
    });
    const notesStore = createNotesReadThroughStore({
      core,
      apiClient,
      backgroundApiClient: apiClient,
    });

    try {
      // Persist an envelope-wrapped folder snapshot and a pinned offline note via stores.notes.
      await notesStore.fetchFolderTree();
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_plan',
          title: 'Launch plan',
          name: 'Launch plan.md',
          path: 'Notes/Work/Launch plan.md',
          relPath: 'Work/Launch plan.md',
          parentId: 'itm_work',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: true,
          tags: [],
          headings: [],
          content: PLAN_CONTENT,
          contentBytes: PLAN_CONTENT.length,
          etag: '"v1"',
          modifiedAt: '2026-12-10T10:00:00Z',
        },
      ]);

      // Now make live /notes/folders fail so overlay MUST read the envelope-wrapped snapshot.
      failFoldersEndpoint = true;
      requests.length = 0;

      jest
        .spyOn(Dimensions, 'get')
        .mockReturnValue({ width: 390, height: 844, scale: 2, fontScale: 1 });

      const runtime = createStaticWorkspaceRuntime({
        queryClient,
        signedInSession: { apiClient },
        activeWorkspace: {
          storage: { cache: cacheStore, layout: { automaticCacheDir: null } } as never,
          stores: createTestMobileAppStores({ notes: notesStore }),
        },
      });

      const view = await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <WorkspaceRuntimeProvider runtime={runtime}>
            <QueryClientProvider client={queryClient}>
              <ThemeProvider initialPaletteId="graphite" initialMode="light">
                <NoteOverlayPane
                  noteId="nte_plan"
                  queueEngine={null}
                  notesStagingStore={null}
                  isOffline={false}
                  onOpenNote={jest.fn()}
                  onClose={jest.fn()}
                />
                <ToastHost />
              </ThemeProvider>
            </QueryClientProvider>
          </WorkspaceRuntimeProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() =>
          expect(screen.getByTestId('note-title-input').props.value).toBe('Launch plan'),
        );

        await fireEvent.press(screen.getByTestId('note-editor-menu'));
        // Pinned flag came from stores.notes.readNote (no GET /api/v1/notes?pinned=true).
        await waitFor(() => expect(screen.getByTestId('note-actions-sheet-unpin')).toBeTruthy());
        expect(requests.some((r) => r.path === '/api/v1/notes')).toBe(false);

        // Move picker opens with envelope-wrapped folders from stores.notes.readFolderTreeSnapshot().
        await fireEvent.press(screen.getByTestId('note-actions-sheet-move'));
        await waitFor(() => expect(screen.getByTestId('note-move-sheet-itm_ideas')).toBeTruthy());
        await fireEvent.press(screen.getByTestId('note-move-sheet-backdrop'));

        // Unpinning inside NoteOverlayPane routes through mutationCtx.notesStore (updating stores.notes).
        await fireEvent.press(screen.getByTestId('note-editor-menu'));
        await fireEvent.press(await screen.findByTestId('note-actions-sheet-unpin'));
        await waitFor(async () => {
          expect((await notesStore.readNote('nte_plan'))?.pinned).toBe(false);
        });
      } finally {
        await view.unmount();
      }
    } finally {
      queryClient.clear();
      await core.queue.teardown();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('seeds overlay folders from stores.notes via useSeedQueryFromCache while fetchFolderTree is pending and uses stores.notes.fetchNotesPage for uncached pinned lookup', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const server = createNoteServer();

    let resolveFolders!: (value: NotesStoreFetchResult<NoteFolderList>) => void;
    const pendingFolders = new Promise<NotesStoreFetchResult<NoteFolderList>>((resolve) => {
      resolveFolders = resolve;
    });

    const notesStore: NotesReadThroughStore = createTestMobileAppStores({
      notes: {
        readFolderTreeSnapshot: jest.fn(async () => ({
          items: [
            { id: 'itm_root', name: 'Notes', path: 'Notes' },
            { id: 'itm_cached_folder', name: 'Cached Folder', path: 'Notes/Cached Folder' },
          ],
          note_counts: [],
          pinned_count: 0,
        })),
        fetchFolderTree: jest.fn(() => pendingFolders),
        readNote: jest.fn(async () => null),
        fetchNote: jest.fn(async ({ noteId }) => ({
          data: {
            id: noteId,
            title: 'Launch plan',
            name: 'Launch plan.md',
            path: 'Notes/Work/Launch plan.md',
            rel_path: 'Work/Launch plan.md',
            parent_id: 'itm_work',
            note_folder_id: 'itm_root',
            in_note_folder: true,
            content: PLAN_CONTENT,
            etag: '"v1"',
            modified_at: '2026-12-10T10:00:00Z',
            size_bytes: PLAN_CONTENT.length,
          },
          latestSeq: null,
          cacheWrite: {
            status: 'scheduled' as const,
            committed: false,
            writtenCount: 0,
            fencedDroppedCount: 0,
            staleDroppedCount: 0,
            droppedByFence: false,
          },
        })),
        fetchNotesPage: jest.fn(async () => ({
          data: {
            items: [
              {
                id: 'nte_plan',
                title: 'Launch plan',
                name: 'Launch plan.md',
                path: 'Notes/Work/Launch plan.md',
                rel_path: 'Work/Launch plan.md',
                parent_id: 'itm_work',
                note_folder_id: 'itm_root',
                pinned: true,
                size_bytes: PLAN_CONTENT.length,
                modified_at: '2026-12-10T10:00:00Z',
                preview_markdown: 'Intro',
              },
            ],
            has_more: false,
            next_cursor: null,
          },
          latestSeq: null,
          cacheWrite: {
            status: 'none' as const,
            committed: false,
            writtenCount: 0,
            fencedDroppedCount: 0,
            staleDroppedCount: 0,
            droppedByFence: false,
          },
        })),
      },
    }).notes;

    const { view } = await renderOverlay({ apiClient: server.apiClient, notesStore }, queryClient);

    try {
      await fireEvent.press(screen.getByTestId('note-editor-menu'));
      await waitFor(() => expect(screen.getByTestId('note-actions-sheet-unpin')).toBeTruthy());
      // Called by both NoteOverlayPane's pinned lookup and NoteEditorPane's instant cache-open.
      expect(notesStore.readNote).toHaveBeenCalledWith('nte_plan');
      expect(notesStore.fetchNote).toHaveBeenCalledWith(
        expect.objectContaining({ noteId: 'nte_plan', backgroundCacheWrite: true }),
      );
      expect(notesStore.fetchNotesPage).toHaveBeenCalledWith(
        expect.objectContaining({
          request: expect.objectContaining({ scopeId: 'pinned' }),
          limit: 100,
        }),
      );
      expect(notesStore.fetchFolderTree).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(server.requests.some((r) => r.path === '/api/v1/notes')).toBe(false);

      await fireEvent.press(screen.getByTestId('note-actions-sheet-move'));
      await waitFor(() =>
        expect(screen.getByTestId('note-move-sheet-itm_cached_folder')).toBeTruthy(),
      );

      await act(async () => {
        resolveFolders({
          data: {
            items: [
              { id: 'itm_root', name: 'Notes', path: 'Notes' },
              { id: 'itm_live_folder', name: 'Live Folder', path: 'Notes/Live Folder' },
            ],
            note_counts: [],
            pinned_count: 0,
          },
          latestSeq: null,
          cacheWrite: {
            status: 'scheduled',
            committed: false,
            writtenCount: 0,
            fencedDroppedCount: 0,
            staleDroppedCount: 0,
            droppedByFence: false,
          },
        });
      });

      await waitFor(() =>
        expect(screen.getByTestId('note-move-sheet-itm_live_folder')).toBeTruthy(),
      );
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('does not cache false when pinned lookup hits a transient network error and recovers on refetch', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const server = createNoteServer();

    let shouldFail = true;
    const notesStore: NotesReadThroughStore = createTestMobileAppStores({
      notes: {
        readNote: jest.fn(async () => null),
        fetchNote: jest.fn(async ({ noteId }) => ({
          data: {
            id: noteId,
            title: 'Launch plan',
            name: 'Launch plan.md',
            path: 'Notes/Work/Launch plan.md',
            rel_path: 'Work/Launch plan.md',
            parent_id: 'itm_work',
            note_folder_id: 'itm_root',
            in_note_folder: true,
            content: PLAN_CONTENT,
            etag: '"v1"',
            modified_at: '2026-12-10T10:00:00Z',
            size_bytes: PLAN_CONTENT.length,
          },
          latestSeq: null,
          cacheWrite: {
            status: 'scheduled' as const,
            committed: false,
            writtenCount: 0,
            fencedDroppedCount: 0,
            staleDroppedCount: 0,
            droppedByFence: false,
          },
        })),
        fetchNotesPage: jest.fn(async () => {
          if (shouldFail) {
            throw new TypeError('Network request failed');
          }
          return {
            data: {
              items: [
                {
                  id: 'nte_plan',
                  title: 'Launch plan',
                  name: 'Launch plan.md',
                  path: 'Notes/Work/Launch plan.md',
                  rel_path: 'Work/Launch plan.md',
                  parent_id: 'itm_work',
                  note_folder_id: 'itm_root',
                  pinned: true,
                  size_bytes: PLAN_CONTENT.length,
                  modified_at: '2026-12-10T10:00:00Z',
                  preview_markdown: 'Intro',
                },
              ],
              has_more: false,
              next_cursor: null,
            },
            latestSeq: null,
            cacheWrite: {
              status: 'none' as const,
              committed: false,
              writtenCount: 0,
              fencedDroppedCount: 0,
              staleDroppedCount: 0,
              droppedByFence: false,
            },
          };
        }),
      },
    }).notes;

    const { view } = await renderOverlay({ apiClient: server.apiClient, notesStore }, queryClient);

    try {
      await waitFor(() => {
        const state = queryClient.getQueryState(['notes', 'overlay-pinned', 'nte_plan']);
        expect(state?.status).toBe('error');
      });

      shouldFail = false;
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ['notes', 'overlay-pinned', 'nte_plan'] });
      });

      await fireEvent.press(screen.getByTestId('note-editor-menu'));
      await waitFor(() => expect(screen.getByTestId('note-actions-sheet-unpin')).toBeTruthy());
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('loads overlay folders online when notesStore === null (storage_error / signed_in_hydrating)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const fakeFetch: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === '/api/v1/notes/nte_plan') {
        return new Response(
          JSON.stringify({
            id: 'nte_plan',
            title: 'Launch plan',
            name: 'Launch plan.md',
            path: 'Notes/Work/Launch plan.md',
            rel_path: 'Work/Launch plan.md',
            parent_id: 'itm_work',
            note_folder_id: 'itm_root',
            in_note_folder: true,
            content: PLAN_CONTENT,
            etag: '"v1"',
            modified_at: '2026-12-10T10:00:00Z',
            size_bytes: PLAN_CONTENT.length,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"v1"' } },
        );
      }
      if (request.method === 'GET' && url.pathname === '/api/v1/notes/folders') {
        return new Response(
          JSON.stringify({
            items: [{ id: 'itm_root', name: 'Notes', path: 'Notes' }],
            note_counts: [],
            pinned_count: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (request.method === 'GET' && url.pathname === '/api/v1/drive/items') {
        const parentId = url.searchParams.get('parent_id');
        return new Response(
          JSON.stringify({
            items:
              parentId === 'itm_root'
                ? [
                    {
                      id: 'itm_online_only',
                      kind: 'folder',
                      name: 'Online Recovery',
                      path: 'Notes/Online Recovery',
                      has_subfolders: false,
                    },
                  ]
                : [],
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ title: 'Not found', status: 404 }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
    });

    const { view } = await renderOverlay(
      { apiClient, notesStore: null, cacheStore: null },
      queryClient,
    );

    try {
      await fireEvent.press(screen.getByTestId('note-editor-menu'));
      await fireEvent.press(await screen.findByTestId('note-actions-sheet-move'));
      await waitFor(() =>
        expect(screen.getByTestId('note-move-sheet-itm_online_only')).toBeTruthy(),
      );
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });
});
