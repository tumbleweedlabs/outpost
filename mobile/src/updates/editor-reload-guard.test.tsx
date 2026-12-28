import { createOutpostClient, type OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import * as Updates from 'expo-updates';
import React from 'react';
import { View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createMemoryOutpostBuildProvenanceBridge } from '../../modules/outpost-build-provenance/src';
import { RootProviders, type AuthSessionProvider, type AuthSessionState } from '../core';
import { openComposer, resetComposerBus } from '../navigation';
import {
  createNotesQueueHarness,
  json,
  type NotesQueueHarness,
} from '../queue/notes-queue-test-harness';
import { createAppLockController } from '../security/app-lock';
import { AppLockGate } from '../security/AppLockGate';
import type { DrivePreviewEnv } from '../screens/drive/previews/drive-file-source';
import { DrivePreviewEnvProvider } from '../screens/drive/previews/preview-env';
import { MarkdownFilePreview } from '../screens/drive/previews/MarkdownFilePreview';
import type { DriveItem } from '../screens/drive/drive-logic';
import { MailComposerHost } from '../screens/email/composer/MailComposerHost';
import type { ComposerBootstrapData } from '../screens/email/composer/composer-api';
import { DEFAULT_NOTES_EDITOR_PREFERENCES, NoteEditorPane } from '../screens/notes/NoteEditorPane';
import { ScratchpadView } from '../screens/notes/ScratchpadView';
import { TaskDetailPane } from '../screens/tasks/TaskDetailPane';
import type { TaskResource } from '../screens/tasks/types';
import { ME_CAPABILITIES_QUERY_KEY } from '../settings/me-capabilities';
import { resetToastStore, ToastHost } from '../surfaces';
import {
  createDogfoodOtaController,
  sharedDirtyDraftRegistry,
  type DogfoodOtaUpdatesAdapter,
} from './index';
import { DogfoodOtaUpdateBanner } from './DogfoodOtaUpdateBanner';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

// Mock ONLY the two Expo "use dom" WebView boundaries so all 5 real editor hosts,
// MarkdownEditorSheet, and ComposerEngineEditor run end-to-end in RNTL.
interface MarkdownDomInstance {
  docKey: string;
  doc: string;
  rev: number;
  emitChange: (doc: string) => void;
  setPendingDebounced: (doc: string) => void;
}

const mockMarkdownDomByKey = new Map<string, MarkdownDomInstance>();

jest.mock('../markdown-editor/MarkdownEditorDom', () => {
  const ReactMod = jest.requireActual('react') as typeof import('react');
  const { View: RNView } = jest.requireActual('react-native') as typeof import('react-native');

  const MockMarkdownEditorDom = ReactMod.forwardRef(function MockMarkdownEditorDom(
    props: {
      readonly onDomReady: () => void;
      readonly onDocChange: (doc: string, localRevision: number) => void;
      readonly onSnapshot: (requestId: string, doc: string) => void;
    },
    ref: React.Ref<unknown>,
  ) {
    const propsRef = ReactMod.useRef(props);
    propsRef.current = props;
    const stateRef = ReactMod.useRef<MarkdownDomInstance>({
      docKey: '',
      doc: '',
      rev: 0,
      emitChange: (nextDoc: string) => {
        stateRef.current.doc = nextDoc;
        stateRef.current.rev += 1;
        propsRef.current.onDocChange(nextDoc, stateRef.current.rev);
      },
      setPendingDebounced: (nextDoc: string) => {
        // Simulates user typing in CodeMirror before its debounce fires onDocChange.
        stateRef.current.doc = nextDoc;
      },
    });

    ReactMod.useEffect(() => {
      propsRef.current.onDomReady();
      return () => {
        if (stateRef.current.docKey) {
          mockMarkdownDomByKey.delete(stateRef.current.docKey);
        }
      };
    }, []);

    ReactMod.useImperativeHandle(ref, () => ({
      loadDocument: (payloadJson: unknown) => {
        if (typeof payloadJson !== 'string') return;
        const parsed = JSON.parse(payloadJson) as { doc?: string; docKey?: string };
        if (typeof parsed.docKey === 'string' && parsed.docKey) {
          if (stateRef.current.docKey && stateRef.current.docKey !== parsed.docKey) {
            mockMarkdownDomByKey.delete(stateRef.current.docKey);
          }
          stateRef.current.docKey = parsed.docKey;
          mockMarkdownDomByKey.set(parsed.docKey, stateRef.current);
        }
        if (typeof parsed.doc === 'string') {
          stateRef.current.doc = parsed.doc;
        }
      },
      requestSnapshot: (requestId: unknown) => {
        if (typeof requestId === 'string') {
          propsRef.current.onSnapshot(requestId, stateRef.current.doc);
        }
      },
      setMode: () => undefined,
      revealSourceAt: () => undefined,
      focusEditor: () => undefined,
      blurEditor: () => undefined,
      insertText: () => undefined,
    }));

    return ReactMod.createElement(RNView, { testID: 'mock-markdown-editor-dom' });
  });

  return { __esModule: true, default: MockMarkdownEditorDom };
});

const mockComposeDomState = {
  html: '<p></p>',
  emitHtmlChange: null as ((html: string) => void) | null,
};

jest.mock('../mail/composer-engine/ComposeEditorDom', () => {
  const ReactMod = jest.requireActual('react') as typeof import('react');
  const { View: RNView } = jest.requireActual('react-native') as typeof import('react-native');

  const MockComposeEditorDom = ReactMod.forwardRef(function MockComposeEditorDom(
    props: {
      readonly onDomReady?: () => void;
      readonly onHtmlChange?: (html: string, revision: number) => void;
      readonly onHtmlSnapshot?: (requestId: string, html: string) => void;
    },
    ref: React.Ref<unknown>,
  ) {
    const propsRef = ReactMod.useRef(props);
    propsRef.current = props;
    const revRef = ReactMod.useRef(0);

    ReactMod.useEffect(() => {
      mockComposeDomState.emitHtmlChange = (html: string) => {
        mockComposeDomState.html = html;
        revRef.current += 1;
        propsRef.current.onHtmlChange?.(html, revRef.current);
      };
      propsRef.current.onDomReady?.();
      return () => {
        mockComposeDomState.emitHtmlChange = null;
      };
    }, []);

    ReactMod.useImperativeHandle(ref, () => ({
      loadDraft: (jsonStr: string) => {
        try {
          const parsed = JSON.parse(jsonStr) as { html?: string };
          mockComposeDomState.html = parsed.html ?? '<p></p>';
        } catch {
          // ignore
        }
      },
      execCommand: jest.fn(),
      setLink: jest.fn(),
      insertInlineImage: jest.fn(),
      updatePreviewMap: jest.fn(),
      setSelectedImageWidth: jest.fn(),
      setSelectedImageAlt: jest.fn(),
      removeSelectedImage: jest.fn(),
      clearImageSelection: jest.fn(),
      setSignatureHtml: jest.fn(),
      focusEditor: jest.fn(),
      blurEditor: jest.fn(),
      selectFirstInlineImage: jest.fn(),
      requestHtmlSnapshot: (requestId: string) => {
        propsRef.current.onHtmlSnapshot?.(requestId, mockComposeDomState.html);
      },
    }));

    return ReactMod.createElement(RNView, { testID: 'mock-compose-editor-dom' });
  });

  return { __esModule: true, default: MockComposeEditorDom };
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSignedInSession(stateOverride?: AuthSessionState): AuthSessionProvider {
  return {
    state: stateOverride ?? {
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.com',
      userId: 'user-1',
      familyId: 'fam-1',
      isAdmin: false,
      protocolStatus: 'compatible',
      capabilities: [],
    },
    getAccessToken: () => 'tok-123',
    refreshSession: async () => ({ status: 'transient_error', error: new Error('unused') }),
    signOut: async () => undefined,
  };
}

async function createReadyOta() {
  const manifest = {
    id: '22222222-3333-4444-8555-666666666666',
    extra: {
      expoClient: {
        extra: {
          outpostBuild: { gitSha: 'fedcba0987654321fedcba0987654321fedcba09' },
        },
      },
    },
  };
  const updates: DogfoodOtaUpdatesAdapter & {
    readonly reloadAsync: jest.Mock<Promise<void>, []>;
  } = {
    isEnabled: true,
    updateId: null,
    runtimeVersion: 'fp-editors-test',
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    emergencyLaunchReason: null,
    manifest: {},
    checkForUpdateAsync: jest.fn(
      async (): Promise<Updates.UpdateCheckResult> => ({
        isAvailable: true,
        manifest: manifest as unknown as Updates.Manifest,
        isRollBackToEmbedded: false,
        reason: undefined,
      }),
    ),
    fetchUpdateAsync: jest.fn(
      async (): Promise<Updates.UpdateFetchResult> => ({
        isNew: true,
        manifest: manifest as unknown as Updates.Manifest,
        isRollBackToEmbedded: false,
      }),
    ),
    reloadAsync: jest.fn(async () => undefined),
  };

  const controller = createDogfoodOtaController({
    isDev: false,
    updates,
    provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
      nativeGitSha: '0000000111111122222223333333444444455555',
      buildChannel: 'dogfood',
    }),
  });
  await controller.checkForUpdate({ force: true });
  return { controller, updates };
}

const MAIL_BOOTSTRAP: ComposerBootstrapData = {
  accounts: [
    {
      id: 'acc-1',
      email: 'alex@example.com',
      plain_text_default: false,
      smtp_max_message_bytes: 25 * 1024 * 1024,
    } as ComposerBootstrapData['accounts'][number],
  ],
  identities: [
    {
      id: 'ident-1',
      account_id: 'acc-1',
      email: 'alex@example.com',
      display_name: 'Alex',
      is_primary: true,
    } as ComposerBootstrapData['identities'][number],
  ],
  signatures: [],
  preferences: { mail_send_checks_enabled: false },
};

function createDrivePreviewEnv(): DrivePreviewEnv {
  return {
    instanceUrl: 'https://outpost.example.com',
    getAccessToken: async () => 'tok-123',
    automaticFileCache: null,
    automaticCacheDir: null,
    availableOfflineDir: null,
    offlineFiles: null,
    fetchImpl: jest.fn(async () => json({}, 200)) as unknown as typeof fetch,
    fileOps: {
      exists: () => false,
      readPrefix: async () => new Uint8Array(),
      size: () => null,
    },
  };
}

function createFakeAppStateSource() {
  let state: 'active' | 'inactive' | 'background' = 'active';
  const listeners = new Set<(next: 'active' | 'inactive' | 'background') => void>();
  return {
    source: {
      getCurrentState: () => state,
      subscribe: (listener: (next: 'active' | 'inactive' | 'background') => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    emit(next: 'active' | 'inactive' | 'background') {
      state = next;
      for (const listener of [...listeners]) {
        listener(next);
      }
    },
  };
}

function makeTask(overrides: Partial<TaskResource> = {}): TaskResource {
  return {
    id: 'task-1',
    task_number: 1,
    ref: 'T-01',
    column_id: 'col_inbox',
    title: 'Ship dogfood OTA',
    description: 'Original description',
    priority: 'none',
    position: 'a0',
    has_recurrence: false,
    created_at: '2026-12-20T09:00:00Z',
    updated_at: '2026-12-20T09:00:00Z',
    version: 1,
    etag: '"task-etag-1"',
    ...overrides,
  };
}

async function readFetchRequest(input: RequestInfo | URL, init?: RequestInit) {
  const request =
    input instanceof Request
      ? input
      : new Request(input instanceof URL ? input.toString() : String(input), init);
  const method = request.method.toUpperCase();
  const body = method !== 'GET' && method !== 'HEAD' ? await request.text() : '';
  return { url: request.url, method, body };
}

describe('Shared reload-guard across all 5 mobile editor hosts (#1565)', () => {
  const harnesses: NotesQueueHarness[] = [];
  const queryClients: QueryClient[] = [];

  beforeEach(() => {
    mockMarkdownDomByKey.clear();
    mockComposeDomState.html = '<p></p>';
    mockComposeDomState.emitHtmlChange = null;
    sharedDirtyDraftRegistry.reset();
    resetComposerBus();
    resetToastStore();
  });

  afterEach(async () => {
    await cleanup();
    for (const qc of queryClients.splice(0)) {
      qc.clear();
    }
    for (const h of harnesses.splice(0)) {
      await h.cleanup();
    }
    sharedDirtyDraftRegistry.reset();
    resetComposerBus();
    resetToastStore();
  });

  function makeQueryClient() {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
    });
    qc.setQueryData(ME_CAPABILITIES_QUERY_KEY, {
      features: { share_links: false },
    });
    queryClients.push(qc);
    return qc;
  }

  it('1. MailComposerHost: guards minimized dirty drafts (prompts on save failure; flushes cleanly on recovery)', async () => {
    let failDraftSave = true;
    const savedBodies: unknown[] = [];
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, method, body } = await readFetchRequest(input, init);
      if (url.includes('/api/v1/mail/drafts') && (method === 'POST' || method === 'PUT')) {
        if (failDraftSave) {
          return json({ title: 'Draft save failed' }, 500);
        }
        savedBodies.push(body ? JSON.parse(body) : null);
        return json(
          {
            id: 'drf-1',
            etag: '"drf-etag-1"',
            account_id: 'acc-1',
            subject: 'Board update',
          },
          200,
        );
      }
      return json({}, 200);
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.com',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <MailComposerHost
            apiClient={apiClient}
            initialBootstrap={MAIL_BOOTSTRAP}
            autosaveDelayMs={60_000}
          />
          <ToastHost />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await act(async () => {
      openComposer({ mode: 'new' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('composer-subject-input')).toBeTruthy();
    });

    // Type subject and minimize composer while dirty (autosave timer stops on minimize!)
    await fireEvent.changeText(screen.getByTestId('composer-subject-input'), 'Board update');
    await fireEvent.press(screen.getByTestId('composer-minimize-button'));

    expect(sharedDirtyDraftRegistry.hasDirtyDrafts()).toBe(true);

    // Tap update banner while draft save returns 500 -> MUST confirm, never silently discard!
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    expect(screen.getByText(/Mail draft "Board update"/)).toBeTruthy();
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    // Defer reload ("Keep editing")
    await fireEvent.press(screen.getByTestId('dogfood-ota-reload-confirm-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
    });

    // Now server recovers -> tapping reload flushes the minimized draft and reloads cleanly!
    failDraftSave = false;
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(savedBodies).toHaveLength(1);
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });

  it('2. NoteEditorPane: flushes debounced WebView edits and prompts confirmation when note save fails', async () => {
    let failPut = true;
    const savedContents: string[] = [];
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, method, body } = await readFetchRequest(input, init);
      if (url.includes('/api/v1/notes/note-1') && method === 'GET') {
        return json(
          {
            id: 'note-1',
            title: 'Project Plan',
            name: 'Project Plan.md',
            path: 'Notes/Project Plan.md',
            rel_path: 'Project Plan.md',
            in_note_folder: true,
            content: 'Initial body',
            etag: '"note-etag-1"',
            modified_at: '2026-12-20T10:00:00Z',
            size_bytes: 12,
          },
          200,
        );
      }
      if (url.includes('/api/v1/notes/note-1') && method === 'PUT') {
        if (failPut) {
          return json({ title: 'Storage temporarily unavailable' }, 500);
        }
        const parsed = JSON.parse(body) as { content: string };
        savedContents.push(parsed.content);
        return json(
          {
            id: 'note-1',
            etag: '"note-etag-2"',
            modified_at: '2026-12-20T10:01:00Z',
            size_bytes: parsed.content.length,
          },
          200,
        );
      }
      return json({}, 200);
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.com',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <NoteEditorPane
            target={{ kind: 'note', noteId: 'note-1', note: null }}
            apiClient={apiClient}
            cacheStore={null}
            isOffline={false}
            preferences={DEFAULT_NOTES_EDITOR_PREFERENCES}
            folders={[]}
            onOpenNote={jest.fn()}
            onTogglePin={jest.fn()}
            onDelete={jest.fn()}
            onMove={jest.fn()}
            notify={jest.fn()}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(mockMarkdownDomByKey.get('note:note-1')).toBeDefined();
    });

    // Simulate pending debounced WebView edit not yet emitted via onDocChange
    await act(async () => {
      mockMarkdownDomByKey.get('note:note-1')!.setPendingDebounced('Initial body\nUnsaved paragraph');
    });

    // Save fails -> ConfirmSheet blocks silent reload
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    expect(screen.getByText(/Note "Project Plan"/)).toBeTruthy();
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('dogfood-ota-reload-confirm-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
    });

    // Server recovers -> tapping reload flushes and saves the note, then reloads!
    failPut = false;
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(savedContents).toContain('Initial body\nUnsaved paragraph');
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });

  it('3. ScratchpadView: flushes dirty edits and blocks silent reload when Scratchpad has a failed save', async () => {
    const harness = await createNotesQueueHarness();
    harnesses.push(harness);
    const scratchpadFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, method } = await readFetchRequest(input, init);
      if (url.includes('/api/v1/notes/scratchpad') && method === 'GET') {
        return json(
          {
            content: 'Existing scratchpad',
            etag: '"sp-etag-1"',
            updated_at: '2026-12-20T10:00:00Z',
          },
          200,
        );
      }
      if (url.includes('/api/v1/notes/scratchpad') && method === 'PUT') {
        // Permanent 400 validation refusal -> Scratchpad enters `status: 'failed'`
        return json({ detail: 'Scratchpad rejected by server' }, 400);
      }
      return json({}, 200);
    };
    harness.setFetchHandler((url, method) => {
      if (method === 'PUT' && url.includes('/api/v1/notes/scratchpad')) {
        return json({ detail: 'Scratchpad rejected by server' }, 400);
      }
      return json({}, 200);
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.com',
      fetch: scratchpadFetch as unknown as typeof fetch,
    });

    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <ScratchpadView
            apiClient={apiClient}
            queueEngine={harness.engine}
            notesStagingStore={harness.notesStagingStore}
            isOffline={false}
            onOpenNote={jest.fn()}
            notify={jest.fn()}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(mockMarkdownDomByKey.get('scratchpad:notes')).toBeDefined();
    });

    // Type edit -> Scratchpad is dirty in memory
    await act(async () => {
      mockMarkdownDomByKey.get('scratchpad:notes')!.emitChange('Existing scratchpad\nBroken save');
    });
    expect(sharedDirtyDraftRegistry.hasDirtyDrafts()).toBe(true);

    // Flush the draft into the queue and replay so server 400 marks Scratchpad `failed`
    await act(async () => {
      await sharedDirtyDraftRegistry.flushAndCollectDirtyDrafts();
      await harness.engine.flush();
    });

    await waitFor(() => {
      expect(screen.getByTestId('scratchpad-status').props.children).toBe('Not saved');
    });
    expect(sharedDirtyDraftRegistry.hasDirtyDrafts()).toBe(true);

    // With Scratchpad in `failed` status, tapping reload MUST prompt confirmation!
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    expect(
      within(screen.getByTestId('dogfood-ota-reload-confirm')).getByText(/Scratchpad/),
    ).toBeTruthy();
    expect(updates.reloadAsync).not.toHaveBeenCalled();
  });

  it('3b. ScratchpadView: flushes dirty edits into durable queue and reloads cleanly when save succeeds', async () => {
    const harness = await createNotesQueueHarness();
    harnesses.push(harness);
    const savedScratchpadPayloads: unknown[] = [];
    const scratchpadFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, method } = await readFetchRequest(input, init);
      if (url.includes('/api/v1/notes/scratchpad') && method === 'GET') {
        return json(
          {
            content: 'Clean base',
            etag: '"sp-ok-1"',
            updated_at: '2026-12-20T10:00:00Z',
          },
          200,
        );
      }
      return json({}, 200);
    };
    harness.setFetchHandler((url, method) => {
      if (method === 'PUT' && url.includes('/api/v1/notes/scratchpad')) {
        savedScratchpadPayloads.push(url);
        return json({ etag: '"sp-ok-2"', updated_at: '2026-12-20T10:01:00Z' }, 200);
      }
      return json({}, 200);
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.com',
      fetch: scratchpadFetch as unknown as typeof fetch,
    });

    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <ScratchpadView
            apiClient={apiClient}
            queueEngine={harness.engine}
            notesStagingStore={harness.notesStagingStore}
            isOffline={false}
            onOpenNote={jest.fn()}
            notify={jest.fn()}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(mockMarkdownDomByKey.get('scratchpad:notes')).toBeDefined();
    });

    // Pending debounced WebView edit not yet flushed to durable queue
    await act(async () => {
      mockMarkdownDomByKey
        .get('scratchpad:notes')!
        .setPendingDebounced('Clean base\nFresh thought');
    });

    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));

    await waitFor(() => {
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await harness.engine.flush();
    });
    expect(savedScratchpadPayloads.length).toBeGreaterThanOrEqual(1);
  });

  it('4. TaskDetailPane: flushes pending Markdown description edits and prompts on description save failure', async () => {
    let failPatch = true;
    const savedDescriptions: string[] = [];
    const task = makeTask();

    const apiClient = {
      GET: jest.fn(async () => ({ data: task, response: json(task, 200) })),
      PATCH: jest.fn(async (_path: string, opts?: { body?: { description?: string } }) => {
        if (failPatch) {
          return {
            data: undefined,
            error: { detail: 'Server error' },
            response: json({ detail: 'Server error' }, 500),
          };
        }
        const nextDesc = opts?.body?.description ?? '';
        savedDescriptions.push(nextDesc);
        const updated = { ...task, description: nextDesc, etag: '"task-etag-2"', version: 2 };
        return {
          data: updated,
          response: json(updated, 200),
        };
      }),
    } as unknown as OutpostApiClient;

    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <TaskDetailPane
            task={task}
            today="2026-12-20"
            timezone="UTC"
            apiClient={apiClient}
            isOffline={false}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    // Open full-screen Task description Markdown editor
    await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
      expect(mockMarkdownDomByKey.get('task-1:2')).toBeDefined();
    });

    // Pending debounced WebView edit inside Task description
    await act(async () => {
      mockMarkdownDomByKey.get('task-1:2')!.setPendingDebounced('Updated task description text');
    });

    // Save fails -> ConfirmSheet blocks silent reload
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    expect(screen.getByText(/Task description/)).toBeTruthy();
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('dogfood-ota-reload-confirm-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
    });

    // Server recovers -> reload flushes Task description cleanly and calls reloadAsync
    failPatch = false;
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(savedDescriptions).toContain('Updated task description text');
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });

  it('5. MarkdownFilePreview: flushes pending debounced WebView edits and guards save failure', async () => {
    let failPut = true;
    const savedBodies: string[] = [];
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, method, body } = await readFetchRequest(input, init);
      if (url.includes('/api/v1/notes/drive-md-1') && method === 'GET') {
        return json(
          {
            id: 'drive-md-1',
            title: 'Spec',
            name: 'Spec.md',
            path: 'Docs/Spec.md',
            rel_path: 'Spec.md',
            in_note_folder: false,
            content: '# Initial',
            etag: '"md-etag-1"',
            modified_at: '2026-12-20T10:00:00Z',
            size_bytes: 9,
          },
          200,
        );
      }
      if (url.includes('/api/v1/notes/drive-md-1') && method === 'PUT') {
        if (failPut) {
          return json({ title: 'Write failed' }, 500);
        }
        const parsed = JSON.parse(body) as { content: string };
        savedBodies.push(parsed.content);
        return json({ id: 'drive-md-1', etag: '"md-etag-2"' }, 200);
      }
      return json({}, 200);
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.com',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const item: DriveItem = {
      id: 'drive-md-1',
      name: 'Spec.md',
      path: 'Docs/Spec.md',
      kind: 'file',
      hidden: false,
      starred: false,
      size_bytes: 9,
      mime_type: 'text/markdown',
      write_etag: '"md-etag-1"',
      modified_at: '2026-12-20T10:00:00Z',
    };

    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DrivePreviewEnvProvider value={createDrivePreviewEnv()}>
            <DogfoodOtaUpdateBanner controller={controller} />
            <MarkdownFilePreview
              request={{ item, siblings: [item] }}
              apiClient={apiClient}
              isOffline={false}
              isAvailableOffline={false}
              onClose={jest.fn()}
              onOpenDetails={jest.fn()}
              onNavigate={jest.fn()}
              embedded
            />
          </DrivePreviewEnvProvider>
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(mockMarkdownDomByKey.get('drive:drive-md-1')).toBeDefined();
    });

    // Pending debounced WebView edit ONLY (autosave still thinks status === 'saved'!)
    await act(async () => {
      mockMarkdownDomByKey
        .get('drive:drive-md-1')!
        .setPendingDebounced('# Initial\nPending debounced edit');
    });

    // Save fails -> guard detects the flushed pending edit failed to save and prompts ConfirmSheet!
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    expect(screen.getByText(/Spec\.md/)).toBeTruthy();
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('dogfood-ota-reload-confirm-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
    });

    // Now PUT succeeds -> flushing pending WebView text saves and reloads cleanly!
    failPut = false;
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(savedBodies).toContain('# Initial\nPending debounced edit');
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });

  it('multi-editor dirty confirmation lists all failing editors and aborts if AppLockGate activates during async flush', async () => {
    const mailSaveDeferred = createDeferred<Response>();
    let mailSaveAttempt = 0;
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, method } = await readFetchRequest(input, init);
      if (url.includes('/api/v1/mail/drafts') && method === 'POST') {
        mailSaveAttempt += 1;
        if (mailSaveAttempt === 1) {
          return json({ title: 'Mail save failed' }, 500);
        }
        return mailSaveDeferred.promise;
      }
      if (url.includes('/api/v1/notes/drive-md-2') && method === 'GET') {
        return json(
          {
            id: 'drive-md-2',
            title: 'Notes',
            name: 'Notes.md',
            path: 'Docs/Notes.md',
            rel_path: 'Notes.md',
            in_note_folder: false,
            content: 'Base',
            etag: '"md2-etag-1"',
            modified_at: '2026-12-20T10:00:00Z',
            size_bytes: 4,
          },
          200,
        );
      }
      if (url.includes('/api/v1/notes/drive-md-2') && method === 'PUT') {
        return json({ title: 'Disk error' }, 500);
      }
      return json({}, 200);
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.com',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const item: DriveItem = {
      id: 'drive-md-2',
      name: 'Notes.md',
      path: 'Docs/Notes.md',
      kind: 'file',
      hidden: false,
      starred: false,
      size_bytes: 4,
      mime_type: 'text/markdown',
      write_etag: '"md2-etag-1"',
      modified_at: '2026-12-20T10:00:00Z',
    };

    const appState = createFakeAppStateSource();
    const appLock = createAppLockController({
      authenticator: {
        getEnrolledLevel: async () => 2,
        authenticate: async () => ({ success: false, error: 'user_cancel' }),
      },
      isSignedIn: () => true,
      initialState: {
        hydrated: true,
        enabled: true,
        timeoutSeconds: 60,
        locked: false,
        shieldVisible: false,
      },
      now: () => 10_000,
    });

    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DrivePreviewEnvProvider value={createDrivePreviewEnv()}>
            <AppLockGate controller={appLock} signedIn appStateSource={appState.source}>
              <View>
                <DogfoodOtaUpdateBanner
                  controller={controller}
                  appLockController={appLock}
                />
                <MailComposerHost
                  apiClient={apiClient}
                  initialBootstrap={MAIL_BOOTSTRAP}
                  autosaveDelayMs={60_000}
                />
                <MarkdownFilePreview
                  request={{ item, siblings: [item] }}
                  apiClient={apiClient}
                  isOffline={false}
                  isAvailableOffline={false}
                  onClose={jest.fn()}
                  onOpenDetails={jest.fn()}
                  onNavigate={jest.fn()}
                  embedded
                />
              </View>
            </AppLockGate>
          </DrivePreviewEnvProvider>
        </RootProviders>
      </SafeAreaProvider>,
    );

    await act(async () => {
      openComposer({ mode: 'new' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('composer-subject-input')).toBeTruthy();
      expect(mockMarkdownDomByKey.get('drive:drive-md-2')).toBeDefined();
    });

    // Make BOTH editors dirty (minimized Mail draft + Drive Markdown preview)
    await fireEvent.changeText(screen.getByTestId('composer-subject-input'), 'Urgent');
    await fireEvent.press(screen.getByTestId('composer-minimize-button'));
    await act(async () => {
      mockMarkdownDomByKey.get('drive:drive-md-2')!.setPendingDebounced('Base\nNew unsaved line');
    });

    // 1. Both saves fail -> ConfirmSheet lists BOTH editors!
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    const confirmSheet = screen.getByTestId('dogfood-ota-reload-confirm');
    expect(within(confirmSheet).getByText(/Mail draft "Urgent" —/)).toBeTruthy();
    expect(within(confirmSheet).getByText(/Notes\.md —/)).toBeTruthy();
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('dogfood-ota-reload-confirm-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
    });

    // 2. Tap reload again -> Mail draft save is now pending asynchronously; AppLock activates mid-flush!
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await act(async () => {
      appState.emit('background');
    });
    expect(screen.getByTestId('app-lock-privacy-shield')).toBeTruthy();

    await act(async () => {
      mailSaveDeferred.resolve(json({ title: 'Unavailable' }, 500));
      await mailSaveDeferred.promise;
    });

    expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
    expect(updates.reloadAsync).not.toHaveBeenCalled();
  });

  it('3c. Tablet dual ScratchpadView: hidden Workbench mirror never overwrites newer edits from visible Notes Scratchpad', async () => {
    const harness = await createNotesQueueHarness();
    harnesses.push(harness);
    const scratchpadFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, method } = await readFetchRequest(input, init);
      if (url.includes('/api/v1/notes/scratchpad') && method === 'GET') {
        return json(
          {
            content: 'Shared base',
            etag: '"sp-dual-1"',
            updated_at: '2026-12-20T10:00:00Z',
          },
          200,
        );
      }
      return json({}, 200);
    };
    harness.setFetchHandler((url, method) => {
      if (method === 'PUT' && url.includes('/api/v1/notes/scratchpad')) {
        return json({ etag: '"sp-dual-2"', updated_at: '2026-12-20T10:01:00Z' }, 200);
      }
      return json({}, 200);
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.com',
      fetch: scratchpadFetch as unknown as typeof fetch,
    });

    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <View>
            <ScratchpadView
              testID="notes-scratchpad-visible"
              surface="scratchpad"
              visible
              apiClient={apiClient}
              queueEngine={harness.engine}
              notesStagingStore={harness.notesStagingStore}
              isOffline={false}
              onOpenNote={jest.fn()}
              notify={jest.fn()}
            />
            <ScratchpadView
              testID="workbench-scratchpad-hidden"
              surface="workbench"
              visible={false}
              apiClient={apiClient}
              queueEngine={harness.engine}
              notesStagingStore={harness.notesStagingStore}
              isOffline={false}
              onOpenNote={jest.fn()}
              notify={jest.fn()}
            />
          </View>
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(mockMarkdownDomByKey.get('scratchpad:notes')).toBeDefined();
      expect(mockMarkdownDomByKey.get('scratchpad:workbench')).toBeDefined();
    });

    // Visible Notes Scratchpad has newer pending debounced edits; hidden Workbench holds stale text.
    await act(async () => {
      mockMarkdownDomByKey
        .get('scratchpad:notes')!
        .setPendingDebounced('Shared base\nNewer edit from Notes');
      mockMarkdownDomByKey
        .get('scratchpad:workbench')!
        .setPendingDebounced('Shared base\nStale hidden text');
    });

    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      await harness.engine.flush();
    });
    const putRequests = harness.requests.filter(
      (req) => req.method === 'PUT' && req.url.includes('/api/v1/notes/scratchpad'),
    );
    expect(putRequests.length).toBeGreaterThanOrEqual(1);
    expect((putRequests[putRequests.length - 1]!.body as { content?: string }).content).toBe(
      'Shared base\nNewer edit from Notes',
    );
  });

  it('1b. MailComposerHost: protects a close-triggered in-flight save without duplicate POSTs and prompts if it fails', async () => {
    const closeSaveDeferred = createDeferred<Response>();
    let draftPostCount = 0;
    let allowRecovery = false;
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, method } = await readFetchRequest(input, init);
      if (url.includes('/api/v1/mail/drafts') && (method === 'POST' || method === 'PUT')) {
        draftPostCount += 1;
        if (draftPostCount === 1) {
          return closeSaveDeferred.promise;
        }
        if (!allowRecovery) {
          return json({ title: 'Still failing' }, 500);
        }
        return json(
          {
            id: 'drf-closed-1',
            etag: '"drf-closed-etag-1"',
            account_id: 'acc-1',
            subject: 'Closing draft',
          },
          200,
        );
      }
      return json({}, 200);
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.com',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <MailComposerHost
            apiClient={apiClient}
            initialBootstrap={MAIL_BOOTSTRAP}
            autosaveDelayMs={60_000}
          />
          <ToastHost />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await act(async () => {
      openComposer({ mode: 'new' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('composer-subject-input')).toBeTruthy();
    });

    await fireEvent.changeText(screen.getByTestId('composer-subject-input'), 'Closing draft');
    // Close composer -> triggers async persistDraftNow while presentation transitions to 'closed'
    await fireEvent.press(screen.getByTestId('composer-close-button'));

    await waitFor(() => {
      expect(draftPostCount).toBe(1);
    });
    expect(sharedDirtyDraftRegistry.hasDirtyDrafts()).toBe(true);

    // Tap update banner while close-triggered save is still in flight -> must await it, NOT issue a duplicate POST!
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    expect(draftPostCount).toBe(1);

    // Resolve the in-flight save with a 500 error -> MUST open ConfirmSheet, NOT reload silently!
    await act(async () => {
      closeSaveDeferred.resolve(json({ title: 'Server down' }, 500));
      await closeSaveDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    expect(draftPostCount).toBe(1);
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    // Cancel confirm, let server recover, and tap banner again -> retries once and reloads cleanly!
    await fireEvent.press(screen.getByTestId('dogfood-ota-reload-confirm-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
    });

    allowRecovery = true;
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(draftPostCount).toBe(2);
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });

  it('1c. MailComposerHost: awaits an already-running autosave during flush without issuing a duplicate concurrent PUT/POST', async () => {
    const autosaveDeferred = createDeferred<Response>();
    let draftPostCount = 0;
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, method } = await readFetchRequest(input, init);
      if (url.includes('/api/v1/mail/drafts') && (method === 'POST' || method === 'PUT')) {
        draftPostCount += 1;
        return autosaveDeferred.promise;
      }
      return json({}, 200);
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.com',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <MailComposerHost
            apiClient={apiClient}
            initialBootstrap={MAIL_BOOTSTRAP}
            autosaveDelayMs={10}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await act(async () => {
      openComposer({ mode: 'new' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('composer-subject-input')).toBeTruthy();
    });

    await fireEvent.changeText(screen.getByTestId('composer-subject-input'), 'In-flight autosave');
    await waitFor(() => {
      expect(draftPostCount).toBe(1);
    });

    // Tap reload while autosave is in flight -> awaits the existing request, zero duplicate POSTs!
    await fireEvent.press(
      screen.getByTestId('dogfood-ota-update-banner-press', { includeHiddenElements: true }),
    );
    expect(draftPostCount).toBe(1);

    await act(async () => {
      autosaveDeferred.resolve(
        json(
          {
            id: 'drf-auto-1',
            etag: '"drf-auto-etag-1"',
            account_id: 'acc-1',
            subject: 'In-flight autosave',
          },
          200,
        ),
      );
      await autosaveDeferred.promise;
    });

    await waitFor(() => {
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
    expect(draftPostCount).toBe(1);
  });

  it('4b. TaskDetailPane: failed description error on Task 1 does not leak onto Task 2 when switching tasks on tablet', async () => {
    const task1 = makeTask({ id: 'task-1', title: 'First task', description: 'Desc 1' });
    const task2 = makeTask({ id: 'task-2', task_number: 2, ref: 'T-02', title: 'Second task', description: 'Desc 2' });

    const apiClient = {
      GET: jest.fn(async () => ({ data: task1, response: json(task1, 200) })),
      PATCH: jest.fn(async () => ({
        data: undefined,
        error: { detail: 'Description failed' },
        response: json({ detail: 'Description failed' }, 500),
      })),
    } as unknown as OutpostApiClient;

    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    const view = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <TaskDetailPane
            task={task1}
            today="2026-12-20"
            timezone="UTC"
            apiClient={apiClient}
            isOffline={false}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    // Open description editor on Task 1, edit, and tap Done -> save fails with 500
    await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
    await waitFor(() => {
      expect(mockMarkdownDomByKey.get('task-1:2')).toBeDefined();
    });
    await act(async () => {
      mockMarkdownDomByKey.get('task-1:2')!.setPendingDebounced('Broken description edit');
    });
    await fireEvent.press(screen.getByTestId('md-sheet-done'));

    await waitFor(() => {
      expect(sharedDirtyDraftRegistry.hasDirtyDrafts()).toBe(true);
    });

    // Switch tablet detail pane to clean Task 2 -> Task 1's description error must NOT leak!
    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <TaskDetailPane
            task={task2}
            today="2026-12-20"
            timezone="UTC"
            apiClient={apiClient}
            isOffline={false}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(sharedDirtyDraftRegistry.hasDirtyDrafts()).toBe(false);
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });

  it('4c. TaskDetailPane: catches failed Task title save during reload flush and retries cleanly on recovery', async () => {
    let failPatch = true;
    const savedTitles: string[] = [];
    const task = makeTask({ id: 'task-title-1', title: 'Initial title' });

    const apiClient = {
      GET: jest.fn(async () => ({ data: task, response: json(task, 200) })),
      PATCH: jest.fn(async (_path: string, opts?: { body?: { title?: string } }) => {
        if (failPatch) {
          return {
            data: undefined,
            error: { detail: 'Title save rejected' },
            response: json({ detail: 'Title save rejected' }, 500),
          };
        }
        const nextTitle = opts?.body?.title ?? task.title;
        savedTitles.push(nextTitle);
        const updated = { ...task, title: nextTitle, etag: '"task-title-etag-2"', version: 2 };
        return { data: updated, response: json(updated, 200) };
      }),
    } as unknown as OutpostApiClient;

    const { controller, updates } = await createReadyOta();
    const qc = makeQueryClient();

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders queryClient={qc} authSession={makeSignedInSession()} apiClient={apiClient}>
          <DogfoodOtaUpdateBanner controller={controller} />
          <TaskDetailPane
            task={task}
            today="2026-12-20"
            timezone="UTC"
            apiClient={apiClient}
            isOffline={false}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await fireEvent.changeText(screen.getByTestId('task-detail-title-input'), 'Renamed title');

    // First reload attempt: title PATCH fails with 500 -> ConfirmSheet MUST block silent reload!
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    expect(screen.getByText(/Task title/)).toBeTruthy();
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('dogfood-ota-reload-confirm-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
    });

    // Server recovers -> second reload attempt retries failed title save and reloads cleanly!
    failPatch = false;
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(savedTitles).toContain('Renamed title');
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });
});
