import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React, { useState } from 'react';
import { AccessibilityInfo, Dimensions, Platform, StyleSheet, Text, View } from 'react-native';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { AuthSessionState } from '@/core/contracts';
import { BottomChromeInsetProvider, useRegisterBottomChromeInset } from '@/layout';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerTestOnlyAction,
} from '@/queue';
import { openMobileStorage, type StorageRootPaths } from '@/storage';
import { createNodeSqliteDriver, createNodeStorageFilesystem } from '@/storage/node-sqlite-adapter';
import type { SyncAuthSession } from '@/sync';
import { ThemeProvider, getPaletteTokens, radii } from '@/theme';

import { UndoSendToast } from '../screens/email/composer/UndoSendToast';
import {
  SwipeDismissSheet,
  TOAST_ACTION_DURATION_MS,
  TOAST_BOTTOM_GAP,
  TOAST_DEFAULT_DURATION_MS,
  TOAST_MAX_VISIBLE,
  ToastHost,
  closeToast,
  formatBulkTrashToast,
  formatSingleTrashToast,
  resetToastStore,
  showOfflineDeleteToast,
  showToast,
  showTrashToast,
} from './index';

const PHONE_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, right: 0, bottom: 34, left: 0 },
};

function renderWithProviders(ui: React.ReactElement, metrics = PHONE_METRICS) {
  return render(
    <SafeAreaProvider initialMetrics={metrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        {ui}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('ToastHost and showToast / closeToast', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetToastStore();
    (Reanimated.withSpring as jest.Mock).mockClear();
  });

  afterEach(async () => {
    await act(async () => {
      resetToastStore();
    });
    jest.useRealTimers();
  });

  it('auto-dismisses informational toasts at 5s, action toasts at 8s, and keeps duration=0 persistent', async () => {
    await renderWithProviders(<ToastHost />);

    const infoClosed = jest.fn();
    await act(async () => {
      showToast({ message: 'Link copied', onClose: infoClosed });
    });
    expect(screen.getByText('Link copied')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(TOAST_DEFAULT_DURATION_MS - 1);
    });
    expect(screen.getByText('Link copied')).toBeTruthy();
    expect(infoClosed).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.queryByText('Link copied')).toBeNull();
    expect(infoClosed).toHaveBeenCalledTimes(1);
    expect(infoClosed).toHaveBeenCalledWith({ acted: false });

    // Action toast stays for 8s.
    const undoFn = jest.fn();
    const actionClosed = jest.fn();
    await act(async () => {
      showToast({
        message: 'Archived 2 messages',
        action: { label: 'Undo', run: undoFn },
        onClose: actionClosed,
      });
    });
    expect(screen.getByText('Archived 2 messages')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(TOAST_ACTION_DURATION_MS - 1);
    });
    expect(screen.getByText('Archived 2 messages')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.queryByText('Archived 2 messages')).toBeNull();
    expect(undoFn).not.toHaveBeenCalled();
    expect(actionClosed).toHaveBeenCalledWith({ acted: false });

    // Persistent toast (duration: 0) never auto-dismisses until closed explicitly.
    let persistentId = '';
    await act(async () => {
      persistentId = showToast({ message: 'Uploading 3 files…', duration: 0 });
    });
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Uploading 3 files…')).toBeTruthy();

    await act(async () => {
      closeToast(persistentId);
    });
    expect(screen.queryByText('Uploading 3 files…')).toBeNull();
  });

  it('replaces an existing toast in place by id and resets its auto-dismiss timer', async () => {
    await renderWithProviders(<ToastHost />);

    await act(async () => {
      showToast({ id: 'upload-1', message: 'Uploading 1 of 2…', duration: 5_000 });
    });
    expect(screen.getAllByTestId('toast-item')).toHaveLength(1);
    expect(screen.getByText('Uploading 1 of 2…')).toBeTruthy();

    // Advance 4s then replace in place with same id: timer resets to full 5s.
    await act(async () => {
      jest.advanceTimersByTime(4_000);
    });
    await act(async () => {
      showToast({ id: 'upload-1', message: 'Uploaded 2 files', duration: 5_000 });
    });

    expect(screen.getAllByTestId('toast-item')).toHaveLength(1);
    expect(screen.queryByText('Uploading 1 of 2…')).toBeNull();
    expect(screen.getByText('Uploaded 2 files')).toBeTruthy();

    // 2s after replacement (6s since original): must STILL be visible.
    await act(async () => {
      jest.advanceTimersByTime(2_000);
    });
    expect(screen.getByText('Uploaded 2 files')).toBeTruthy();

    // 3s more (5s since replacement): now dismisses.
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    expect(screen.queryByText('Uploaded 2 files')).toBeNull();
  });

  it('runs action once on tap, closes the toast, notifies onClose({ acted: true }), and honors Reduced Motion', async () => {
    await renderWithProviders(<ToastHost reduceMotion />);

    const run = jest.fn();
    const onClose = jest.fn();
    await act(async () => {
      showToast({
        message: 'Moved "Roadmap" to Trash',
        action: { label: 'Undo', run },
        onClose,
      });
    });

    // Verify Reanimated spring received ReduceMotion.Always when reduceMotion is set.
    const springCalls = (Reanimated.withSpring as jest.Mock).mock.calls;
    expect(springCalls.length).toBeGreaterThan(0);
    expect(
      springCalls.every(
        ([, config]: [unknown, { reduceMotion?: unknown } | undefined]) =>
          config?.reduceMotion === Reanimated.ReduceMotion.Always,
      ),
    ).toBe(true);

    const actionButton = screen.getByTestId('toast-action');
    await act(async () => {
      fireEvent.press(actionButton);
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ acted: true });
    expect(screen.queryByTestId('toast-item')).toBeNull();
  });

  it('automatically clears BottomTabBar and BulkActionBar heights registered through BottomChromeInsetProvider', async () => {
    function MockBottomTabBar() {
      useRegisterBottomChromeInset('tab-bar', 88, { consumesBottomSafeArea: true });
      return <View testID="mock-tab-bar" />;
    }

    function MockBulkActionBar() {
      useRegisterBottomChromeInset('bulk-action-bar', 56);
      return <View testID="mock-bulk-bar" />;
    }

    let setBulkOpen!: (open: boolean) => void;
    function Harness() {
      const [bulkOpen, setOpen] = useState(false);
      setBulkOpen = setOpen;
      return (
        <BottomChromeInsetProvider>
          <MockBottomTabBar />
          {bulkOpen ? <MockBulkActionBar /> : null}
          <ToastHost />
        </BottomChromeInsetProvider>
      );
    }

    await renderWithProviders(<Harness />);

    await act(async () => {
      showToast({ message: 'Saved', duration: 0 });
    });

    const hostStyleBefore = StyleSheet.flatten(screen.getByTestId('toast-host').props.style);
    // Clears BottomTabBar (88) + gap without double-adding insets.bottom (34).
    expect(hostStyleBefore.bottom).toBe(88 + TOAST_BOTTOM_GAP);

    await act(async () => {
      setBulkOpen(true);
    });
    const hostStyleWithBulk = StyleSheet.flatten(screen.getByTestId('toast-host').props.style);
    expect(hostStyleWithBulk.bottom).toBe(88 + 56 + TOAST_BOTTOM_GAP);

    await act(async () => {
      setBulkOpen(false);
    });
    const hostStyleAfter = StyleSheet.flatten(screen.getByTestId('toast-host').props.style);
    expect(hostStyleAfter.bottom).toBe(88 + TOAST_BOTTOM_GAP);
  });

  it('caps visible toasts to 2 in a carousel stack, queues overflow without dropping onClose, and closes all via closeToast()', async () => {
    expect(TOAST_MAX_VISIBLE).toBe(2);
    await renderWithProviders(<ToastHost />);

    const firstClosed = jest.fn();
    const secondClosed = jest.fn();
    const thirdClosed = jest.fn();
    await act(async () => {
      showToast({ id: 't1', message: 'One', onClose: firstClosed });
      showToast({ id: 't2', message: 'Two', onClose: secondClosed });
      showToast({ id: 't3', message: 'Three', onClose: thirdClosed });
      showToast({ id: 't4', message: 'Four' });
      showToast({ id: 't5', message: 'Could not save', tone: 'error', detail: 'Try again later.' });
    });

    // At most 2 newest toasts render visibly, with the newest ('Could not save') foregrounded
    // and older overflow queued/tucked (never silently evicted early).
    expect(firstClosed).not.toHaveBeenCalled();
    expect(secondClosed).not.toHaveBeenCalled();
    expect(thirdClosed).not.toHaveBeenCalled();
    expect(screen.getAllByTestId('toast-item')).toHaveLength(2);
    expect(screen.getByTestId('toast-stack-peek', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.getByText('Could not save')).toBeTruthy();
    expect(screen.getByText('Four')).toBeTruthy();
    expect(screen.queryByText('Three')).toBeNull();
    expect(screen.queryByText('One')).toBeNull();
    expect(screen.getByTestId('toast-error-icon', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.getByText('Try again later.')).toBeTruthy();
    const visibleItems = screen.getAllByTestId('toast-item');
    // Slot 0 (index 0 in column-reverse) is the newest foreground toast (assertive error).
    expect(visibleItems[0]?.props.accessibilityLiveRegion).toBe('assertive');

    // Dismissing the foreground toast promotes 'Three' from the overflow queue into Slot 1.
    await fireEvent.press(screen.getAllByTestId('toast-dismiss')[0]!);
    expect(screen.getAllByTestId('toast-item')).toHaveLength(2);
    expect(screen.getByText('Four')).toBeTruthy();
    expect(screen.getByText('Three')).toBeTruthy();
    expect(screen.getByTestId('toast-stack-peek', { includeHiddenElements: true })).toBeTruthy();

    // Closing all toasts fires onClose({ acted: false }) for every active toast, including queued ones.
    await act(async () => {
      closeToast();
    });
    expect(screen.queryByTestId('toast-item')).toBeNull();
    expect(screen.queryByTestId('toast-stack-peek', { includeHiddenElements: true })).toBeNull();
    expect(firstClosed).toHaveBeenCalledTimes(1);
    expect(firstClosed).toHaveBeenCalledWith({ acted: false });
    expect(secondClosed).toHaveBeenCalledTimes(1);
    expect(secondClosed).toHaveBeenCalledWith({ acted: false });
    expect(thirdClosed).toHaveBeenCalledTimes(1);
    expect(thirdClosed).toHaveBeenCalledWith({ acted: false });
  });

  it('fires onClose({ acted: false }) when overflowed Undo/timed toasts expire without silent drops', async () => {
    await renderWithProviders(<ToastHost />);

    const undo1Closed = jest.fn();
    const undo2Closed = jest.fn();
    const undo3Closed = jest.fn();
    await act(async () => {
      showToast({
        id: 'u1',
        message: 'Moved "Alpha" to Trash',
        action: { label: 'Undo', run: jest.fn() },
        onClose: undo1Closed,
      });
      showToast({
        id: 'u2',
        message: 'Moved "Beta" to Trash',
        action: { label: 'Undo', run: jest.fn() },
        onClose: undo2Closed,
      });
      showToast({
        id: 'u3',
        message: 'Moved "Gamma" to Trash',
        action: { label: 'Undo', run: jest.fn() },
        onClose: undo3Closed,
      });
    });

    // Only Gamma and Beta are visible; Alpha is queued in overflow.
    expect(screen.getAllByTestId('toast-item')).toHaveLength(2);
    expect(screen.getByTestId('toast-stack-peek', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.queryByText('Moved "Alpha" to Trash')).toBeNull();
    expect(undo1Closed).not.toHaveBeenCalled();

    // After 8s, all three (including overflowed Alpha) expire and run onClose({ acted: false }) once.
    await act(async () => {
      jest.advanceTimersByTime(TOAST_ACTION_DURATION_MS);
    });
    expect(screen.queryByTestId('toast-item')).toBeNull();
    expect(screen.queryByTestId('toast-stack-peek', { includeHiddenElements: true })).toBeNull();
    expect(undo1Closed).toHaveBeenCalledTimes(1);
    expect(undo1Closed).toHaveBeenCalledWith({ acted: false });
    expect(undo2Closed).toHaveBeenCalledTimes(1);
    expect(undo2Closed).toHaveBeenCalledWith({ acted: false });
    expect(undo3Closed).toHaveBeenCalledTimes(1);
    expect(undo3Closed).toHaveBeenCalledWith({ acted: false });
  });

  it('does not restart enter spring animations on existing toasts when a new toast is added', async () => {
    await renderWithProviders(<ToastHost />);

    await act(async () => {
      showToast({ id: 'first', message: 'First notice', duration: 0 });
    });
    expect((Reanimated.withSpring as jest.Mock).mock.calls).toHaveLength(1);

    (Reanimated.withSpring as jest.Mock).mockClear();
    await act(async () => {
      showToast({ id: 'second', message: 'Second notice', duration: 0 });
    });
    // Only the newly added toast runs its enter spring; 'first' does not restart.
    expect((Reanimated.withSpring as jest.Mock).mock.calls).toHaveLength(1);
  });

  it('transfers toast rendering into an open modal SwipeDismissSheet and restores root rendering on close', async () => {
    let setSheetOpen!: (open: boolean) => void;
    function Harness() {
      const [sheetOpen, setOpen] = useState(false);
      setSheetOpen = setOpen;
      return (
        <BottomChromeInsetProvider>
          <SwipeDismissSheet
            visible={sheetOpen}
            onDismiss={() => setOpen(false)}
            testID="detail-sheet"
          >
            <Text>Sheet body</Text>
          </SwipeDismissSheet>
          <ToastHost testID="root-toast-host" />
        </BottomChromeInsetProvider>
      );
    }

    await renderWithProviders(<Harness />);

    await act(async () => {
      showToast({ id: 'modal-test', message: 'Saved draft', duration: 0 });
    });
    // Initially rendered by the root ToastHost.
    expect(screen.getByTestId('root-toast-host')).toBeTruthy();
    expect(screen.getAllByTestId('toast-item')).toHaveLength(1);

    // Opening a native <Modal> SwipeDismissSheet transfers rendering to its modal ToastHost (no duplicate).
    await act(async () => {
      setSheetOpen(true);
    });
    expect(screen.queryByTestId('root-toast-host')).toBeNull();
    expect(screen.getByTestId('toast-host')).toBeTruthy();
    expect(screen.getAllByTestId('toast-item')).toHaveLength(1);
    expect(screen.getByText('Saved draft')).toBeTruthy();

    // Closing the sheet restores rendering to the root ToastHost seamlessly.
    await act(async () => {
      setSheetOpen(false);
    });
    expect(screen.getByTestId('root-toast-host')).toBeTruthy();
    expect(screen.getAllByTestId('toast-item')).toHaveLength(1);
    expect(screen.getByText('Saved draft')).toBeTruthy();
  });

  it('pauses auto-dismiss while touched and forwards rejected action errors to action.onError', async () => {
    await renderWithProviders(<ToastHost />);

    const actionError = new Error('restore failed');
    const onError = jest.fn();

    await act(async () => {
      showToast({
        message: 'Hold to read',
        duration: 5_000,
      });
    });

    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    // Touch and hold pauses the remaining 2s countdown.
    await fireEvent(screen.getByTestId('toast-item'), 'touchStart');
    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });
    expect(screen.getByText('Hold to read')).toBeTruthy();

    // Releasing resumes for the remaining 2s.
    await fireEvent(screen.getByTestId('toast-item'), 'touchEnd');
    await act(async () => {
      jest.advanceTimersByTime(1_999);
    });
    expect(screen.getByText('Hold to read')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.queryByText('Hold to read')).toBeNull();

    // Rejected async action forwards error cleanly to onError.
    await act(async () => {
      showToast({
        message: 'Moved "Doc" to Trash',
        action: {
          label: 'Undo',
          run: () => Promise.reject(actionError),
          onError,
        },
      });
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('toast-action'));
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(actionError);
  });
});

describe('Unified Trash toast copy helpers', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetToastStore();
  });

  afterEach(async () => {
    await act(async () => {
      resetToastStore();
    });
    jest.useRealTimers();
  });

  it('formats single, bulk, Calendar series, and offline Trash copy consistently', () => {
    expect(formatSingleTrashToast({ title: 'Quarterly Budget' })).toEqual({
      message: 'Moved "Quarterly Budget" to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Quarterly Budget',
        suffix: '" to Trash',
      },
    });

    expect(formatSingleTrashToast({ title: 'Quarterly Budget', offline: true })).toEqual({
      message: 'Moved "Quarterly Budget" to Trash · Offline',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Quarterly Budget',
        suffix: '" to Trash · Offline',
      },
    });

    expect(formatSingleTrashToast({ title: 'Weekly Standup', series: true })).toEqual({
      message: 'Moved "Weekly Standup" series to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Weekly Standup',
        suffix: '" series to Trash',
      },
    });

    expect(
      formatSingleTrashToast({ title: 'Weekly Standup', series: true, offline: true }),
    ).toEqual({
      message: 'Moved "Weekly Standup" series to Trash · Offline',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Weekly Standup',
        suffix: '" series to Trash · Offline',
      },
    });

    expect(formatSingleTrashToast({ title: '   ', singularLabel: 'note' })).toEqual({
      message: 'Moved 1 note to Trash',
    });

    expect(formatBulkTrashToast({ count: 3, singularLabel: 'note' })).toEqual({
      message: 'Moved 3 notes to Trash',
    });

    expect(formatBulkTrashToast({ count: 3, singularLabel: 'note', offline: true })).toEqual({
      message: 'Moved 3 notes to Trash · Offline',
    });

    expect(
      formatBulkTrashToast({
        count: 1,
        singularLabel: 'note',
        singleTitle: 'Meeting Notes',
      }),
    ).toEqual({
      message: 'Moved "Meeting Notes" to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Meeting Notes',
        suffix: '" to Trash',
      },
    });
  });

  it('shows Trash toast with inline Undo and 8s auto-dismiss via showTrashToast()', async () => {
    await renderWithProviders(<ToastHost />);

    const onUndo = jest.fn();
    await act(async () => {
      showTrashToast({
        title: 'Trip Packing List',
        onUndo,
      });
    });

    expect(screen.getByLabelText('Moved "Trip Packing List" to Trash')).toBeTruthy();
    expect(screen.getByTestId('toast-action')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(TOAST_DEFAULT_DURATION_MS);
    });
    // Still visible after 5s because Undo action extends auto-dismiss to 8s.
    expect(screen.getByTestId('toast-item')).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByTestId('toast-action'));
    });
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('toast-item')).toBeNull();
  });
});

describe('Offline delete Undo toast wired to PendingChangesEngine.cancelItem', () => {
  let tempDir: string;
  let roots: StorageRootPaths;
  const driver = createNodeSqliteDriver();
  const filesystem = createNodeStorageFilesystem();
  const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

  function createAuth(): SyncAuthSession {
    const state: AuthSessionState = {
      status: 'signed_in',
      instanceUrl: scope.instanceUrl,
      familyId: 'fam_toast_undo',
      userId: scope.userId,
      protocolStatus: 'compatible',
      capabilities: [],
    };
    return {
      state,
      getAccessToken: async () => 'tok-test',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'tok-test',
        accessExpiresAt: '2026-12-22T00:00:00.000Z',
      }),
      signOut: async () => undefined,
    };
  }

  beforeEach(async () => {
    resetToastStore();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-toast-offline-undo-'));
    roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
  });

  afterEach(async () => {
    await act(async () => {
      resetToastStore();
    });
    await rm(tempDir, { recursive: true, force: true });
  });

  it('tapping Undo on an offline delete toast cancels the queued delete so reconnect never sends it', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const sentDeletes: string[] = [];
    let isOnline = false;

    registerTestOnlyAction<{ noteId: string }>(registry, {
      action: 'test.offline.note_delete',
      description: 'Offline note delete',
      lateReplayPolicy: 'Idempotent delete',
      conflictPolicy: 'Surface error',
      execute: async (ctx) => {
        if (!isOnline) {
          return { kind: 'retryable', code: 'offline', message: 'Offline' };
        }
        sentDeletes.push(ctx.record.payload.noteId);
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createAuth(),
    });

    try {
      await renderWithProviders(<ToastHost />);

      const queued = await engine.enqueue({
        id: 'chg_offline_del_note_1',
        itemKey: 'note:n_1',
        entityType: 'note',
        entityId: 'n_1',
        action: 'test.offline.note_delete',
        payload: { noteId: 'n_1' },
      });

      const onCancelled = jest.fn();
      const onNeedsServerRestore = jest.fn();

      await act(async () => {
        showOfflineDeleteToast({
          title: 'Field Notes',
          queueEngine: engine,
          mutationIds: queued.id,
          onCancelled,
          onNeedsServerRestore,
        });
      });

      expect(screen.getByLabelText('Moved "Field Notes" to Trash · Offline')).toBeTruthy();

      await act(async () => {
        fireEvent.press(screen.getByTestId('toast-action'));
      });

      // Wait for async cancelItem inside Undo handler to settle.
      await act(async () => {
        await Promise.resolve();
      });

      expect(onCancelled).toHaveBeenCalledTimes(1);
      expect(onCancelled.mock.calls[0]?.[0]?.[0]).toMatchObject({
        id: 'chg_offline_del_note_1',
        status: 'cancelled',
      });
      expect(onNeedsServerRestore).not.toHaveBeenCalled();

      // Reconnect and drain: the undone delete MUST NOT be sent.
      isOnline = true;
      await engine.start();
      const snap = await engine.flush({ ignoreBackoff: true });
      expect(snap.counts.total).toBe(0);
      expect(sentDeletes).toEqual([]);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('routes cancelled_in_flight, already_completed, and not_found to onNeedsServerRestore with mutation IDs and handles partial bulk failures', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();

    let markInFlightStarted!: () => void;
    const inFlightStarted = new Promise<void>((resolve) => {
      markInFlightStarted = resolve;
    });

    registerTestOnlyAction<{ mode: 'done' | 'inflight' | 'pending' }>(registry, {
      action: 'test.offline.note_delete_edges',
      description:
        'Exercises already_completed, cancelled_in_flight, not_found, and partial bulk failure',
      lateReplayPolicy: 'Idempotent delete',
      conflictPolicy: 'Surface error',
      execute: async (ctx) => {
        if (ctx.record.payload.mode === 'inflight') {
          markInFlightStarted();
          return new Promise((_, reject) => {
            ctx.signal.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createAuth(),
    });

    try {
      await renderWithProviders(<ToastHost />);
      await engine.start();

      // 1. In-flight delete -> cancelled_in_flight must route to onNeedsServerRestore (NOT onCancelled!).
      const inFlightRec = await engine.enqueue({
        id: 'chg_inflight_restore',
        itemKey: 'note:n_inflight',
        entityType: 'note',
        entityId: 'n_inflight',
        action: 'test.offline.note_delete_edges',
        payload: { mode: 'inflight' },
      });
      await inFlightStarted;

      const onCancelledInFlight = jest.fn();
      const onNeedsRestoreInFlight = jest.fn();
      await act(async () => {
        showOfflineDeleteToast({
          title: 'In-Flight Note',
          queueEngine: engine,
          mutationIds: inFlightRec.id,
          onCancelled: onCancelledInFlight,
          onNeedsServerRestore: onNeedsRestoreInFlight,
        });
      });
      await act(async () => {
        fireEvent.press(screen.getByTestId('toast-action'));
        await Promise.resolve();
      });

      expect(onCancelledInFlight).not.toHaveBeenCalled();
      expect(onNeedsRestoreInFlight).toHaveBeenCalledTimes(1);
      expect(onNeedsRestoreInFlight.mock.calls[0]?.[0]).toEqual([
        expect.objectContaining({
          id: 'chg_inflight_restore',
          status: 'cancelled_in_flight',
        }),
      ]);

      // 2. Bulk Undo with mixed outcomes (cancelled + already_completed + not_found + per-ID error):
      //    each bucket runs independently with full mutation IDs.
      const doneRec = await engine.enqueue({
        id: 'chg_already_sent_1',
        itemKey: 'note:n_done',
        entityType: 'note',
        entityId: 'n_done',
        action: 'test.offline.note_delete_edges',
        payload: { mode: 'done' },
      });
      await engine.flush();
      await engine.stop();

      const pendingOk = await engine.enqueue({
        id: 'chg_bulk_ok',
        itemKey: 'note:n_ok',
        entityType: 'note',
        entityId: 'n_ok',
        action: 'test.offline.note_delete_edges',
        payload: { mode: 'pending' },
      });
      const pendingFail = await engine.enqueue({
        id: 'chg_bulk_fail',
        itemKey: 'note:n_fail',
        entityType: 'note',
        entityId: 'n_fail',
        action: 'test.offline.note_delete_edges',
        payload: { mode: 'pending' },
      });

      const removeSpy = jest
        .spyOn(storage.durable, 'removePendingChange')
        .mockImplementationOnce(async () => {
          throw new Error('disk busy');
        });

      const onCancelledBulk = jest.fn();
      const onNeedsRestoreBulk = jest.fn();
      const onUndoErrorBulk = jest.fn();

      await act(async () => {
        showOfflineDeleteToast({
          count: 4,
          singularLabel: 'note',
          queueEngine: engine,
          mutationIds: [pendingFail.id, pendingOk.id, doneRec.id, 'chg_gone'],
          onCancelled: onCancelledBulk,
          onNeedsServerRestore: onNeedsRestoreBulk,
          onUndoError: onUndoErrorBulk,
        });
      });

      await act(async () => {
        fireEvent.press(screen.getByTestId('toast-action'));
        await Promise.resolve();
      });
      removeSpy.mockRestore();

      expect(onCancelledBulk).toHaveBeenCalledTimes(1);
      expect(
        onCancelledBulk.mock.calls[0]?.[0]?.map((r: { id: string; status: string }) => ({
          id: r.id,
          status: r.status,
        })),
      ).toEqual([{ id: 'chg_bulk_ok', status: 'cancelled' }]);

      expect(onNeedsRestoreBulk).toHaveBeenCalledTimes(1);
      expect(
        onNeedsRestoreBulk.mock.calls[0]?.[0]?.map((r: { id: string; status: string }) => ({
          id: r.id,
          status: r.status,
        })),
      ).toEqual([
        { id: 'chg_already_sent_1', status: 'already_completed' },
        { id: 'chg_gone', status: 'not_found' },
      ]);

      expect(onUndoErrorBulk).toHaveBeenCalledTimes(1);
      expect(
        onUndoErrorBulk.mock.calls[0]?.[1]?.map((r: { id: string; status: string }) => ({
          id: r.id,
          status: r.status,
        })),
      ).toEqual([{ id: 'chg_bulk_fail', status: 'error' }]);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('normalizes embedded CR/LF newlines in formatSingleTrashToast and formatBulkTrashToast singleTitle', () => {
    expect(
      formatSingleTrashToast({
        title: '  Quarterly\r\nRoadmap\n\nReview  ',
        singularLabel: 'note',
      }),
    ).toEqual({
      message: 'Moved "Quarterly Roadmap Review" to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Quarterly Roadmap Review',
        suffix: '" to Trash',
      },
    });

    expect(
      formatBulkTrashToast({
        count: 1,
        singularLabel: 'event',
        singleTitle: 'Design\nSync',
        series: true,
      }),
    ).toEqual({
      message: 'Moved "Design Sync" series to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Design Sync',
        suffix: '" series to Trash',
      },
    });
  });
});

describe('ToastHost multi-action persistent toasts, effectiveSurface, and Light/Dark themes (#1434)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetToastStore();
    (Reanimated.withSpring as jest.Mock).mockClear();
  });

  afterEach(async () => {
    await act(async () => {
      resetToastStore();
    });
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('renders a persistent multi-action restore toast (Accept, Maybe, Keep private) that stays until dismissed or acted upon', async () => {
    await renderWithProviders(<ToastHost />);

    const onAccept = jest.fn();
    const onMaybe = jest.fn();
    const onKeepPrivate = jest.fn();
    const onClose = jest.fn();

    await act(async () => {
      showToast({
        id: 'restore-declined-evt_1',
        message: "Restored. You'd declined this.",
        persistent: true,
        actions: [
          { id: 'accept', label: 'Accept', run: onAccept },
          { id: 'maybe', label: 'Maybe', run: onMaybe },
          { id: 'keep-private', label: 'Keep private', tone: 'secondary', run: onKeepPrivate },
        ],
        onClose,
      });
    });

    expect(screen.getByText("Restored. You'd declined this.")).toBeTruthy();
    expect(screen.getByTestId('toast-actions')).toBeTruthy();
    expect(screen.getByTestId('toast-action-accept')).toBeTruthy();
    expect(screen.getByTestId('toast-action-maybe')).toBeTruthy();
    expect(screen.getByTestId('toast-action-keep-private')).toBeTruthy();

    // Persistent toast stays visible indefinitely (even past 8s and 5 minutes).
    await act(async () => {
      jest.advanceTimersByTime(300_000);
    });
    expect(screen.getByText("Restored. You'd declined this.")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // Dismissing via X closes without running any action and notifies onClose({ acted: false }).
    await fireEvent.press(screen.getByTestId('toast-dismiss'));
    expect(screen.queryByText("Restored. You'd declined this.")).toBeNull();
    expect(onAccept).not.toHaveBeenCalled();
    expect(onMaybe).not.toHaveBeenCalled();
    expect(onKeepPrivate).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ acted: false });
  });

  it('runs only the tapped multi-action button once, prevents sibling/double taps, closes with acted: true, and forwards async errors', async () => {
    await renderWithProviders(<ToastHost />);

    const onAccept = jest.fn();
    const onMaybe = jest.fn();
    const onKeepPrivate = jest.fn();
    const onClose = jest.fn();

    await act(async () => {
      showToast({
        message: "Restored. You'd declined this.",
        duration: 0,
        actions: [
          { id: 'accept', label: 'Accept', run: onAccept },
          { id: 'maybe', label: 'Maybe', run: onMaybe },
          { id: 'keep-private', label: 'Keep private', tone: 'secondary', run: onKeepPrivate },
        ],
        onClose,
      });
    });

    const maybeBtn = screen.getByTestId('toast-action-maybe');
    const acceptBtn = screen.getByTestId('toast-action-accept');
    await fireEvent.press(maybeBtn);
    // Repeated or sibling taps after close/action must be ignored.
    await fireEvent.press(maybeBtn);
    await fireEvent.press(acceptBtn);

    expect(onMaybe).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();
    expect(onKeepPrivate).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ acted: true });
    expect(screen.queryByTestId('toast-item')).toBeNull();

    // Multi-action without duration/persistent defaults to 8s action timeout and forwards rejected errors.
    const err = new Error('network failed');
    const onError = jest.fn();
    await act(async () => {
      showToast({
        message: 'Choose an action',
        actions: [
          { label: 'First', run: () => Promise.reject(err), onError },
          { label: 'Second', run: jest.fn() },
        ],
      });
    });

    await act(async () => {
      jest.advanceTimersByTime(TOAST_DEFAULT_DURATION_MS);
    });
    expect(screen.getByTestId('toast-item')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('toast-action-0'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(err);
  });

  it('preserves persistent multi-action toasts across overflow and resurfaces them once newer toasts clear', async () => {
    await renderWithProviders(<ToastHost />);

    const onAccept = jest.fn();
    const persistentClosed = jest.fn();
    await act(async () => {
      showToast({
        id: 'persistent-restore',
        message: "Restored. You'd declined this.",
        persistent: true,
        actions: [
          { id: 'accept', label: 'Accept', run: onAccept },
          { id: 'maybe', label: 'Maybe', run: jest.fn() },
          { id: 'keep-private', label: 'Keep private', tone: 'secondary', run: jest.fn() },
        ],
        onClose: persistentClosed,
      });
      showToast({ id: 't1', message: 'Timed 1' });
      showToast({
        id: 'undo-2',
        message: 'Moved "Note" to Trash',
        action: { label: 'Undo', run: jest.fn() },
      });
    });

    // Newest 2 toasts are visible; persistent restore toast is queued safely (never evicted).
    expect(screen.getAllByTestId('toast-item')).toHaveLength(2);
    expect(screen.getByTestId('toast-stack-peek', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.getByText('Moved "Note" to Trash')).toBeTruthy();
    expect(screen.getByText('Timed 1')).toBeTruthy();
    expect(screen.queryByText("Restored. You'd declined this.")).toBeNull();
    expect(persistentClosed).not.toHaveBeenCalled();

    // Once Timed 1 expires at 5s, the persistent restore toast automatically resurfaces into view.
    await act(async () => {
      jest.advanceTimersByTime(TOAST_DEFAULT_DURATION_MS);
    });
    expect(screen.getAllByTestId('toast-item')).toHaveLength(2);
    expect(screen.queryByTestId('toast-stack-peek', { includeHiddenElements: true })).toBeNull();
    expect(screen.getByText('Moved "Note" to Trash')).toBeTruthy();
    expect(screen.getByText("Restored. You'd declined this.")).toBeTruthy();

    // Once Undo expires at 8s, persistent restore toast remains foregrounded and fully interactive.
    await act(async () => {
      jest.advanceTimersByTime(TOAST_ACTION_DURATION_MS - TOAST_DEFAULT_DURATION_MS);
    });
    expect(screen.getAllByTestId('toast-item')).toHaveLength(1);
    expect(screen.getByText("Restored. You'd declined this.")).toBeTruthy();

    await fireEvent.press(screen.getByTestId('toast-action-accept'));
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(persistentClosed).toHaveBeenCalledWith({ acted: true });
    expect(screen.queryByTestId('toast-item')).toBeNull();
  });

  it('promotes an in-place id update out of overflow and does not double-announce resurfaced toasts on iOS', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);

    await renderWithProviders(<ToastHost />);

    await act(async () => {
      showToast({ id: 'first', message: 'First persistent', persistent: true });
    });
    // 'first' mounts visibly and announces once on iOS.
    expect(screen.getByText('First persistent')).toBeTruthy();

    await act(async () => {
      showToast({ id: 'second', message: 'Second notice', duration: 5_000 });
      showToast({ id: 'third', message: 'Third notice', duration: 5_000 });
    });

    // 'first' is currently queued behind 'third' and 'second'.
    expect(screen.queryByText('First persistent')).toBeNull();
    const initialFirstCalls = announceSpy.mock.calls.filter(([msg]) => msg === 'First persistent');
    if (Platform.OS === 'ios') {
      expect(initialFirstCalls).toHaveLength(1);
    }

    // Dismissing 'third' resurfaces 'first' without repeating its initial VoiceOver announcement.
    await fireEvent.press(screen.getAllByTestId('toast-dismiss')[0]!);
    expect(screen.getByText('First persistent')).toBeTruthy();
    if (Platform.OS === 'ios') {
      expect(announceSpy.mock.calls.filter(([msg]) => msg === 'First persistent')).toHaveLength(1);
    }

    // Pushing 'first' back into overflow and updating it in place by id foregrounds it and announces the new text.
    await act(async () => {
      showToast({ id: 'fourth', message: 'Fourth notice', duration: 5_000 });
      showToast({ id: 'fifth', message: 'Fifth notice', duration: 5_000 });
    });
    expect(screen.queryByText('First persistent')).toBeNull();

    await act(async () => {
      showToast({ id: 'first', message: 'First updated', duration: 5_000 });
    });
    expect(screen.getByText('First updated')).toBeTruthy();
    if (Platform.OS === 'ios') {
      expect(announceSpy.mock.calls.filter(([msg]) => msg === 'First updated')).toHaveLength(1);
    }
  });

  it('keeps UndoSendToast countdown in its slot instead of hijacking Slot 0 on every 1-second tick', async () => {
    function Harness() {
      const [seconds, setSeconds] = useState(10);
      React.useEffect(() => {
        const timer = setInterval(() => {
          setSeconds((s) => (s > 1 ? s - 1 : s));
        }, 1_000);
        return () => clearInterval(timer);
      }, []);
      return (
        <>
          <UndoSendToast
            toast={{
              outboxId: 'obx_1',
              subject: 'Weekly sync',
              recipientsSummary: 'maya@linhome.example',
              totalSeconds: 10,
              secondsRemaining: seconds,
              scheduledDeliverAt: null,
            }}
            onUndo={jest.fn()}
            onDismiss={jest.fn()}
          />
          <ToastHost />
        </>
      );
    }

    await renderWithProviders(<Harness />);
    expect(screen.getAllByTestId('toast-message').map((n) => n.props.children)).toEqual([
      'Message sent · 10s',
    ]);

    // Trash A arrives in Slot 0; Undo Send moves to Slot 1.
    await act(async () => {
      showToast({
        id: 'trash-a',
        message: 'Moved "A" to Trash',
        action: { label: 'Undo', run: jest.fn() },
      });
    });
    expect(screen.getAllByTestId('toast-message').map((n) => n.props.children)).toEqual([
      'Moved "A" to Trash',
      'Message sent · 10s',
    ]);

    // After 1 second, Undo Send updates to 9s in place WITHOUT jumping ahead of Trash A.
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    expect(screen.getAllByTestId('toast-message').map((n) => n.props.children)).toEqual([
      'Moved "A" to Trash',
      'Message sent · 9s',
    ]);

    // Trash B arrives in Slot 0; Trash A is Slot 1; Undo Send is queued behind them.
    await act(async () => {
      showToast({
        id: 'trash-b',
        message: 'Moved "B" to Trash',
        action: { label: 'Undo', run: jest.fn() },
      });
    });
    expect(screen.getAllByTestId('toast-message').map((n) => n.props.children)).toEqual([
      'Moved "B" to Trash',
      'Moved "A" to Trash',
    ]);

    // Another 1-second tick still keeps Undo Send queued rather than displacing Trash B.
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    expect(screen.getAllByTestId('toast-message').map((n) => n.props.children)).toEqual([
      'Moved "B" to Trash',
      'Moved "A" to Trash',
    ]);
  });

  it('resumes a paused toast timer when pushed into overflow so onClose never stalls forever', async () => {
    await renderWithProviders(<ToastHost />);

    const onCloseHeld = jest.fn();
    await act(async () => {
      showToast({
        id: 'held-1',
        message: 'Unsubscribed from newsletter',
        action: { label: 'Undo', run: jest.fn() },
        onClose: onCloseHeld,
      });
    });

    // User touches and holds held-1, pausing its 8s timer.
    await act(async () => {
      jest.advanceTimersByTime(2_000);
    });
    await fireEvent(screen.getByTestId('toast-item'), 'touchStart');

    // Two newer toasts push held-1 into overflow mid-touch (card unmounts without touchEnd).
    await act(async () => {
      showToast({ id: 'newer-1', message: 'Archived 1', duration: 0 });
      showToast({ id: 'newer-2', message: 'Archived 2', duration: 0 });
    });
    expect(screen.queryByText('Unsubscribed from newsletter')).toBeNull();
    expect(onCloseHeld).not.toHaveBeenCalled();

    // Remaining 6s expire cleanly and fire onClose({ acted: false }).
    await act(async () => {
      jest.advanceTimersByTime(TOAST_ACTION_DURATION_MS - 2_000);
    });
    expect(onCloseHeld).toHaveBeenCalledTimes(1);
    expect(onCloseHeld).toHaveBeenCalledWith({ acted: false });
  });

  it('announces all toasts created in a single burst on iOS even when the oldest starts in overflow', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    announceSpy.mockClear();

    await renderWithProviders(<ToastHost />);

    await act(async () => {
      showToast({ id: 'b1', message: 'Burst one' });
      showToast({ id: 'b2', message: 'Burst two' });
      showToast({ id: 'b3', message: 'Burst three' });
    });

    expect(screen.getAllByTestId('toast-item')).toHaveLength(2);
    expect(screen.queryByText('Burst one')).toBeNull();

    if (Platform.OS === 'ios') {
      expect(announceSpy.mock.calls.map(([msg]) => msg)).toEqual([
        'Burst one',
        'Burst two',
        'Burst three',
      ]);
    }
  });

  it('keeps a persistent multi-action toast open with disabled buttons while async run() is pending, re-enables on error, and closes on success (#1434)', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);

    await renderWithProviders(<ToastHost />);

    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    let attempt = 0;
    const onAccept = jest.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveSecond = resolve;
      });
    });
    const onAcceptError = jest.fn();
    const onMaybe = jest.fn();
    const onClose = jest.fn();

    await act(async () => {
      showToast({
        id: 'restore-async',
        message: "Restored. You'd declined this.",
        persistent: true,
        actions: [
          { id: 'accept', label: 'Accept', run: onAccept, onError: onAcceptError },
          { id: 'maybe', label: 'Maybe', run: onMaybe },
          { id: 'keep-private', label: 'Keep private', tone: 'secondary', run: jest.fn() },
        ],
        onClose,
      });
    });

    // On iOS, VoiceOver announcement includes the multi-action labels.
    if (Platform.OS === 'ios') {
      expect(announceSpy).toHaveBeenCalledWith(
        "Restored. You'd declined this.. Actions: Accept, Maybe, Keep private",
      );
    }

    // 1. Tap Accept: toast stays open and all action buttons disable while the request is in flight.
    await fireEvent.press(screen.getByTestId('toast-action-accept'));
    expect(screen.getByTestId('toast-item')).toBeTruthy();
    expect(screen.getByTestId('toast-action-accept').props.accessibilityState).toEqual({
      disabled: true,
    });
    expect(screen.getByTestId('toast-action-maybe').props.accessibilityState).toEqual({
      disabled: true,
    });
    expect(onClose).not.toHaveBeenCalled();

    // Repeated or sibling taps while pending are ignored.
    await fireEvent.press(screen.getByTestId('toast-action-accept'));
    await fireEvent.press(screen.getByTestId('toast-action-maybe'));
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onMaybe).not.toHaveBeenCalled();

    // 2. Async action fails: toast stays open, onError fires, and buttons re-enable for retry.
    const failure = new Error('network timeout');
    await act(async () => {
      rejectFirst(failure);
      await Promise.resolve();
    });
    expect(onAcceptError).toHaveBeenCalledTimes(1);
    expect(onAcceptError).toHaveBeenCalledWith(failure);
    expect(screen.getByTestId('toast-item')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('toast-action-accept').props.accessibilityState).toEqual({
      disabled: false,
    });

    // 3. Retry Accept succeeds: toast closes and reports onClose({ acted: true }).
    await fireEvent.press(screen.getByTestId('toast-action-accept'));
    expect(onAccept).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('toast-item')).toBeTruthy();

    await act(async () => {
      resolveSecond();
      await Promise.resolve();
    });
    expect(screen.queryByTestId('toast-item')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ acted: true });
  });

  it('respects effectiveSurface ("phone" vs "flat" tablet) and Light/Dark theme tokens on multi-action toasts', async () => {
    const TABLET_METRICS = {
      frame: { x: 0, y: 0, width: 1024, height: 768 },
      insets: { top: 20, right: 0, bottom: 20, left: 0 },
    };

    // 1. Phone + Light
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });
    const lightTokens = getPaletteTokens('graphite', 'light');
    const phoneRender = await render(
      <SafeAreaProvider initialMetrics={PHONE_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <ToastHost />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await act(async () => {
      showToast({
        id: 'surface-toast',
        message: "Restored. You'd declined this.",
        persistent: true,
        actions: [
          { id: 'accept', label: 'Accept', run: jest.fn() },
          { id: 'keep-private', label: 'Keep private', tone: 'secondary', run: jest.fn() },
        ],
      });
    });

    const phoneCardStyle = StyleSheet.flatten(screen.getByTestId('toast-item').props.style);
    expect(phoneCardStyle.borderRadius).toBe(radii.lg);
    expect(phoneCardStyle.backgroundColor).toBe(lightTokens.colors.bgElevated);
    expect(phoneCardStyle.borderColor).toBe(lightTokens.colors.borderStrong);

    const phoneAcceptStyle = StyleSheet.flatten(
      screen.getByTestId('toast-action-accept').props.style,
    );
    expect(phoneAcceptStyle.borderRadius).toBe(radii.sm);
    expect(phoneAcceptStyle.minHeight).toBeGreaterThanOrEqual(40);
    expect(phoneAcceptStyle.backgroundColor).toBe(lightTokens.colors.accentSoft);
    await phoneRender.unmount();

    // 2. Tablet ("flat" effectiveSurface) + Dark
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });
    const darkTokens = getPaletteTokens('graphite', 'dark');
    await render(
      <SafeAreaProvider initialMetrics={TABLET_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="dark">
          <ToastHost />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    const flatCardStyle = StyleSheet.flatten(screen.getByTestId('toast-item').props.style);
    expect(flatCardStyle.borderRadius).toBe(radii.sm);
    expect(flatCardStyle.backgroundColor).toBe(darkTokens.colors.bgElevated);
    expect(flatCardStyle.borderColor).toBe(darkTokens.colors.borderStrong);

    const flatAcceptStyle = StyleSheet.flatten(
      screen.getByTestId('toast-action-accept').props.style,
    );
    expect(flatAcceptStyle.borderRadius).toBe(radii.xs);
    expect(flatAcceptStyle.backgroundColor).toBe(darkTokens.colors.accentSoft);

    const flatSecondaryStyle = StyleSheet.flatten(
      screen.getByTestId('toast-action-keep-private').props.style,
    );
    expect(flatSecondaryStyle.borderRadius).toBe(radii.xs);
    expect(flatSecondaryStyle.borderColor).toBe(darkTokens.colors.borderHairline);
  });
});
