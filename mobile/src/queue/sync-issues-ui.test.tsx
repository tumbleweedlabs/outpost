import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import { Dimensions, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import { WorkspaceRuntimeProvider, createStaticWorkspaceRuntime } from '../core';
import type { AuthSessionState, ForegroundAppState } from '../core/contracts';
import { DEFAULT_APP_PREFERENCES, type SessionTeardownCallback } from '../core/runtime/app-stores';
import { openCacheDatabase, type CacheStore } from '../storage/cache-db';
import { createDiskFullGuard } from '../storage/disk-full';
import { openDurableDatabase, type DurableStore } from '../storage/durable-db';
import { createDurableDriveStagingStore } from '../storage/durable-drive-staging';
import {
  createDurableWave2StagingStore,
  type DurableWave2StagingStore,
} from '../storage/durable-wave2-staging';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { createMobileAppStores } from '../stores';
import type { SyncClock, SyncTimerHandle } from '../sync/types';
import { ThemeProvider, getPaletteTokens, type ResolvedColorMode } from '../theme';
import {
  CALENDAR_QUEUE_ERROR_CODES,
  enqueueCalendarEventPatch,
  enqueueCalendarEventResponse,
  registerCalendarReplayRules,
} from './calendar-replay-rules';
import {
  DRIVE_PENDING_ACTIONS,
  enqueueDriveFileEdit,
  enqueueDriveItemRename,
  registerDriveReplayRules,
} from './drive-replay-rules';
import { createPendingChangesEngine, type PendingChangesEngine } from './engine';
import { MAIL_PENDING_ACTIONS, MAIL_QUEUE_ERROR_CODES } from './mail-replay-rules';
import { PendingCalendarConfirmPrompt } from './PendingCalendarConfirmPrompt';
import { createPendingChangesRegistry } from './registry';
import { SyncIssuesSheet, buildDefaultSaveAsNewCalendarEventInput } from './SyncIssuesSheet';
import {
  TASK_PENDING_ACTIONS,
  TASK_QUEUE_ERROR_CODES,
  enqueueTaskComplete,
  enqueueTaskDescriptionUpdate,
  enqueueTaskScalarPatch,
  registerTaskReplayRules,
} from './tasks-replay-rules';
import type { PendingChangesRegistry, QueueAuthSession } from './types';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
}));

function mockViewport(width: number, height: number) {
  const dim = { width, height, scale: 2, fontScale: 1 };
  jest.spyOn(Dimensions, 'get').mockImplementation(() => dim);
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 47, left: 0, right: 0, bottom: 34 },
  };
}

function createManualClock(initialMs = Date.parse('2026-12-20T09:00:00.000Z')) {
  let currentMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  const clock: SyncClock = {
    now: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    setTimeout: (callback, delayMs) => {
      const id = nextId++;
      timers.set(id, { runAt: currentMs + Math.max(0, delayMs), callback });
      return id as unknown as SyncTimerHandle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
  };

  return {
    clock,
    advanceMs(ms: number) {
      currentMs += ms;
    },
  };
}

function createAuthSession(
  capabilities: readonly string[] = [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
): QueueAuthSession {
  const state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: 'https://outpost.example.test',
    familyId: 'oaf_sync_issues_ui',
    userId: 'usr_1',
    protocolStatus: 'compatible',
    capabilities,
  };

  return {
    get state() {
      return state;
    },
    getAccessToken: async () => 'at_valid',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'at_valid',
      accessExpiresAt: '2026-12-20T10:00:00.000Z',
    }),
    signOut: async () => undefined,
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...extraHeaders,
    },
  });
}

function createTestMobileAppStores(cacheStore: CacheStore) {
  const apiClient = {} as OutpostApiClient;
  const teardownCallbacks: (() => void | Promise<void>)[] = [];
  const stores = createMobileAppStores({
    scope: {
      instanceUrl: 'https://outpost.example.test',
      familyId: 'oaf_sync_issues_ui',
      userId: 'usr_1',
    },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
    httpTransport: {
      instanceUrl: 'https://outpost.example.test',
      getAccessToken: () => 'at_valid',
      fetchImpl: globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard,
    getPreferences: async () => ({
      calendar_timezone: 'UTC',
      show_hidden_files: false,
      mail_conversation_grouping: true,
      mail_hidden_views: [],
    }),
    registerSessionTeardown: (fn) => {
      teardownCallbacks.push(fn);
      return () => undefined;
    },
  });
  return {
    stores,
    async teardown() {
      for (const fn of teardownCallbacks) {
        await fn();
      }
    },
  };
}

interface TestHarness {
  readonly tempDir: string;
  readonly durableStore: DurableStore;
  readonly stagingStore: DurableWave2StagingStore;
  readonly registry: PendingChangesRegistry;
  readonly engine: PendingChangesEngine;
  readonly requests: { url: string; method: string; body: unknown }[];
  advanceMs: (ms: number) => void;
  setAppState: (next: ForegroundAppState) => void;
  getAppState: () => ForegroundAppState;
  setFetchHandler: (handler: (url: string, init?: RequestInit) => Promise<Response>) => void;
  cleanup: () => Promise<void>;
}

async function createTestHarness(options?: {
  readonly initialAppState?: ForegroundAppState;
  readonly capabilities?: readonly string[];
  readonly autoStart?: boolean;
}): Promise<TestHarness> {
  const { clock, advanceMs } = createManualClock();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-sync-issues-ui-'));
  const durableStore = await openDurableDatabase({
    dbPath: path.join(tempDir, 'durable.db'),
    driver: createNodeSqliteDriver(),
    now: () => clock.nowIso(),
  });
  const stagingStore = createDurableWave2StagingStore({
    durableStore,
    now: () => clock.nowIso(),
  });
  const registry = createPendingChangesRegistry();
  let appState: ForegroundAppState = options?.initialAppState ?? 'foreground';
  const capabilities = options?.capabilities ?? [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY];
  const requests: { url: string; method: string; body: unknown }[] = [];

  let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    jsonResponse({ id: 'evt_1', etag: '"etag-2"' }, 200, { ETag: '"etag-2"' });

  registerCalendarReplayRules(registry, {
    stagingStore,
    getCapabilities: () => capabilities,
    getAppState: () => appState,
  });
  registerTaskReplayRules(registry, {
    durableStore,
    stagingStore,
  });

  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.example.test',
    durableStore,
    registry,
    authSession: createAuthSession(capabilities),
    clock,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      let parsedBody: unknown = undefined;
      if (typeof init?.body === 'string' && init.body.length > 0) {
        try {
          parsedBody = JSON.parse(init.body);
        } catch {
          parsedBody = init.body;
        }
      }
      requests.push({ url, method, body: parsedBody });
      return fetchHandler(url, init);
    }) as typeof fetch,
  });
  if (options?.autoStart !== false) {
    await engine.start();
  }

  return {
    tempDir,
    durableStore,
    stagingStore,
    registry,
    engine,
    requests,
    advanceMs,
    setAppState: (next) => {
      appState = next;
    },
    getAppState: () => appState,
    setFetchHandler: (handler) => {
      fetchHandler = handler;
    },
    cleanup: async () => {
      await engine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

describe('PendingCalendarConfirmPrompt', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('surfaces "Send updated invitations?" on online foreground reconnect and handles Send updates, Review, Discard (no send), and local Save without emailing', async () => {
    const harness = await createTestHarness({ initialAppState: 'foreground' });
    try {
      const metrics = mockViewport(390, 844);

      // Enqueue a local-calendar attendee-notifying edit -> flushes into waiting_user without hitting network.
      const held = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_standup',
        ifMatch: '"etag-1"',
        isRecurring: false,
        hasExternalAttendees: true,
        notifyAttendees: true,
        isSyncedCalendar: false,
        sendInvitationsFrom: 'sid_maya',
        displayLabel: 'Design sync',
        patch: { start: '2026-12-21T16:00:00Z' },
      });
      await harness.engine.flush();
      expect(harness.requests).toHaveLength(0);
      expect(harness.engine.getSnapshot().items.find((i) => i.id === held.id)?.lastErrorCode).toBe(
        CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION,
      );

      const onReview = jest.fn();

      // Hidden when offline or backgrounded.
      const view = await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <PendingCalendarConfirmPrompt
              engine={harness.engine}
              isOnline={false}
              appState="foreground"
              onReview={onReview}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      expect(screen.queryByText('Send updated invitations?')).toBeNull();

      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <PendingCalendarConfirmPrompt
              engine={harness.engine}
              isOnline
              appState="background"
              onReview={onReview}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      expect(screen.queryByText('Send updated invitations?')).toBeNull();

      // Online + foreground -> surfaces "Send updated invitations?" with all local-calendar controls.
      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <PendingCalendarConfirmPrompt
              engine={harness.engine}
              isOnline
              appState="foreground"
              onReview={onReview}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByText('Send updated invitations?')).toBeTruthy();
      expect(screen.getByText(/Design sync/i)).toBeTruthy();
      expect(screen.getByTestId('calendar-confirm-send-updates')).toBeTruthy();
      expect(screen.getByTestId('calendar-confirm-save-without-emailing')).toBeTruthy();
      expect(screen.getByTestId('calendar-confirm-review')).toBeTruthy();
      expect(screen.getByTestId('calendar-confirm-discard')).toBeTruthy();

      // Review invokes callback without sending or discarding.
      await fireEvent.press(screen.getByTestId('calendar-confirm-review'));
      expect(onReview).toHaveBeenCalledTimes(1);
      expect(onReview.mock.calls[0]?.[0]?.id).toBe(held.id);
      expect(harness.requests).toHaveLength(0);

      // Discard cancels cleanly without sending any request.
      await fireEvent.press(screen.getByTestId('calendar-confirm-discard'));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items).toHaveLength(0);
      });
      expect(harness.requests).toHaveLength(0);

      // Enqueue another local edit and confirm via "Send updates" -> sends PATCH with send_invitations_from!
      await act(async () => {
        await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
          serverEventId: 'evt_send_me',
          ifMatch: '"etag-1"',
          isRecurring: false,
          hasExternalAttendees: true,
          notifyAttendees: true,
          isSyncedCalendar: false,
          sendInvitationsFrom: 'sid_maya',
          displayLabel: 'Quarterly review',
          patch: { summary: 'Quarterly review (moved)' },
        });
        await harness.engine.flush();
      });
      expect(harness.requests).toHaveLength(0);

      await waitFor(() => {
        expect(screen.getByText(/Quarterly review/i)).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('calendar-confirm-send-updates'));
      await waitFor(() => {
        expect(harness.requests.length).toBeGreaterThanOrEqual(1);
      });
      expect(harness.requests[0]?.method).toBe('PATCH');
      expect(harness.requests[0]?.url).toContain('send_invitations_from=sid_maya');
    } finally {
      await harness.cleanup();
    }
  });

  it('NEVER offers "Save without emailing" for a synced calendar event and allows local "Save without emailing"', async () => {
    const harness = await createTestHarness({ initialAppState: 'foreground' });
    try {
      const metrics = mockViewport(1024, 768);

      // Synced calendar event with external guests.
      await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_synced',
        ifMatch: '"etag-1"',
        isRecurring: false,
        hasExternalAttendees: true,
        isSyncedCalendar: true,
        displayLabel: 'Synced client call',
        patch: { summary: 'Synced client call (updated)' },
      });
      await harness.engine.flush();

      await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <PendingCalendarConfirmPrompt engine={harness.engine} isOnline appState="foreground" />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByText('Send updated invitations?')).toBeTruthy();
      expect(screen.queryByTestId('calendar-confirm-save-without-emailing')).toBeNull();
      expect(screen.getByText(/synced calendar/i)).toBeTruthy();

      // Discard the synced item cleanly.
      await fireEvent.press(screen.getByTestId('calendar-confirm-discard'));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items).toHaveLength(0);
      });
      expect(harness.requests).toHaveLength(0);

      // Now enqueue a LOCAL calendar edit -> "Save without emailing" appears and saves without send_invitations_from.
      await act(async () => {
        await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
          serverEventId: 'evt_local_silent',
          ifMatch: '"etag-1"',
          isRecurring: false,
          hasExternalAttendees: true,
          notifyAttendees: true,
          isSyncedCalendar: false,
          sendInvitationsFrom: 'sid_maya',
          displayLabel: 'Local team lunch',
          patch: { location: 'Cafe 2' },
        });
        await harness.engine.flush();
      });

      await waitFor(() => {
        expect(screen.getByTestId('calendar-confirm-save-without-emailing')).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('calendar-confirm-save-without-emailing'));
      await waitFor(() => {
        expect(harness.requests.length).toBeGreaterThanOrEqual(1);
      });
      expect(harness.requests[0]?.method).toBe('PATCH');
      expect(harness.requests[0]?.url).not.toContain('send_invitations_from');
    } finally {
      await harness.cleanup();
    }
  });

  it.each<{ mode: ResolvedColorMode }>([{ mode: 'light' }, { mode: 'dark' }])(
    'renders Flat Architectural tablet dialog vs Phone sheet ($mode)',
    async ({ mode }) => {
      const harness = await createTestHarness({ initialAppState: 'foreground' });
      try {
        await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
          serverEventId: 'evt_style',
          ifMatch: '"etag-1"',
          isRecurring: false,
          hasExternalAttendees: true,
          notifyAttendees: true,
          isSyncedCalendar: false,
          displayLabel: 'Surface check',
          patch: { summary: 'Surface check v2' },
        });
        await harness.engine.flush();

        const tabletMetrics = mockViewport(1024, 768);
        const tokens = getPaletteTokens('graphite', mode).colors;

        const tabletView = await render(
          <SafeAreaProvider initialMetrics={tabletMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <PendingCalendarConfirmPrompt
                engine={harness.engine}
                isOnline
                appState="foreground"
              />
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        const tabletDialog = screen.getByTestId('calendar-confirm-dialog');
        const tabletStyle = StyleSheet.flatten(tabletDialog.props.style);
        expect(tabletStyle.borderRadius).toBe(0);
        expect(tabletStyle.backgroundColor).toBe(tokens.bgCanvas);
        expect(tabletStyle.borderColor).toBe(tokens.borderStrong);
        await tabletView.unmount();

        const phoneMetrics = mockViewport(390, 844);
        const phoneView = await render(
          <SafeAreaProvider initialMetrics={phoneMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <PendingCalendarConfirmPrompt
                engine={harness.engine}
                isOnline
                appState="foreground"
              />
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        const phoneSheet = screen.getByTestId('calendar-confirm-phone-sheet');
        const phoneStyle = StyleSheet.flatten(phoneSheet.props.style);
        expect(phoneStyle.borderTopLeftRadius).toBe(16);
        expect(phoneStyle.borderTopRightRadius).toBe(16);
        expect(phoneStyle.borderBottomLeftRadius).toBe(0);
        expect(phoneStyle.backgroundColor).toBe(tokens.bgCanvas);
        await phoneView.unmount();
      } finally {
        await harness.cleanup();
      }
    },
  );
});

describe('SyncIssuesSheet', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    (Clipboard.setStringAsync as jest.Mock).mockClear();
  });

  it('resolves parked 404 Task content edits via Save as new and Discard without blocking unrelated items', async () => {
    const harness = await createTestHarness();
    try {
      const metrics = mockViewport(390, 844);

      // Server returns 404 for both deleted tasks; returns 201 for newly created task.
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && url.includes('/api/v1/tasks/tsk_deleted_')) {
          return jsonResponse(
            {
              type: 'about:blank',
              title: 'Not Found',
              status: 404,
              code: 'not_found',
              detail: 'Task not found',
            },
            404,
          );
        }
        if (method === 'POST' && url.endsWith('/api/v1/tasks')) {
          return jsonResponse(
            { id: 'tsk_recreated_1', title: 'Ship launch checklist', etag: '"etag-new-1"' },
            201,
            { ETag: '"etag-new-1"' },
          );
        }
        return jsonResponse({ id: 'tsk_ok', etag: '"etag-ok"' }, 200, { ETag: '"etag-ok"' });
      });

      const first404 = await enqueueTaskScalarPatch(harness.engine, harness.stagingStore, {
        serverTaskId: 'tsk_deleted_1',
        ifMatch: '"etag-1"',
        displayLabel: 'Update "Ship launch checklist"',
        patch: { title: 'Ship launch checklist', priority: 'high' },
      });
      const second404 = await enqueueTaskScalarPatch(harness.engine, harness.stagingStore, {
        serverTaskId: 'tsk_deleted_2',
        ifMatch: '"etag-1"',
        displayLabel: 'Update "Old errand"',
        patch: { title: 'Old errand' },
      });
      await harness.engine.flush();

      expect(harness.engine.getSnapshot().counts.failed).toBe(2);

      // Insert an unrelated pending item directly into durableStore (simulating another item still syncing).
      await harness.durableStore.enqueuePendingChange({
        id: 'chg_healthy_pending',
        itemKey: 'task:tsk_healthy',
        entityType: 'task',
        entityId: 'tsk_healthy',
        action: TASK_PENDING_ACTIONS.TASK_PATCH,
        payload: { serverTaskId: 'tsk_healthy', patch: { priority: 'low' } },
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        displayLabel: 'Healthy edit',
      });
      await harness.engine.refreshSnapshot();

      await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SyncIssuesSheet
              visible
              onClose={jest.fn()}
              engine={harness.engine}
              stagingStore={harness.stagingStore}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      // Non-blocking status shows unrelated pending change is unaffected.
      expect(screen.getByTestId('sync-issues-non-blocking-status')).toBeTruthy();
      expect(screen.getByText(/1 other change continues syncing normally/i)).toBeTruthy();

      // Both 404 items show Save as new + Discard.
      expect(screen.getByTestId(`sync-issue-save-as-new-${first404.id}`)).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-discard-${second404.id}`)).toBeTruthy();

      // Tap Save as new on first 404 -> creates fresh task via POST /api/v1/tasks and removes 404 item.
      const beforeCount = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${first404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === first404.id),
        ).toBeUndefined();
      });
      const postCalls = harness.requests
        .slice(beforeCount)
        .filter((r) => r.method === 'POST' && r.url.endsWith('/api/v1/tasks'));
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
      expect((postCalls[0]?.body as Record<string, unknown>)?.title).toBe('Ship launch checklist');
      expect((postCalls[0]?.body as Record<string, unknown>)?.priority).toBe('high');

      // Tap Discard on second 404 -> removes cleanly with no extra POST.
      const beforeDiscardCount = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-discard-${second404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === second404.id),
        ).toBeUndefined();
      });
      expect(
        harness.requests.slice(beforeDiscardCount).filter((r) => r.url.includes('tsk_deleted_2')),
      ).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('renders 412 Task Markdown description conflicts with both versions and resolves via Copy unsaved text, Reload latest, and Overwrite', async () => {
    const harness = await createTestHarness();
    try {
      const metrics = mockViewport(1024, 768);

      // Simulate 412 conflict on first description PATCH, returning latest server version on GET.
      let acceptOverwrite = false;
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && !acceptOverwrite) {
          return jsonResponse(
            {
              type: 'about:blank',
              title: 'Precondition Failed',
              status: 412,
              code: 'etag_mismatch',
            },
            412,
          );
        }
        if (method === 'GET' && url.includes('/api/v1/tasks/tsk_desc_1')) {
          return jsonResponse(
            {
              id: 'tsk_desc_1',
              title: 'Draft roadmap',
              description: 'Server edited roadmap bullet A',
              etag: '"etag-server-2"',
            },
            200,
            { ETag: '"etag-server-2"' },
          );
        }
        if (method === 'GET' && url.includes('/api/v1/tasks/tsk_desc_2')) {
          return jsonResponse(
            {
              id: 'tsk_desc_2',
              title: 'Architecture notes',
              description: 'Server architecture notes v2',
              etag: '"etag-server-b2"',
            },
            200,
            { ETag: '"etag-server-b2"' },
          );
        }
        return jsonResponse(
          {
            id: 'tsk_desc_2',
            title: 'Architecture notes',
            description: 'My offline architecture notes',
            etag: '"etag-server-b3"',
          },
          200,
          { ETag: '"etag-server-b3"' },
        );
      });

      const conflictReload = await enqueueTaskDescriptionUpdate(
        harness.engine,
        harness.stagingStore,
        {
          serverTaskId: 'tsk_desc_1',
          ifMatch: '"etag-1"',
          baseDescription: 'Initial roadmap',
          description: 'My offline roadmap paragraphs',
          displayLabel: 'Draft roadmap',
        },
      );
      const conflictOverwrite = await enqueueTaskDescriptionUpdate(
        harness.engine,
        harness.stagingStore,
        {
          serverTaskId: 'tsk_desc_2',
          ifMatch: '"etag-b1"',
          baseDescription: 'Initial notes',
          description: 'My offline architecture notes',
          displayLabel: 'Architecture notes',
        },
      );
      await harness.engine.flush();

      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === conflictReload.id)?.lastErrorCode,
      ).toBe(TASK_QUEUE_ERROR_CODES.DESCRIPTION_CONFLICT);

      const onTaskDescriptionReloaded = jest.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { gcTime: 0, retry: false } },
      });
      const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={metrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
                onTaskDescriptionReloaded={onTaskDescriptionReloaded}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      // Both versions are displayed for the conflict.
      await waitFor(() => {
        expect(screen.getByText('My offline roadmap paragraphs')).toBeTruthy();
        expect(screen.getByText('Server edited roadmap bullet A')).toBeTruthy();
      });

      // Copy unsaved text copies local prose WITHOUT discarding or modifying conflict.
      await fireEvent.press(screen.getByTestId(`sync-issue-copy-unsaved-${conflictReload.id}`));
      await waitFor(() => {
        expect(Clipboard.setStringAsync).toHaveBeenCalledWith('My offline roadmap paragraphs');
      });
      expect(
        await harness.stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictReload.id),
      ).not.toBeNull();

      // Reload latest discards the conflicting pending change & deletes snapshot & invalidates ['tasks'].
      await fireEvent.press(screen.getByTestId(`sync-issue-reload-latest-${conflictReload.id}`));
      await waitFor(() => {
        expect(onTaskDescriptionReloaded).toHaveBeenCalledWith(
          expect.objectContaining({
            taskId: 'tsk_desc_1',
            serverDescription: 'Server edited roadmap bullet A',
          }),
        );
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks'] });
      expect(
        await harness.stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictReload.id),
      ).toBeNull();

      // Overwrite on the second conflict sends PATCH with local description & reviewed server ETag & invalidates ['tasks'].
      invalidateSpy.mockClear();
      acceptOverwrite = true;
      const beforeOverwrite = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-overwrite-${conflictOverwrite.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === conflictOverwrite.id),
        ).toBeUndefined();
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks'] });
      const patchCalls = harness.requests
        .slice(beforeOverwrite)
        .filter((r) => r.method === 'PATCH' && r.url.includes('/api/v1/tasks/tsk_desc_2'));
      expect(patchCalls.length).toBeGreaterThanOrEqual(1);
      expect((patchCalls[0]?.body as Record<string, unknown>)?.description).toBe(
        'My offline architecture notes',
      );
      queryClient.clear();
    } finally {
      await harness.cleanup();
    }
  });

  it('handles ambiguous recurring completion conflict (Complete anyway & Discard) and capability-missing Calendar RSVP notices', async () => {
    const harness = await createTestHarness({ capabilities: [], autoStart: false });
    try {
      const metrics = mockViewport(390, 844);

      // Simulate recurring completion 412 with ambiguous server state (past 24h window + missing completion metadata).
      let allowComplete = false;
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && url.includes('/complete')) {
          if (!allowComplete) {
            return jsonResponse(
              {
                type: 'about:blank',
                title: 'Precondition Failed',
                status: 412,
                code: 'etag_mismatch',
              },
              412,
            );
          }
          return jsonResponse({ id: 'tsk_rec_1', status: 'open', etag: '"etag-rec-3"' }, 200, {
            ETag: '"etag-rec-3"',
          });
        }
        if (method === 'GET' && url.includes('/api/v1/tasks/tsk_rec_1')) {
          // Server omitted completion metadata -> triggers task_recurring_completion_ambiguous!
          return jsonResponse(
            { id: 'tsk_rec_1', title: 'Weekly water plants', etag: '"etag-rec-2"' },
            200,
            {
              ETag: '"etag-rec-2"',
            },
          );
        }
        return jsonResponse({ ok: true }, 200);
      });

      const recComplete = await enqueueTaskComplete(harness.engine, harness.stagingStore, {
        serverTaskId: 'tsk_rec_1',
        ifMatch: '"etag-rec-1"',
        isRecurring: true,
        expectedDueDate: '2026-12-20',
        displayLabel: 'Complete "Weekly water plants"',
      });

      // Advance clock past the 24-hour idempotency window before starting/flushing so 412 triggers ambiguity!
      harness.advanceMs(25 * 60 * 60 * 1000);
      await harness.engine.start();

      // Enqueue RSVP without checking capability upfront -> replay rule holds with capability_required notice.
      const capRsvp = await enqueueCalendarEventResponse(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_invite_1',
        status: 'accepted',
        isRecurring: false,
        displayLabel: 'RSVP Yes — All hands',
      });

      // Also enqueue one local + one synced held Calendar attendee-notifying edit.
      const localCalHold = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_local_hold',
        ifMatch: '"etag-1"',
        isRecurring: false,
        hasExternalAttendees: true,
        notifyAttendees: true,
        isSyncedCalendar: false,
        displayLabel: 'Local coffee sync',
        patch: { location: 'Room B' },
      });
      const syncedCalHold = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_synced_hold',
        ifMatch: '"etag-1"',
        isRecurring: false,
        hasExternalAttendees: true,
        isSyncedCalendar: true,
        displayLabel: 'Synced board meeting',
        patch: { location: 'Boardroom' },
      });

      await harness.engine.flush();

      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === recComplete.id)?.lastErrorCode,
      ).toBe(TASK_QUEUE_ERROR_CODES.RECURRING_COMPLETION_AMBIGUOUS);
      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === capRsvp.id)?.lastErrorCode,
      ).toBe(CALENDAR_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_RESPONSE_IDEMPOTENCY);

      await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SyncIssuesSheet
              visible
              onClose={jest.fn()}
              engine={harness.engine}
              stagingStore={harness.stagingStore}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      // Local held calendar item shows Save without emailing; synced NEVER shows Save without emailing!
      expect(screen.getByTestId(`sync-issue-send-updates-${localCalHold.id}`)).toBeTruthy();
      expect(
        screen.getByTestId(`sync-issue-save-without-emailing-${localCalHold.id}`),
      ).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-send-updates-${syncedCalHold.id}`)).toBeTruthy();
      expect(
        screen.queryByTestId(`sync-issue-save-without-emailing-${syncedCalHold.id}`),
      ).toBeNull();

      // Capability-missing RSVP notice displays server version requirement + Discard.
      expect(screen.getByText(/Needs Outpost server/i)).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-discard-${capRsvp.id}`)).toBeTruthy();

      // Recurring completion conflict shows Complete anyway + Discard.
      expect(screen.getByTestId(`sync-issue-complete-anyway-${recComplete.id}`)).toBeTruthy();
      allowComplete = true;
      await fireEvent.press(screen.getByTestId(`sync-issue-complete-anyway-${recComplete.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === recComplete.id),
        ).toBeUndefined();
      });

      // Discard capability-missing RSVP cleanly.
      await fireEvent.press(screen.getByTestId(`sync-issue-discard-${capRsvp.id}`));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items.find((i) => i.id === capRsvp.id)).toBeUndefined();
      });
    } finally {
      await harness.cleanup();
    }
  });

  it('merges cached event fields for Calendar 404 Save as new, hides Save as new when start is unavailable, and invalidates ["calendar"]', async () => {
    const harness = await createTestHarness();
    try {
      const metrics = mockViewport(1024, 768);
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && url.includes('/api/v1/calendar/events/evt_deleted_')) {
          return jsonResponse(
            { type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' },
            404,
          );
        }
        if (method === 'POST' && url.endsWith('/api/v1/calendar/events')) {
          const body =
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : {};
          const invalidOffsetRe = /(?:Z|[+-]\d{2}:?\d{2})$/i;
          if (
            (typeof body.start === 'string' && invalidOffsetRe.test(body.start)) ||
            (typeof body.end === 'string' && invalidOffsetRe.test(body.end))
          ) {
            return jsonResponse(
              {
                type: 'about:blank',
                title: 'Bad Request',
                status: 400,
                detail: 'enter a valid event date or local time',
              },
              400,
            );
          }
          return jsonResponse(
            { id: 'evt_recreated_1', summary: 'Design review (updated)', etag: '"etag-new-evt"' },
            201,
            { ETag: '"etag-new-evt"' },
          );
        }
        return jsonResponse({ ok: true }, 200);
      });

      const cached404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_deleted_cached',
        ifMatch: '"etag-1"',
        isRecurring: false,
        displayLabel: 'Design review',
        patch: { summary: 'Design review (updated)', location: 'Room 402' },
      });
      const uncached404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_deleted_uncached',
        ifMatch: '"etag-1"',
        isRecurring: false,
        displayLabel: 'Mystery meeting',
        patch: { location: 'Coffee shop' },
      });
      await harness.engine.flush();

      // Pre-populate TanStack Query cache with the original cached event for evt_deleted_cached ONLY.
      const queryClient = new QueryClient({
        defaultOptions: { queries: { gcTime: 0, retry: false } },
      });
      queryClient.setQueryData(['calendar', 'occurrences', '2026-12-20', '2026-12-27', 'UTC'], {
        items: [
          {
            event_id: 'evt_deleted_cached',
            calendar_id: 'cal_work',
            summary: 'Design review',
            start: '2026-12-21T15:00:00Z',
            end: '2026-12-21T16:00:00Z',
            timezone: 'America/Los_Angeles',
            description: 'Original agenda notes',
          },
        ],
      });
      const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={metrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      // Cached event has both start + calendar_id -> Save as new is enabled; uncached event has NO start -> Save as new is hidden!
      await waitFor(() => {
        expect(screen.getByTestId(`sync-issue-save-as-new-${cached404.id}`)).toBeTruthy();
      });
      expect(screen.queryByTestId(`sync-issue-save-as-new-${uncached404.id}`)).toBeNull();
      expect(screen.getByText(/Original event timing isn’t cached/i)).toBeTruthy();

      // Press Save as new -> POST /api/v1/calendar/events includes merged start, end, calendar_id, untouched description, and patched summary/location!
      const beforePosts = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${cached404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === cached404.id),
        ).toBeUndefined();
      });

      const postCalls = harness.requests
        .slice(beforePosts)
        .filter((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
      const createdBody = postCalls[0]?.body as Record<string, unknown>;
      expect(createdBody.calendar_id).toBe('cal_work');
      expect(createdBody.start).toBe('2026-12-21T07:00:00');
      expect(createdBody.end).toBe('2026-12-21T08:00:00');
      expect(createdBody.timezone).toBe('America/Los_Angeles');
      expect(createdBody.summary).toBe('Design review (updated)');
      expect(createdBody.location).toBe('Room 402');
      expect(createdBody.description).toBe('Original agenda notes');
      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendar'] });
      });

      // Uncached 404 item was NOT discarded automatically.
      expect(harness.engine.getSnapshot().items.find((i) => i.id === uncached404.id)).toBeDefined();
      queryClient.clear();
    } finally {
      await harness.cleanup();
    }
  });

  it('recovers Calendar 404 Save as new from durable recoverySnapshot when QueryClient and cache.db have zero rows, and prefers recoverySnapshot over stale cache', async () => {
    const harness = await createTestHarness();
    const { store: emptyCacheStore } = await openCacheDatabase({
      dbPath: path.join(harness.tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const { stores: emptyStores, teardown: teardownEmptyStores } =
      createTestMobileAppStores(emptyCacheStore);
    try {
      const metrics = mockViewport(1024, 768);
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && url.includes('/api/v1/calendar/events/evt_snap_')) {
          return jsonResponse(
            { type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' },
            404,
          );
        }
        if (method === 'POST' && url.endsWith('/api/v1/calendar/events')) {
          const body =
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : {};
          const invalidOffsetRe = /(?:Z|[+-]\d{2}:?\d{2})$/i;
          if (
            (typeof body.start === 'string' && invalidOffsetRe.test(body.start)) ||
            (typeof body.end === 'string' && invalidOffsetRe.test(body.end))
          ) {
            return jsonResponse(
              {
                type: 'about:blank',
                title: 'Bad Request',
                status: 400,
                detail: 'enter a valid event date or local time',
              },
              400,
            );
          }
          return jsonResponse(
            { id: 'evt_recovered_from_snap', summary: 'Recovered', etag: '"etag-snap-new"' },
            201,
            { ETag: '"etag-snap-new"' },
          );
        }
        return jsonResponse({ ok: true }, 200);
      });

      // 1) Offline Move to Calendar with durable recoverySnapshot (post-eviction: 0 rows in QueryClient & cache.db)
      const moved404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_snap_move',
        ifMatch: '"etag-move-1"',
        isRecurring: false,
        displayLabel: 'Move "Board Sync" to Personal',
        patch: { calendar_id: 'cal_personal' },
        recoverySnapshot: {
          calendar_id: 'cal_work',
          summary: 'Board Sync',
          start: '2026-12-23T17:00:00Z',
          end: '2026-12-23T18:00:00Z',
          timezone: 'America/New_York',
          description: 'Quarterly roadmap notes',
          location: 'HQ Room 3B',
          attendees: ['alex@example.com'],
        },
        hasExternalAttendees: false,
        notifyAttendees: false,
      });

      // 2) Durable recoverySnapshot takes precedence over stale cache fields while preserving
      // safe extra cached-only fields (availability, conference_url, url) and omitting
      // stale cached linked_email_id unless the patch itself explicitly sets linked_email_id.
      const staleCacheOverride = await enqueueCalendarEventPatch(
        harness.engine,
        harness.stagingStore,
        {
          serverEventId: 'evt_snap_precedence',
          ifMatch: '"etag-prec-1"',
          isRecurring: false,
          displayLabel: 'Update "Design Critique"',
          patch: { location: 'Studio C' },
          recoverySnapshot: {
            calendar_id: 'cal_design',
            summary: 'Design Critique',
            start: '2026-12-24T11:00:00',
            end: '2026-12-24T12:00:00',
            timezone: 'America/Los_Angeles',
            description: 'Fresh snapshot description',
            location: 'Studio A',
          },
          hasExternalAttendees: false,
          notifyAttendees: false,
        },
      );

      // 3) Timed drag resize (ONLY end + timezone in patch; start must match patch timezone)
      const resized404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_snap_resize',
        ifMatch: '"etag-res-1"',
        isRecurring: false,
        displayLabel: 'Resized "Standup" to 6:00 AM',
        patch: { end: '2026-12-25T06:00:00', timezone: 'America/New_York' },
        recoverySnapshot: {
          calendar_id: 'cal_work',
          summary: 'Standup',
          start: '2026-12-25T09:00:00',
          end: '2026-12-25T10:00:00',
          timezone: 'UTC',
        },
        hasExternalAttendees: false,
        notifyAttendees: false,
      });

      // 4) Title-only edit (neither start nor end in patch)
      const titleOnly404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_snap_title_only',
        ifMatch: '"etag-title-1"',
        isRecurring: false,
        displayLabel: 'Update "Title Only"',
        patch: { summary: 'Renamed Offline' },
        recoverySnapshot: {
          calendar_id: 'cal_work',
          summary: 'Original Title',
          start: '2026-12-26T15:30:00Z',
          end: '2026-12-26T16:30:00Z',
          timezone: 'America/Chicago',
        },
        hasExternalAttendees: false,
        notifyAttendees: false,
      });

      await harness.engine.flush();

      // Pure builder precedence check: patch > recoverySnapshot > cachedEvent, plus cached-only fields
      const precedenceInput = buildDefaultSaveAsNewCalendarEventInput(staleCacheOverride, {
        cachedEvent: {
          calendar_id: 'cal_stale',
          summary: 'Stale Summary',
          start: '2026-12-01T00:00:00Z',
          end: '2026-12-01T01:00:00Z',
          timezone: 'UTC',
          description: 'Stale description',
          location: 'Stale room',
          availability: 'free',
          conference_url: 'https://meet.example.com/design',
          url: 'https://docs.example.com/design',
          linked_email_id: 'msg_design_1',
        },
      });
      expect(precedenceInput?.event).toMatchObject({
        calendar_id: 'cal_design',
        summary: 'Design Critique',
        start: '2026-12-24T11:00:00',
        end: '2026-12-24T12:00:00',
        timezone: 'America/Los_Angeles',
        description: 'Fresh snapshot description',
        location: 'Studio C',
        availability: 'free',
        conference_url: 'https://meet.example.com/design',
        url: 'https://docs.example.com/design',
      });
      expect(precedenceInput?.event.linked_email_id).toBeUndefined();

      // Explicit patch.linked_email_id IS still forwarded when set by the user's offline edit
      const explicitLinkPatchInput = buildDefaultSaveAsNewCalendarEventInput({
        ...staleCacheOverride,
        payload: {
          ...(staleCacheOverride.payload as Record<string, unknown>),
          patch: { location: 'Studio C', linked_email_id: 'msg_explicit_patch' },
        },
      });
      expect(explicitLinkPatchInput?.event.linked_email_id).toBe('msg_explicit_patch');

      // Pure builder checks for timed drag resize (only end in patch) and title-only edit
      const resizeInput = buildDefaultSaveAsNewCalendarEventInput(resized404);
      expect(resizeInput?.event).toMatchObject({
        calendar_id: 'cal_work',
        summary: 'Standup',
        start: '2026-12-25T04:00:00',
        end: '2026-12-25T06:00:00',
        timezone: 'America/New_York',
      });
      const titleOnlyInput = buildDefaultSaveAsNewCalendarEventInput(titleOnly404);
      expect(titleOnlyInput?.event).toMatchObject({
        calendar_id: 'cal_work',
        summary: 'Renamed Offline',
        start: '2026-12-26T09:30:00',
        end: '2026-12-26T10:30:00',
        timezone: 'America/Chicago',
      });

      // Empty QueryClient (except a cached row for evt_snap_precedence with stale core fields + extra cached-only fields) + empty cache.db
      const queryClient = new QueryClient({
        defaultOptions: { queries: { gcTime: Infinity, retry: false } },
      });
      queryClient.setQueryData(['calendar', 'occurrences', '2026-12-20', '2026-12-27', 'UTC'], {
        items: [
          {
            event_id: 'evt_snap_precedence',
            calendar_id: 'cal_stale',
            summary: 'Stale Summary',
            start: '2026-12-01T00:00:00Z',
            end: '2026-12-01T01:00:00Z',
            description: 'Stale description',
            availability: 'free',
            conference_url: 'https://meet.example.com/design',
            url: 'https://docs.example.com/design',
            linked_email_id: 'msg_design_1',
          },
        ],
      });

      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={metrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
                calendarStore={emptyStores.calendar}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      // Post-eviction Move to Calendar 404 has Save as new enabled with ZERO rows in QueryClient & cache.db!
      await waitFor(() => {
        expect(screen.getByTestId(`sync-issue-save-as-new-${moved404.id}`)).toBeTruthy();
        expect(screen.getByTestId(`sync-issue-save-as-new-${staleCacheOverride.id}`)).toBeTruthy();
        expect(screen.getByTestId(`sync-issue-save-as-new-${resized404.id}`)).toBeTruthy();
        expect(screen.getByTestId(`sync-issue-save-as-new-${titleOnly404.id}`)).toBeTruthy();
      });

      const beforePosts = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${moved404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === moved404.id),
        ).toBeUndefined();
      });

      const movePost = harness.requests
        .slice(beforePosts)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(movePost?.body).toMatchObject({
        calendar_id: 'cal_personal',
        summary: 'Board Sync',
        start: '2026-12-23T12:00:00',
        end: '2026-12-23T13:00:00',
        timezone: 'America/New_York',
        description: 'Quarterly roadmap notes',
        location: 'HQ Room 3B',
        attendees: ['alex@example.com'],
      });

      // Verify Save as new for staleCacheOverride uses recoverySnapshot over stale fields AND keeps cached-only fields!
      const beforeSecondPost = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${staleCacheOverride.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === staleCacheOverride.id),
        ).toBeUndefined();
      });

      const secondPost = harness.requests
        .slice(beforeSecondPost)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(secondPost?.body).toMatchObject({
        calendar_id: 'cal_design',
        summary: 'Design Critique',
        start: '2026-12-24T11:00:00',
        end: '2026-12-24T12:00:00',
        timezone: 'America/Los_Angeles',
        description: 'Fresh snapshot description',
        location: 'Studio C',
        availability: 'free',
        conference_url: 'https://meet.example.com/design',
        url: 'https://docs.example.com/design',
      });
      expect((secondPost?.body as Record<string, unknown>)?.linked_email_id).toBeUndefined();

      // Verify timed drag resize & title-only edit Save as new POST valid wall times (accepted by strict mock)
      const beforeResizePost = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${resized404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === resized404.id),
        ).toBeUndefined();
      });
      const resizePost = harness.requests
        .slice(beforeResizePost)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(resizePost?.body).toMatchObject({
        calendar_id: 'cal_work',
        summary: 'Standup',
        start: '2026-12-25T04:00:00',
        end: '2026-12-25T06:00:00',
        timezone: 'America/New_York',
      });

      const beforeTitlePost = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${titleOnly404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === titleOnly404.id),
        ).toBeUndefined();
      });
      const titlePost = harness.requests
        .slice(beforeTitlePost)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(titlePost?.body).toMatchObject({
        calendar_id: 'cal_work',
        summary: 'Renamed Offline',
        start: '2026-12-26T09:30:00',
        end: '2026-12-26T10:30:00',
        timezone: 'America/Chicago',
      });

      queryClient.clear();
    } finally {
      await teardownEmptyStores();
      await emptyCacheStore.close();
      await harness.cleanup();
    }
  });

  it('requires inline two-step confirmation for irreversible Discard on mail/generic items and shows accurate snooze-passed copy', async () => {
    const harness = await createTestHarness();
    try {
      const metrics = mockViewport(390, 844);

      await harness.durableStore.enqueuePendingChange({
        id: 'chg_mail_snooze_passed',
        itemKey: 'mail:msg_1',
        entityType: 'mail_message',
        entityId: 'msg_1',
        action: MAIL_PENDING_ACTIONS.SNOOZE,
        payload: { messageIds: ['msg_1'], wakeAt: '2026-12-19T08:00:00Z' },
        idempotencyKey: '22222222-2222-4222-8222-222222222222',
        status: 'waiting_user',
        displayLabel: 'Snooze "Flight receipt"',
      });
      await harness.durableStore.updatePendingChange('chg_mail_snooze_passed', {
        status: 'waiting_user',
        lastErrorCode: MAIL_QUEUE_ERROR_CODES.SNOOZE_TIME_PASSED,
        lastError: 'Wake time already passed.',
      });
      await harness.engine.refreshSnapshot();

      await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SyncIssuesSheet
              visible
              onClose={jest.fn()}
              engine={harness.engine}
              stagingStore={harness.stagingStore}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      // Accurate snooze-passed copy & no pointless Retry button.
      expect(
        screen.getByText(/Snooze time already passed — discard here and re-snooze from Mail/i),
      ).toBeTruthy();
      expect(screen.queryByTestId('sync-issue-retry-chg_mail_snooze_passed')).toBeNull();

      // First tap on Discard does NOT discard yet; reveals Confirm discard + Cancel.
      await fireEvent.press(screen.getByTestId('sync-issue-discard-chg_mail_snooze_passed'));
      expect(screen.getByTestId('sync-issue-confirm-discard-chg_mail_snooze_passed')).toBeTruthy();
      expect(screen.getByTestId('sync-issue-cancel-discard-chg_mail_snooze_passed')).toBeTruthy();
      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === 'chg_mail_snooze_passed'),
      ).toBeDefined();

      // Cancel exits confirmation without discarding.
      await fireEvent.press(screen.getByTestId('sync-issue-cancel-discard-chg_mail_snooze_passed'));
      expect(screen.queryByTestId('sync-issue-confirm-discard-chg_mail_snooze_passed')).toBeNull();
      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === 'chg_mail_snooze_passed'),
      ).toBeDefined();

      // Discard -> Confirm discard removes the item cleanly.
      await fireEvent.press(screen.getByTestId('sync-issue-discard-chg_mail_snooze_passed'));
      await fireEvent.press(
        screen.getByTestId('sync-issue-confirm-discard-chg_mail_snooze_passed'),
      );
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === 'chg_mail_snooze_passed'),
        ).toBeUndefined();
      });
    } finally {
      await harness.cleanup();
    }
  });

  it.each<{ mode: ResolvedColorMode }>([{ mode: 'light' }, { mode: 'dark' }])(
    'renders Flat Architectural tablet sheet and Phone look for SyncIssuesSheet ($mode)',
    async ({ mode }) => {
      const harness = await createTestHarness();
      try {
        harness.setFetchHandler(async () =>
          jsonResponse(
            { type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' },
            404,
          ),
        );
        const item = await enqueueTaskScalarPatch(harness.engine, harness.stagingStore, {
          serverTaskId: 'tsk_style_404',
          ifMatch: '"etag-1"',
          displayLabel: 'Update "Style check"',
          patch: { title: 'Style check' },
        });
        await harness.engine.flush();

        const tokens = getPaletteTokens('graphite', mode).colors;
        const tabletMetrics = mockViewport(1024, 768);

        const tabletView = await render(
          <SafeAreaProvider initialMetrics={tabletMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
              />
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        const tabletSheet = screen.getByTestId('sync-issues-tablet-sheet');
        const tabletSheetStyle = StyleSheet.flatten(tabletSheet.props.style);
        const itemRow = screen.getByTestId(`sync-issue-item-${item.id}`);
        const itemRowStyle = StyleSheet.flatten(itemRow.props.style);

        expect(tabletSheetStyle.borderRadius).toBe(0);
        expect(tabletSheetStyle.backgroundColor).toBe(tokens.bgCanvas);
        expect(tabletSheetStyle.borderColor).toBe(tokens.borderStrong);
        expect(tabletSheetStyle.height).toBe(460);
        expect(itemRowStyle.backgroundColor).toBe(tokens.bgCanvas);
        expect(itemRowStyle.borderRadius).toBe(0);
        expect(itemRowStyle.borderBottomWidth).toBe(1);
        await tabletView.unmount();

        const phoneMetrics = mockViewport(390, 844);
        const phoneView = await render(
          <SafeAreaProvider initialMetrics={phoneMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
              />
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        const phoneSheet = screen.getByTestId('sync-issues-phone-sheet');
        const phoneSheetStyle = StyleSheet.flatten(phoneSheet.props.style);
        const phoneItemRow = screen.getByTestId(`sync-issue-item-${item.id}`);
        const phoneItemStyle = StyleSheet.flatten(phoneItemRow.props.style);
        expect(phoneSheetStyle.borderTopLeftRadius).toBe(16);
        expect(phoneSheetStyle.borderTopRightRadius).toBe(16);
        expect(phoneSheetStyle.backgroundColor).toBe(tokens.bgCanvas);
        expect(phoneSheetStyle.height).toBe(460);
        expect(phoneItemStyle.borderRadius).toBe(0);
        expect(phoneItemStyle.backgroundColor).toBe(tokens.bgCanvas);
        await phoneView.unmount();
      } finally {
        await harness.cleanup();
      }
    },
  );

  it('surfaces Drive 412 conflicts with timestamps, device attribution, Open to compare, and Keep mine / Keep the server’s / Keep both (#1287)', async () => {
    const harness = await createTestHarness();
    const driveStagingStore = createDurableDriveStagingStore({
      durableStore: harness.durableStore,
    });
    registerDriveReplayRules(harness.registry, {
      durableStore: harness.durableStore,
      driveStagingStore,
      getLocalDeviceName: () => 'Pixel 9',
    });

    try {
      const uploadCalls: {
        name: string | null;
        collision: string | null;
        ifMatch: string | null;
      }[] = [];
      harness.setFetchHandler(async (url, init) => {
        const parsed = new URL(url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers = new Headers(init?.headers);
        if (parsed.pathname === '/api/v1/drive/items/itm_report' && method === 'GET') {
          return jsonResponse({
            id: 'itm_report',
            kind: 'file',
            name: 'Report.md',
            parent_id: 'fld_work',
            path: 'Work/Report.md',
            mime_type: 'text/markdown',
            size_bytes: 28,
            write_etag: '"w-srv-5"',
            content_sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            modified_at: '2026-12-23T09:10:00.000Z',
            last_modified_device_name: 'MacBook Pro',
            last_modified_source: 'drive',
          });
        }
        if (parsed.pathname === '/api/v1/drive/items/itm_report/download' && method === 'GET') {
          return new Response('Server version from MacBook', { status: 200 });
        }
        if (parsed.pathname === '/api/v1/drive/items/upload' && method === 'POST') {
          const ifMatch = headers.get('if-match');
          uploadCalls.push({
            name: parsed.searchParams.get('name'),
            collision: parsed.searchParams.get('collision'),
            ifMatch,
          });
          if (ifMatch === '"w-base-1"') {
            return jsonResponse({ code: 'version_conflict', detail: 'Changed remotely' }, 412);
          }
          return jsonResponse(
            {
              id: 'itm_report_saved',
              kind: 'file',
              name: parsed.searchParams.get('name'),
              write_etag: '"w-srv-6"',
            },
            200,
          );
        }
        return jsonResponse({ title: 'Unexpected' }, 500);
      });

      const edit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_report',
          name: 'Report.md',
          parentId: 'fld_work',
          mimeType: 'text/markdown',
          textContent: 'Local draft on Pixel',
          baseWriteEtag: '"w-base-1"',
          localModifiedAt: '2026-12-23T09:15:00.000Z',
          localDeviceName: 'Pixel 9',
        },
        driveStagingStore,
      );
      await harness.engine.flush();

      const metrics = mockViewport(390, 844);
      const queryClient = new QueryClient();
      const view = await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
                driveStagingStore={driveStagingStore}
                durableStore={harness.durableStore}
                localDeviceName="Pixel 9"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      // Attribution card shows both versions' device names and timestamps.
      const attribution = await screen.findByTestId(`sync-issue-drive-attribution-${edit.id}`);
      expect(attribution).toHaveTextContent(/Pixel 9/);
      expect(attribution).toHaveTextContent(/MacBook Pro \(Outpost Drive\)/);
      expect(attribution).toHaveTextContent(/Dec 23, 2026/);

      // Open to compare renders shared ConflictCompareSheet with both versions' text.
      await fireEvent.press(screen.getByTestId(`sync-issue-drive-compare-${edit.id}`));
      const compareSheet = await screen.findByTestId('sync-issues-drive-compare-sheet');
      expect(compareSheet).toBeTruthy();
      expect(screen.getByTestId('sync-issues-drive-compare-sheet-remote')).toHaveTextContent(
        /Server version from MacBook/,
      );
      expect(screen.getByTestId('sync-issues-drive-compare-sheet-local')).toHaveTextContent(
        /Local draft on Pixel/,
      );

      // Choosing Keep both inside compare sheet creates conflict copy & clears the issue!
      await fireEvent.press(screen.getByTestId('sync-issues-drive-compare-sheet-save-copy'));
      await waitFor(() => {
        expect(screen.queryByTestId(`sync-issue-item-${edit.id}`)).toBeNull();
      });
      await act(async () => {
        await harness.engine.flush();
      });
      expect(
        uploadCalls.some(
          (c) =>
            c.name === 'Report (Conflict from Pixel 9 2026-12-23).md' &&
            // Keep both uploads conflict copies with create_only (no collision=keep_both)
            // and steps through (2)-(100) client-side on 409 already_exists (ADR-0039 / Spec #1597).
            c.collision === null,
        ),
      ).toBe(true);

      // Stage a second conflict and verify inline Keep mine and Keep the server's buttons.
      let edit2Id = '';
      await act(async () => {
        const edit2 = await enqueueDriveFileEdit(
          harness.engine,
          harness.durableStore,
          {
            itemId: 'itm_report',
            name: 'Report.md',
            parentId: 'fld_work',
            mimeType: 'text/markdown',
            textContent: 'Second local edit',
            baseWriteEtag: '"w-base-1"',
            localModifiedAt: '2026-12-23T09:20:00.000Z',
            localDeviceName: 'Pixel 9',
          },
          driveStagingStore,
        );
        edit2Id = edit2.id;
        await harness.engine.flush();
      });
      await screen.findByTestId(`sync-issue-drive-keep-mine-${edit2Id}`);
      await fireEvent.press(screen.getByTestId(`sync-issue-drive-keep-mine-${edit2Id}`));
      await waitFor(() => {
        expect(screen.queryByTestId(`sync-issue-item-${edit2Id}`)).toBeNull();
      });
      await act(async () => {
        await harness.engine.flush();
      });
      expect(
        uploadCalls.some(
          (c) => c.name === 'Report.md' && c.collision === 'replace' && c.ifMatch === '"w-srv-5"',
        ),
      ).toBe(true);

      let edit3Id = '';
      await act(async () => {
        const edit3 = await enqueueDriveFileEdit(
          harness.engine,
          harness.durableStore,
          {
            itemId: 'itm_report',
            name: 'Report.md',
            parentId: 'fld_work',
            mimeType: 'text/markdown',
            textContent: 'Third local edit to drop',
            baseWriteEtag: '"w-base-1"',
            localModifiedAt: '2026-12-23T09:25:00.000Z',
            localDeviceName: 'Pixel 9',
          },
          driveStagingStore,
        );
        edit3Id = edit3.id;
        await harness.engine.flush();
      });
      await screen.findByTestId(`sync-issue-drive-keep-server-${edit3Id}`);
      await fireEvent.press(screen.getByTestId(`sync-issue-drive-keep-server-${edit3Id}`));
      await waitFor(() => {
        expect(screen.queryByTestId(`sync-issue-item-${edit3Id}`)).toBeNull();
      });
      expect(await driveStagingStore.listConflicts()).toHaveLength(0);

      await view.unmount();
      queryClient.clear();
    } finally {
      await harness.cleanup();
    }
  });

  it('passes workspace stores.drive into resolveDriveConflictKeepBoth so Keep-both conflict copies inherit cached ancestor dependencies (#1750)', async () => {
    const harness = await createTestHarness();
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: ':memory:',
      driver: createNodeSqliteDriver(),
    });
    const teardowns = new Set<SessionTeardownCallback>();
    const dummyApi = {
      GET: async () => {
        throw new Error('Not expected');
      },
    } as unknown as OutpostApiClient;
    const stores = createMobileAppStores({
      scope: { instanceUrl: 'https://outpost.example.test', familyId: 'fam_si', userId: 'usr_1' },
      storage: { cache: cacheStore },
      apiClient: dummyApi,
      backgroundApiClient: dummyApi,
      getCapabilities: () => [MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS],
      httpTransport: {
        instanceUrl: 'https://outpost.example.test',
        getAccessToken: () => 'tok',
        fetchImpl: globalThis.fetch,
        protocolRevision: 1,
      },
      createDiskFullGuard: (opts) => createDiskFullGuard(opts),
      getPreferences: async () => DEFAULT_APP_PREFERENCES,
      registerSessionTeardown: (fn) => {
        teardowns.add(fn);
        return () => {
          teardowns.delete(fn);
        };
      },
    });
    const driveStagingStore = createDurableDriveStagingStore({
      durableStore: harness.durableStore,
    });
    registerDriveReplayRules(harness.registry, {
      durableStore: harness.durableStore,
      driveStagingStore,
      cacheStore,
      driveStore: stores.drive,
      getLocalDeviceName: () => 'Pixel 9',
    });

    try {
      await stores.drive.upsertCachedItems([
        {
          id: 'fld_root',
          kind: 'folder',
          name: 'Root',
          path: 'Root',
          hidden: false,
          starred: false,
          size_bytes: 0,
        },
        {
          id: 'fld_work',
          kind: 'folder',
          name: 'Work',
          parent_id: 'fld_root',
          path: 'Root/Work',
          hidden: false,
          starred: false,
          size_bytes: 0,
        },
      ]);

      harness.setFetchHandler(async (url, init) => {
        const parsed = new URL(url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (parsed.pathname === '/api/v1/drive/items/itm_report' && method === 'GET') {
          return jsonResponse({
            id: 'itm_report',
            kind: 'file',
            name: 'Report.md',
            parent_id: 'fld_work',
            path: 'Root/Work/Report.md',
            mime_type: 'text/markdown',
            size_bytes: 20,
            write_etag: '"w-srv-5"',
            modified_at: '2026-12-23T09:10:00.000Z',
          });
        }
        if (parsed.pathname === '/api/v1/drive/items/itm_report/download' && method === 'GET') {
          return new Response('Server version', { status: 200 });
        }
        if (parsed.pathname === '/api/v1/drive/items/upload' && method === 'POST') {
          return jsonResponse({ code: 'version_conflict', detail: 'Changed remotely' }, 412);
        }
        return jsonResponse({ title: 'Unexpected' }, 500);
      });

      const edit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_report',
          name: 'Report.md',
          parentId: 'fld_work',
          mimeType: 'text/markdown',
          textContent: 'Local draft',
          baseWriteEtag: '"w-base-1"',
          localModifiedAt: '2026-12-23T09:15:00.000Z',
          localDeviceName: 'Pixel 9',
        },
        driveStagingStore,
        stores.drive,
      );
      await harness.engine.flush();

      // Queue an offline rename on fld_root AFTER the edit conflicted.
      const rootRename = await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'fld_root',
          kind: 'folder',
          name: 'Root Renamed',
          previousName: 'Root',
          parentId: null,
          expectedWriteEtag: '"w-root-1"',
          capabilities: [MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS],
        },
        harness.durableStore,
        driveStagingStore,
        stores.drive,
      );

      const runtime = createStaticWorkspaceRuntime({
        activeWorkspace: {
          stores,
          queueEngine: harness.engine,
          driveStagingStore,
        },
      });
      const metrics = mockViewport(390, 844);
      const queryClient = new QueryClient();
      const view = await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <WorkspaceRuntimeProvider runtime={runtime}>
                <SyncIssuesSheet
                  visible
                  onClose={jest.fn()}
                  engine={harness.engine}
                  stagingStore={harness.stagingStore}
                  driveStagingStore={driveStagingStore}
                  durableStore={harness.durableStore}
                  localDeviceName="Pixel 9"
                />
              </WorkspaceRuntimeProvider>
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      await fireEvent.press(await screen.findByTestId(`sync-issue-drive-compare-${edit.id}`));
      await fireEvent.press(await screen.findByTestId('sync-issues-drive-compare-sheet-save-copy'));
      await waitFor(() => {
        expect(screen.queryByTestId(`sync-issue-item-${edit.id}`)).toBeNull();
      });

      const keepBothRow = harness.engine
        .getSnapshot()
        .items.find((row) => row.action === DRIVE_PENDING_ACTIONS.FILE_CREATE);
      expect(keepBothRow).toBeTruthy();
      expect(keepBothRow!.dependsOnIds).toContain(rootRename.id);

      await view.unmount();
      queryClient.clear();
    } finally {
      for (const fn of teardowns) {
        await Promise.resolve(fn());
      }
      await cacheStore.close();
      await harness.cleanup();
    }
  });

  it('resolves pre-upgrade Calendar 404 edits through stores.calendar.readEventDetail (preferring full detail over search index, honoring recoverySnapshot and QueryClient priority, and degrading cleanly when stores === null)', async () => {
    const harness = await createTestHarness();
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(harness.tempDir, 'stores-calendar-cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const { stores, teardown } = createTestMobileAppStores(cacheStore);
    const readEventDetailSpy = jest.fn(stores.calendar.readEventDetail);
    const spiedStores = {
      ...stores,
      calendar: {
        ...stores.calendar,
        readEventDetail: readEventDetailSpy,
      },
    };
    try {
      const metrics = mockViewport(1024, 768);
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && url.includes('/api/v1/calendar/events/evt_store_')) {
          return jsonResponse(
            { type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' },
            404,
          );
        }
        if (method === 'POST' && url.endsWith('/api/v1/calendar/events')) {
          const body =
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : {};
          const invalidOffsetRe = /(?:Z|[+-]\d{2}:?\d{2})$/i;
          if (
            (typeof body.start === 'string' && invalidOffsetRe.test(body.start)) ||
            (typeof body.end === 'string' && invalidOffsetRe.test(body.end))
          ) {
            return jsonResponse(
              {
                type: 'about:blank',
                title: 'Bad Request',
                status: 400,
                detail: 'enter a valid event date or local time',
              },
              400,
            );
          }
          return jsonResponse(
            { id: 'evt_store_recreated', summary: String(body.summary ?? ''), etag: '"etag-new"' },
            201,
            { ETag: '"etag-new"' },
          );
        }
        return jsonResponse({ ok: true }, 200);
      });

      // 1) Full cached CalendarEventDocument in stores.calendar (preferred over search index)
      await stores.calendar.upsertCachedEventDocuments([
        {
          id: 'evt_store_full',
          calendar_id: 'cal_work',
          summary: 'Architecture sync',
          start: '2026-12-22T18:00:00Z',
          end: '2026-12-22T19:00:00Z',
          wall_start: '2026-12-22T10:00:00',
          wall_end: '2026-12-22T11:00:00',
          timezone: 'America/Los_Angeles',
          description: 'Full cached agenda',
          location: 'Room 101',
          availability: 'free',
          editable_start: true,
          recurring: false,
          etag: '"etag-full"',
          icalendar: '',
          alarm_offsets: null,
          other_alarms: 0,
          attendees: ['maya@example.com'],
          can_counter: false,
          conference_url: 'https://meet.example.com/arch',
          url: 'https://wiki.example.com/arch',
          linked_email: {
            message_id: 'msg-gone',
            status: 'live',
            subject: 'Architecture sync invite (may be deleted on server)',
          },
        },
        {
          id: 'evt_store_snap_merge',
          calendar_id: 'cal_stale_store',
          summary: 'Stale store summary',
          start: '2026-12-01T10:00:00Z',
          end: '2026-12-01T11:00:00Z',
          wall_start: '2026-12-01T10:00:00',
          wall_end: '2026-12-01T11:00:00',
          timezone: 'UTC',
          description: 'Stale store description',
          availability: 'free',
          editable_start: true,
          recurring: false,
          etag: '"etag-snap-store"',
          icalendar: '',
          alarm_offsets: null,
          other_alarms: 0,
          attendees: null,
          can_counter: false,
          conference_url: 'https://meet.example.com/snap-merge',
          url: 'https://docs.example.com/snap-merge',
          linked_email: {
            message_id: 'msg_snap_merge',
            status: 'in_trash',
            subject: 'Trashed email',
          },
        },
        {
          id: 'evt_store_query_partial',
          calendar_id: 'cal_from_store',
          summary: 'From store',
          start: '2026-12-28T16:00:00Z',
          end: '2026-12-28T17:00:00Z',
          wall_start: '2026-12-28T08:00:00',
          wall_end: '2026-12-28T09:00:00',
          timezone: 'America/Los_Angeles',
          description: 'Full store description',
          location: 'Building B, Room 9',
          availability: 'free',
          editable_start: true,
          recurring: false,
          etag: '"etag-q-store"',
          icalendar: '',
          alarm_offsets: null,
          other_alarms: 0,
          attendees: null,
          can_counter: false,
          conference_url: 'https://meet.example.com/partial',
          url: 'https://docs.example.com/partial',
        },
        {
          id: 'evt_store_query_rescheduled',
          calendar_id: 'cal_from_store_old',
          summary: 'From store (stale time)',
          start: '2026-12-28T10:00:00Z',
          end: '2026-12-28T11:00:00Z',
          wall_start: '2026-12-28T10:00:00',
          wall_end: '2026-12-28T11:00:00',
          timezone: 'UTC',
          description: 'Carried from store',
          availability: 'free',
          editable_start: true,
          recurring: false,
          etag: '"etag-q-resched"',
          icalendar: '',
          alarm_offsets: null,
          other_alarms: 0,
          attendees: null,
          can_counter: false,
          conference_url: 'https://meet.example.com/resched',
        },
      ]);

      // 2) Search-index-only hit in stores.calendar (no full cached event detail)
      await stores.calendar.ingestSearchHits(
        [
          {
            eventId: 'evt_store_search_only',
            calendarId: 'cal_personal',
            summary: 'Dentist appointment',
            start: '2026-12-23T14:00:00Z',
            end: '2026-12-23T15:00:00Z',
            location: 'Downtown Dental',
            description: 'Bring insurance card',
          },
        ],
        { fenceToken: stores.calendar.captureFenceToken() },
      );

      // Enqueue pre-upgrade patches (no recoverySnapshot) + one recoverySnapshot patch
      const fullDetail404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_store_full',
        ifMatch: '"etag-full"',
        isRecurring: false,
        displayLabel: 'Update "Architecture sync"',
        patch: { location: 'Room 202' },
        hasExternalAttendees: false,
        notifyAttendees: false,
      });
      const searchOnly404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_store_search_only',
        ifMatch: '"etag-search"',
        isRecurring: false,
        displayLabel: 'Update "Dentist appointment"',
        patch: { summary: 'Dentist appointment (confirmed)' },
      });
      const snapMerge404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_store_snap_merge',
        ifMatch: '"etag-snap-store"',
        isRecurring: false,
        displayLabel: 'Update "Snapshot priority"',
        patch: { location: 'Studio Z' },
        recoverySnapshot: {
          calendar_id: 'cal_snapshot',
          summary: 'Snapshot title',
          start: '2026-12-24T09:00:00',
          end: '2026-12-24T10:00:00',
          timezone: 'America/New_York',
          description: 'Durable snapshot description',
        },
      });
      const queryPartial404 = await enqueueCalendarEventPatch(
        harness.engine,
        harness.stagingStore,
        {
          serverEventId: 'evt_store_query_partial',
          ifMatch: '"etag-q-store"',
          isRecurring: false,
          displayLabel: 'Update "Partial QueryClient merge"',
          patch: { summary: 'Partial QueryClient merge (patched)' },
        },
      );
      const queryResched404 = await enqueueCalendarEventPatch(
        harness.engine,
        harness.stagingStore,
        {
          serverEventId: 'evt_store_query_rescheduled',
          ifMatch: '"etag-q-resched"',
          isRecurring: false,
          displayLabel: 'Update "Rescheduled QueryClient priority"',
          patch: { location: 'Desk 4' },
        },
      );
      await harness.engine.flush();

      const queryClient = new QueryClient({
        defaultOptions: { queries: { gcTime: Infinity, retry: false } },
      });
      queryClient.setQueryData(['calendar', 'occurrences', '2026-12-27', '2026-12-29', 'UTC'], {
        items: [
          {
            // Partial occurrence list entry: has calendar_id/summary/start/end, omits
            // description/location/availability/conference_url/url/timezone/wall_start/wall_end.
            event_id: 'evt_store_query_partial',
            calendar_id: 'cal_from_query_client',
            summary: 'From QueryClient',
            start: '2026-12-28T16:00:00Z',
            end: '2026-12-28T17:00:00Z',
          },
          {
            // Newer rescheduled time in QueryClient (differs from stale store wall_start)
            event_id: 'evt_store_query_rescheduled',
            calendar_id: 'cal_from_query_resched',
            summary: 'Rescheduled in QueryClient',
            start: '2026-12-28T16:00:00Z',
            end: '2026-12-28T17:00:00Z',
            timezone: 'UTC',
          },
        ],
      });

      const runtime = createStaticWorkspaceRuntime({
        queryClient,
        activeWorkspace: {
          stores: spiedStores,
        },
      });

      const view = await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={queryClient}>
            <SafeAreaProvider initialMetrics={metrics}>
              <ThemeProvider initialPaletteId="graphite" initialMode="light">
                <SyncIssuesSheet
                  visible
                  onClose={jest.fn()}
                  engine={harness.engine}
                  stagingStore={harness.stagingStore}
                />
              </ThemeProvider>
            </SafeAreaProvider>
          </QueryClientProvider>
        </WorkspaceRuntimeProvider>,
      );

      // All five items become recoverable via Save as new
      await waitFor(() => {
        expect(screen.getByTestId(`sync-issue-save-as-new-${fullDetail404.id}`)).toBeTruthy();
        expect(screen.getByTestId(`sync-issue-save-as-new-${searchOnly404.id}`)).toBeTruthy();
        expect(screen.getByTestId(`sync-issue-save-as-new-${snapMerge404.id}`)).toBeTruthy();
        expect(screen.getByTestId(`sync-issue-save-as-new-${queryPartial404.id}`)).toBeTruthy();
        expect(screen.getByTestId(`sync-issue-save-as-new-${queryResched404.id}`)).toBeTruthy();
      });

      // Verify stores.calendar.readEventDetail was called with the required options
      // including for partial QueryClient occurrence entries so missing detail fields merge in.
      expect(readEventDetailSpy).toHaveBeenCalledWith('evt_store_full', {
        allowMasterFallback: true,
        fallbackToSearchIndex: true,
      });
      expect(readEventDetailSpy).toHaveBeenCalledWith('evt_store_search_only', {
        allowMasterFallback: true,
        fallbackToSearchIndex: true,
      });
      expect(readEventDetailSpy).toHaveBeenCalledWith('evt_store_query_partial', {
        allowMasterFallback: true,
        fallbackToSearchIndex: true,
      });

      // 1) Full detail Save as new merges availability, conference_url, url, attendees, description
      //    and does NOT send cached linked_email_id when patch did not set it (prevents stale link 404).
      const beforeFull = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${fullDetail404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === fullDetail404.id),
        ).toBeUndefined();
      });
      const fullPost = harness.requests
        .slice(beforeFull)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(fullPost?.body).toMatchObject({
        calendar_id: 'cal_work',
        summary: 'Architecture sync',
        start: '2026-12-22T10:00:00',
        end: '2026-12-22T11:00:00',
        timezone: 'America/Los_Angeles',
        description: 'Full cached agenda',
        location: 'Room 202',
        availability: 'free',
        attendees: ['maya@example.com'],
        conference_url: 'https://meet.example.com/arch',
        url: 'https://wiki.example.com/arch',
      });
      expect((fullPost?.body as Record<string, unknown>)?.linked_email_id).toBeUndefined();

      // 2) Search-index-only fallback recovers pre-upgrade edit
      const beforeSearch = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${searchOnly404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === searchOnly404.id),
        ).toBeUndefined();
      });
      const searchPost = harness.requests
        .slice(beforeSearch)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(searchPost?.body).toMatchObject({
        calendar_id: 'cal_personal',
        summary: 'Dentist appointment (confirmed)',
        start: '2026-12-23T14:00:00',
        end: '2026-12-23T15:00:00',
        location: 'Downtown Dental',
        description: 'Bring insurance card',
      });

      // 3) Durable recoverySnapshot wins on core fields while merging cached-only fields
      //    from stores.calendar and omitting cached linked_email_id.
      const beforeSnap = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${snapMerge404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === snapMerge404.id),
        ).toBeUndefined();
      });
      const snapPost = harness.requests
        .slice(beforeSnap)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(snapPost?.body).toMatchObject({
        calendar_id: 'cal_snapshot',
        summary: 'Snapshot title',
        start: '2026-12-24T09:00:00',
        end: '2026-12-24T10:00:00',
        timezone: 'America/New_York',
        description: 'Durable snapshot description',
        location: 'Studio Z',
        availability: 'free',
        conference_url: 'https://meet.example.com/snap-merge',
        url: 'https://docs.example.com/snap-merge',
      });
      expect((snapPost?.body as Record<string, unknown>)?.linked_email_id).toBeUndefined();

      // 4) Partial QueryClient occurrence entry wins on its fields (calendar_id) while
      //    stores.calendar fills in missing detail fields (description, location, availability,
      //    conference_url, url, timezone, wall_start, wall_end).
      const beforePartial = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${queryPartial404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === queryPartial404.id),
        ).toBeUndefined();
      });
      const partialPost = harness.requests
        .slice(beforePartial)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(partialPost?.body).toMatchObject({
        calendar_id: 'cal_from_query_client',
        summary: 'Partial QueryClient merge (patched)',
        start: '2026-12-28T08:00:00',
        end: '2026-12-28T09:00:00',
        timezone: 'America/Los_Angeles',
        description: 'Full store description',
        location: 'Building B, Room 9',
        availability: 'free',
        conference_url: 'https://meet.example.com/partial',
        url: 'https://docs.example.com/partial',
      });

      // 5) Rescheduled QueryClient occurrence keeps its newer timing without being overwritten
      //    by stale store wall_start, while still inheriting missing detail fields from stores.calendar.
      const beforeResched = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${queryResched404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === queryResched404.id),
        ).toBeUndefined();
      });
      const reschedPost = harness.requests
        .slice(beforeResched)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(reschedPost?.body).toMatchObject({
        calendar_id: 'cal_from_query_resched',
        summary: 'Rescheduled in QueryClient',
        start: '2026-12-28T16:00:00',
        end: '2026-12-28T17:00:00',
        timezone: 'UTC',
        description: 'Carried from store',
        location: 'Desk 4',
        availability: 'free',
        conference_url: 'https://meet.example.com/resched',
      });

      await view.unmount();

      // 6) stores === null (hydrating / storage_error): skips store lookup cleanly;
      //    pre-upgrade item degrades to Discard-only while recoverySnapshot still saves as new!
      const preUpgradeNoStores = await enqueueCalendarEventPatch(
        harness.engine,
        harness.stagingStore,
        {
          serverEventId: 'evt_store_full',
          ifMatch: '"etag-full"',
          isRecurring: false,
          displayLabel: 'Update "No-stores pre-upgrade"',
          patch: { location: 'Offline cafe' },
        },
      );
      const snapNoStores = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_store_snap_only',
        ifMatch: '"etag-snap-only"',
        isRecurring: false,
        displayLabel: 'Update "No-stores snapshot"',
        patch: { location: 'Lobby' },
        recoverySnapshot: {
          calendar_id: 'cal_work',
          summary: 'No-stores snapshot',
          start: '2026-12-29T10:00:00',
          end: '2026-12-29T11:00:00',
          timezone: 'UTC',
        },
      });
      await harness.engine.flush();

      const emptyQueryClient = new QueryClient({
        defaultOptions: { queries: { gcTime: 0, retry: false } },
      });
      const hydratingRuntime = createStaticWorkspaceRuntime({
        signedInSession: {
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'oaf_sync_issues_ui',
            userId: null,
          },
        },
        queryClient: emptyQueryClient,
      });

      const noStoresView = await render(
        <WorkspaceRuntimeProvider runtime={hydratingRuntime}>
          <QueryClientProvider client={emptyQueryClient}>
            <SafeAreaProvider initialMetrics={metrics}>
              <ThemeProvider initialPaletteId="graphite" initialMode="light">
                <SyncIssuesSheet
                  visible
                  onClose={jest.fn()}
                  engine={harness.engine}
                  stagingStore={harness.stagingStore}
                />
              </ThemeProvider>
            </SafeAreaProvider>
          </QueryClientProvider>
        </WorkspaceRuntimeProvider>,
      );

      expect(screen.queryByTestId(`sync-issue-save-as-new-${preUpgradeNoStores.id}`)).toBeNull();
      expect(screen.getByTestId(`sync-issue-discard-${preUpgradeNoStores.id}`)).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-save-as-new-${snapNoStores.id}`)).toBeTruthy();

      const beforeNoStoresSnap = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${snapNoStores.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === snapNoStores.id),
        ).toBeUndefined();
      });
      const noStoresSnapPost = harness.requests
        .slice(beforeNoStoresSnap)
        .find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(noStoresSnapPost?.body).toMatchObject({
        calendar_id: 'cal_work',
        summary: 'No-stores snapshot',
        start: '2026-12-29T10:00:00',
        end: '2026-12-29T11:00:00',
        timezone: 'UTC',
        location: 'Lobby',
      });

      await fireEvent.press(screen.getByTestId(`sync-issue-discard-${preUpgradeNoStores.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === preUpgradeNoStores.id),
        ).toBeUndefined();
      });

      await noStoresView.unmount();
      queryClient.clear();
      emptyQueryClient.clear();
    } finally {
      await teardown();
      await cacheStore.close();
      await harness.cleanup();
    }
  });
});
