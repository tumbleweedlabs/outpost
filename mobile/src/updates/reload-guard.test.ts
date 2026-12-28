import * as Updates from 'expo-updates';

import { createMemoryOutpostBuildProvenanceBridge } from '../../modules/outpost-build-provenance/src';
import {
  createDogfoodOtaController,
  type DogfoodOtaUpdatesAdapter,
} from './dogfood-ota-controller';
import {
  createDirtyDraftRegistry,
  type DirtyDraftParticipant,
  type DirtyDraftSummaryItem,
} from './dirty-draft-registry';
import {
  confirmGuardedUpdateReload,
  formatDirtyDraftsConfirmCopy,
  prepareGuardedUpdateReload,
  requestGuardedUpdateReload,
  type ReloadSafetyGates,
} from './guarded-reload';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function createReadyController(options?: { readonly reloadRejects?: Error }) {
  const manifest = {
    id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    extra: {
      expoClient: {
        extra: {
          outpostBuild: { gitSha: '1111111222222233333334444444555555566666' },
        },
      },
    },
  };
  const updates: DogfoodOtaUpdatesAdapter & {
    readonly reloadAsync: jest.Mock<Promise<void>, []>;
  } = {
    isEnabled: true,
    updateId: null,
    runtimeVersion: 'fp-test',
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
    reloadAsync: jest.fn(async () => {
      if (options?.reloadRejects) {
        throw options.reloadRejects;
      }
    }),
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

describe('Dirty-draft registry and guarded OTA reload coordinator', () => {
  it('reloads immediately when unlocked, authenticated, and no editors are dirty after flush', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();
    const flushSpy = jest.fn(async () => ({ label: 'Note "Plan"', dirty: false }));
    registry.register({
      id: 'note-1',
      host: 'note_editor',
      getStatus: () => ({ label: 'Note "Plan"', dirty: false }),
      flushBeforeReload: flushSpy,
    });

    const gates: ReloadSafetyGates = {
      isAuthenticated: () => true,
      isAppLockOverlayActive: () => false,
    };

    const result = await prepareGuardedUpdateReload({ controller, registry, gates });
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: 'reloaded' });
    expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('flushes a dirty editor and reloads cleanly when the flush persists the draft', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();
    let isDirty = true;

    registry.register({
      id: 'drive-md-1',
      host: 'drive_markdown',
      getStatus: () => ({ label: 'README.md', dirty: isDirty }),
      flushBeforeReload: async () => {
        isDirty = false;
        return { label: 'README.md', dirty: false };
      },
    });

    expect(registry.hasDirtyDrafts()).toBe(true);

    const result = await prepareGuardedUpdateReload({
      controller,
      registry,
      gates: { isAuthenticated: () => true, isAppLockOverlayActive: () => false },
    });

    expect(result).toEqual({ status: 'reloaded' });
    expect(registry.hasDirtyDrafts()).toBe(false);
    expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('requires confirmation and never reloads silently when a save fails or throws during flush', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();

    registry.register({
      id: 'mail-1',
      host: 'mail_composer',
      getStatus: () => ({ label: 'Mail draft', dirty: true }),
      flushBeforeReload: async () => ({
        label: 'Mail draft',
        dirty: true,
        reason: 'Could not save draft',
      }),
    });
    registry.register({
      id: 'note-2',
      host: 'note_editor',
      getStatus: () => ({ label: 'Note "Q4"', dirty: true }),
      flushBeforeReload: async () => {
        throw new Error('Disk full');
      },
    });

    const result = await prepareGuardedUpdateReload({
      controller,
      registry,
      gates: { isAuthenticated: () => true, isAppLockOverlayActive: () => false },
    });

    expect(updates.reloadAsync).not.toHaveBeenCalled();
    expect(result.status).toBe('needs_confirmation');
    if (result.status === 'needs_confirmation') {
      expect(result.dirtyDrafts).toEqual<readonly DirtyDraftSummaryItem[]>([
        {
          id: 'mail-1',
          host: 'mail_composer',
          dedupeKey: 'mail-1',
          label: 'Mail draft',
          reason: 'Could not save draft',
        },
        {
          id: 'note-2',
          host: 'note_editor',
          dedupeKey: 'note-2',
          label: 'Note "Q4"',
          reason: 'Disk full',
        },
      ]);
    }
  });

  it('deduplicates mirrored hosts sharing a dedupeKey (e.g. Notes Scratchpad + Workbench Scratchpad)', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();

    const makeScratchpad = (id: string): DirtyDraftParticipant => ({
      id,
      host: 'scratchpad',
      dedupeKey: 'scratchpad',
      getStatus: () => ({ label: 'Scratchpad', dirty: true, reason: 'Not saved' }),
      flushBeforeReload: async () => ({ label: 'Scratchpad', dirty: true, reason: 'Not saved' }),
    });

    registry.register(makeScratchpad('scratchpad-notes'));
    registry.register(makeScratchpad('scratchpad-workbench'));
    registry.register({
      id: 'task-1',
      host: 'task_detail',
      getStatus: () => ({ label: 'Task description', dirty: true }),
    });

    expect(registry.getDirtyDrafts().map((d) => d.label)).toEqual([
      'Scratchpad',
      'Task description',
    ]);

    const result = await prepareGuardedUpdateReload({
      controller,
      registry,
      gates: { isAuthenticated: () => true, isAppLockOverlayActive: () => false },
    });

    expect(updates.reloadAsync).not.toHaveBeenCalled();
    expect(result.status).toBe('needs_confirmation');
    if (result.status === 'needs_confirmation') {
      expect(result.dirtyDrafts.map((d) => d.label)).toEqual(['Scratchpad', 'Task description']);
      const copy = formatDirtyDraftsConfirmCopy(result.dirtyDrafts);
      expect(copy.message).toContain('Scratchpad');
      expect(copy.message).toContain('Task description');
    }
  });

  it('blocks reload BEFORE flush when App Lock overlay is active or user is unauthenticated', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();
    const flushSpy = jest.fn(async () => ({ label: 'Note', dirty: false }));
    registry.register({
      id: 'note-1',
      host: 'note_editor',
      getStatus: () => ({ label: 'Note', dirty: false }),
      flushBeforeReload: flushSpy,
    });

    const lockedResult = await prepareGuardedUpdateReload({
      controller,
      registry,
      gates: { isAuthenticated: () => true, isAppLockOverlayActive: () => true },
    });
    expect(lockedResult).toEqual({ status: 'blocked_by_gate', gate: 'app_lock' });

    const signedOutResult = await prepareGuardedUpdateReload({
      controller,
      registry,
      gates: { isAuthenticated: () => false, isAppLockOverlayActive: () => false },
    });
    expect(signedOutResult).toEqual({ status: 'blocked_by_gate', gate: 'auth' });

    expect(flushSpy).not.toHaveBeenCalled();
    expect(updates.reloadAsync).not.toHaveBeenCalled();
  });

  it('aborts reload when App Lock activates while async draft flush is in flight', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();
    const flushDeferred = createDeferred<{ label: string; dirty: boolean }>();
    let locked = false;

    registry.register({
      id: 'mail-1',
      host: 'mail_composer',
      getStatus: () => ({ label: 'Mail draft', dirty: true }),
      flushBeforeReload: () => flushDeferred.promise,
    });

    const pending = prepareGuardedUpdateReload({
      controller,
      registry,
      gates: {
        isAuthenticated: () => true,
        isAppLockOverlayActive: () => locked,
      },
    });

    // App Lock activates before async draft flush settles
    locked = true;
    flushDeferred.resolve({ label: 'Mail draft', dirty: false });

    const result = await pending;
    expect(result).toEqual({ status: 'blocked_by_gate', gate: 'app_lock' });
    expect(updates.reloadAsync).not.toHaveBeenCalled();
  });

  it('aborts reload when auth state drops while async draft flush is in flight', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();
    const flushDeferred = createDeferred<{ label: string; dirty: boolean }>();
    let authenticated = true;

    registry.register({
      id: 'md-1',
      host: 'drive_markdown',
      getStatus: () => ({ label: 'Spec.md', dirty: true }),
      flushBeforeReload: () => flushDeferred.promise,
    });

    const pending = prepareGuardedUpdateReload({
      controller,
      registry,
      gates: {
        isAuthenticated: () => authenticated,
        isAppLockOverlayActive: () => false,
      },
    });

    authenticated = false;
    flushDeferred.resolve({ label: 'Spec.md', dirty: false });

    const result = await pending;
    expect(result).toEqual({ status: 'blocked_by_gate', gate: 'auth' });
    expect(updates.reloadAsync).not.toHaveBeenCalled();
  });

  it('re-verifies unlocked and authenticated state AFTER user confirmation immediately before reloadAsync()', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();
    const confirmDeferred = createDeferred<boolean>();
    let locked = false;
    let authenticated = true;

    registry.register({
      id: 'scratchpad',
      host: 'scratchpad',
      getStatus: () => ({ label: 'Scratchpad', dirty: true, reason: 'Not saved' }),
      flushBeforeReload: async () => ({
        label: 'Scratchpad',
        dirty: true,
        reason: 'Not saved',
      }),
    });

    const pending = requestGuardedUpdateReload({
      controller,
      registry,
      gates: {
        isAuthenticated: () => authenticated,
        isAppLockOverlayActive: () => locked,
      },
      confirmDiscard: () => confirmDeferred.promise,
    });

    // Lock activates while user confirmation dialog is open, before user confirms
    locked = true;
    confirmDeferred.resolve(true);

    expect(await pending).toEqual({ status: 'blocked_by_gate', gate: 'app_lock' });
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    // Unlock, then drop authentication before direct confirmGuardedUpdateReload call
    locked = false;
    authenticated = false;
    const authBlocked = await confirmGuardedUpdateReload({
      controller,
      gates: {
        isAuthenticated: () => authenticated,
        isAppLockOverlayActive: () => locked,
      },
    });
    expect(authBlocked).toEqual({ status: 'blocked_by_gate', gate: 'auth' });
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    // Once both unlocked and authenticated, explicit confirmation reloads cleanly
    authenticated = true;
    const confirmed = await confirmGuardedUpdateReload({
      controller,
      gates: {
        isAuthenticated: () => authenticated,
        isAppLockOverlayActive: () => locked,
      },
    });
    expect(confirmed).toEqual({ status: 'reloaded' });
    expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('returns cancelled without reloading when user cancels dirty-draft confirmation', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();

    registry.register({
      id: 'mail-1',
      host: 'mail_composer',
      getStatus: () => ({ label: 'Mail draft', dirty: true }),
      flushBeforeReload: async () => ({ label: 'Mail draft', dirty: true }),
    });

    const result = await requestGuardedUpdateReload({
      controller,
      registry,
      gates: { isAuthenticated: () => true, isAppLockOverlayActive: () => false },
      confirmDiscard: async () => false,
    });

    expect(result).toEqual({ status: 'cancelled' });
    expect(updates.reloadAsync).not.toHaveBeenCalled();
  });

  it('prefers active participants over inactive duplicates sharing a dedupeKey and still flushes a lone inactive mirror', async () => {
    const registry = createDirtyDraftRegistry();
    const visibleFlush = jest.fn(async () => ({ label: 'Scratchpad', dirty: false }));
    const hiddenFlush = jest.fn(async () => ({ label: 'Scratchpad', dirty: false }));

    const unregisterVisible = registry.register({
      id: 'scratchpad-notes',
      host: 'scratchpad',
      dedupeKey: 'scratchpad',
      active: true,
      getStatus: () => ({ label: 'Scratchpad', dirty: false }),
      flushBeforeReload: visibleFlush,
    });
    registry.register({
      id: 'scratchpad-workbench',
      host: 'scratchpad',
      dedupeKey: 'scratchpad',
      active: false,
      getStatus: () => ({ label: 'Scratchpad', dirty: false }),
      flushBeforeReload: hiddenFlush,
    });

    await registry.flushAndCollectDirtyDrafts();
    expect(visibleFlush).toHaveBeenCalledTimes(1);
    expect(hiddenFlush).not.toHaveBeenCalled();

    // Once the visible mirror unmounts, the lone inactive mirror still flushes its shared session.
    unregisterVisible();
    await registry.flushAndCollectDirtyDrafts();
    expect(hiddenFlush).toHaveBeenCalledTimes(1);
  });

  it('requires confirmation instead of reloading silently when new edits arrive during an async flush', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();
    const slowFlush = createDeferred<{ label: string; dirty: boolean }>();
    let fastEditorDirty = false;

    registry.register({
      id: 'note-fast',
      host: 'note_editor',
      getStatus: () => ({
        label: 'Note "Live"',
        dirty: fastEditorDirty,
        reason: fastEditorDirty ? 'Unsaved changes' : null,
      }),
      flushBeforeReload: async () => ({ label: 'Note "Live"', dirty: false }),
    });
    registry.register({
      id: 'mail-slow',
      host: 'mail_composer',
      getStatus: () => ({ label: 'Mail draft', dirty: false }),
      flushBeforeReload: () => slowFlush.promise,
    });

    const pending = prepareGuardedUpdateReload({
      controller,
      registry,
      gates: { isAuthenticated: () => true, isAppLockOverlayActive: () => false },
    });

    // User types into Note "Live" while Mail draft's slow network flush is still awaiting!
    fastEditorDirty = true;
    slowFlush.resolve({ label: 'Mail draft', dirty: false });

    const result = await pending;
    expect(updates.reloadAsync).not.toHaveBeenCalled();
    expect(result.status).toBe('needs_confirmation');
    if (result.status === 'needs_confirmation') {
      expect(result.dirtyDrafts.map((item) => item.label)).toEqual(['Note "Live"']);
    }
  });

  it('cancels banner-initiated reload when dismissed mid-flush, while Settings reload still applies a dismissed update', async () => {
    const { controller, updates } = await createReadyController();
    const registry = createDirtyDraftRegistry();
    const flushDeferred = createDeferred<{ label: string; dirty: boolean }>();

    registry.register({
      id: 'note-1',
      host: 'note_editor',
      getStatus: () => ({ label: 'Note', dirty: false }),
      flushBeforeReload: () => flushDeferred.promise,
    });

    const bannerPending = prepareGuardedUpdateReload({
      controller,
      registry,
      gates: { isAuthenticated: () => true, isAppLockOverlayActive: () => false },
      abortIfBannerDismissed: true,
    });

    // User dismisses the banner while async flush is still in flight
    controller.dismissPendingUpdate();
    flushDeferred.resolve({ label: 'Note', dirty: false });

    expect(await bannerPending).toEqual({ status: 'cancelled' });
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    // User Settings ("Reload to apply update", abortIfBannerDismissed=false) still reloads!
    registry.reset();
    const settingsResult = await prepareGuardedUpdateReload({
      controller,
      registry,
      gates: { isAuthenticated: () => true, isAppLockOverlayActive: () => false },
    });
    expect(settingsResult).toEqual({ status: 'reloaded' });
    expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
  });
});
