import type { DogfoodOtaController } from './dogfood-ota-controller';
import {
  sharedDirtyDraftRegistry,
  type DirtyDraftRegistry,
  type DirtyDraftSummaryItem,
} from './dirty-draft-registry';

export interface ReloadSafetyGates {
  /** Must return true only when the user is signed in and past AuthGate screens. */
  readonly isAuthenticated: () => boolean;
  /** Must return true whenever AppLockGate's privacy shield or lock screen is active. */
  readonly isAppLockOverlayActive: () => boolean;
}

export type GuardedReloadResult =
  | { readonly status: 'reloaded' }
  | { readonly status: 'blocked_by_gate'; readonly gate: 'app_lock' | 'auth' }
  | {
      readonly status: 'needs_confirmation';
      readonly dirtyDrafts: readonly DirtyDraftSummaryItem[];
    }
  | { readonly status: 'cancelled' }
  | { readonly status: 'not_ready' }
  | { readonly status: 'failed'; readonly message: string };

export interface PrepareGuardedUpdateReloadOptions {
  readonly controller: DogfoodOtaController | null | undefined;
  readonly registry?: DirtyDraftRegistry;
  readonly gates: ReloadSafetyGates;
  /**
   * When `true` (banner-initiated reloads), dismissing the pending update banner
   * while an async draft flush is running cancels the reload instead of calling
   * `Updates.reloadAsync()`. Leave `false` (default) for Settings' explicit reload
   * button so users can still apply an update after dismissing the top banner.
   */
  readonly abortIfBannerDismissed?: boolean;
}

export interface ConfirmGuardedUpdateReloadOptions {
  readonly controller: DogfoodOtaController | null | undefined;
  readonly gates: ReloadSafetyGates;
  readonly abortIfBannerDismissed?: boolean;
}

export interface RequestGuardedUpdateReloadOptions extends PrepareGuardedUpdateReloadOptions {
  /**
   * Prompt invoked when one or more editors remain dirty after async flushing.
   * Resolves `true` to discard unsaved edits and reload, or `false` to defer reload.
   */
  readonly confirmDiscard: (
    dirtyDrafts: readonly DirtyDraftSummaryItem[],
  ) => Promise<boolean>;
}

export interface DirtyDraftsConfirmCopy {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

function checkGates(
  gates: ReloadSafetyGates,
): { readonly status: 'blocked_by_gate'; readonly gate: 'app_lock' | 'auth' } | null {
  if (gates.isAppLockOverlayActive()) {
    return { status: 'blocked_by_gate', gate: 'app_lock' };
  }
  if (!gates.isAuthenticated()) {
    return { status: 'blocked_by_gate', gate: 'auth' };
  }
  return null;
}

function isControllerReloadReady(controller: DogfoodOtaController | null | undefined): boolean {
  if (!controller) {
    return false;
  }
  const snap = controller.getSnapshot();
  return snap.enabled && snap.status === 'ready';
}

function isBannerDismissed(controller: DogfoodOtaController | null | undefined): boolean {
  return Boolean(controller?.getSnapshot().isDismissed);
}

function mergeDirtyDrafts(
  primary: readonly DirtyDraftSummaryItem[],
  secondary: readonly DirtyDraftSummaryItem[],
): readonly DirtyDraftSummaryItem[] {
  const byKey = new Map<string, DirtyDraftSummaryItem>();
  for (const item of [...primary, ...secondary]) {
    const existing = byKey.get(item.dedupeKey);
    if (!existing) {
      byKey.set(item.dedupeKey, item);
    } else if (!existing.reason && item.reason) {
      byKey.set(item.dedupeKey, { ...existing, reason: item.reason });
    }
  }
  return [...byKey.values()];
}

function formatLabelList(labels: readonly string[]): string {
  if (labels.length === 0) {
    return 'an open editor';
  }
  if (labels.length === 1) {
    return labels[0]!;
  }
  if (labels.length === 2) {
    return `${labels[0]!} and ${labels[1]!}`;
  }
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]!}`;
}

export function formatDirtyDraftsConfirmCopy(
  dirtyDrafts: readonly DirtyDraftSummaryItem[],
): DirtyDraftsConfirmCopy {
  if (dirtyDrafts.length === 1) {
    const item = dirtyDrafts[0]!;
    const reasonSuffix = item.reason ? ` (${item.reason})` : '';
    return {
      title: 'Unsaved changes',
      message: `Your changes in ${item.label} haven’t been saved yet${reasonSuffix}. Reloading now will discard unsaved text.`,
      confirmLabel: 'Reload anyway',
      cancelLabel: 'Keep editing',
    };
  }
  const names = formatLabelList(dirtyDrafts.map((item) => item.label));
  return {
    title: 'Unsaved changes',
    message: `You have unsaved changes in ${names} that couldn’t be saved yet. Reloading now will discard unsaved text.`,
    confirmLabel: 'Reload anyway',
    cancelLabel: 'Keep editing',
  };
}

/**
 * Executes phase 1 of a guarded OTA update reload:
 * 1. Verifies unlocked + authenticated gates and controller readiness.
 * 2. Flushes all registered editor hosts (pulling debounced WebView edits and attempting durable saves).
 * 3. Re-verifies unlocked + authenticated gates IMMEDIATELY after async flush.
 * 4. If any editor remains dirty, returns `needs_confirmation` (never discards silently).
 * 5. Otherwise triggers `controller.reloadToApplyUpdate()`.
 */
export async function prepareGuardedUpdateReload({
  controller,
  registry = sharedDirtyDraftRegistry,
  gates,
  abortIfBannerDismissed = false,
}: PrepareGuardedUpdateReloadOptions): Promise<GuardedReloadResult> {
  const preBlocked = checkGates(gates);
  if (preBlocked) {
    return preBlocked;
  }
  if (!isControllerReloadReady(controller)) {
    return { status: 'not_ready' };
  }
  if (abortIfBannerDismissed && isBannerDismissed(controller)) {
    return { status: 'cancelled' };
  }

  const flushedDirtyDrafts = await registry.flushAndCollectDirtyDrafts();

  // Critical post-flush race guard: App Lock, sign-out, banner dismissal, or
  // brand-new keystrokes may have happened while editor flushes were awaiting.
  const postFlushBlocked = checkGates(gates);
  if (postFlushBlocked) {
    return postFlushBlocked;
  }
  if (!isControllerReloadReady(controller)) {
    return { status: 'not_ready' };
  }
  if (abortIfBannerDismissed && isBannerDismissed(controller)) {
    return { status: 'cancelled' };
  }

  // Re-check live dirty state synchronously so edits typed during a slow async
  // flush are never silently discarded by reloadAsync().
  const dirtyDrafts = mergeDirtyDrafts(flushedDirtyDrafts, registry.getDirtyDrafts());
  if (dirtyDrafts.length > 0) {
    return { status: 'needs_confirmation', dirtyDrafts };
  }

  const reloaded = await controller!.reloadToApplyUpdate();
  if (reloaded) {
    return { status: 'reloaded' };
  }
  return {
    status: 'failed',
    message: controller!.getSnapshot().lastError ?? 'Could not reload to apply update.',
  };
}

/**
 * Executes phase 2 after explicit user confirmation:
 * Synchronously re-verifies unlocked + authenticated gates immediately before
 * invoking `controller.reloadToApplyUpdate()`.
 */
export async function confirmGuardedUpdateReload({
  controller,
  gates,
  abortIfBannerDismissed = false,
}: ConfirmGuardedUpdateReloadOptions): Promise<GuardedReloadResult> {
  // Critical post-confirmation race guard: never call Updates.reloadAsync()
  // if App Lock or authentication state changed while the confirm sheet was open.
  const blocked = checkGates(gates);
  if (blocked) {
    return blocked;
  }
  if (!isControllerReloadReady(controller)) {
    return { status: 'not_ready' };
  }
  if (abortIfBannerDismissed && isBannerDismissed(controller)) {
    return { status: 'cancelled' };
  }

  const reloaded = await controller!.reloadToApplyUpdate();
  if (reloaded) {
    return { status: 'reloaded' };
  }
  return {
    status: 'failed',
    message: controller!.getSnapshot().lastError ?? 'Could not reload to apply update.',
  };
}

/**
 * Single imperative guarded-reload entry point combining async draft flush,
 * optional user confirmation, and pre/post-flush/post-confirmation App Lock
 * and AuthGate safety verification.
 */
export async function requestGuardedUpdateReload({
  controller,
  registry = sharedDirtyDraftRegistry,
  gates,
  abortIfBannerDismissed = false,
  confirmDiscard,
}: RequestGuardedUpdateReloadOptions): Promise<GuardedReloadResult> {
  const prepared = await prepareGuardedUpdateReload({
    controller,
    registry,
    gates,
    abortIfBannerDismissed,
  });
  if (prepared.status !== 'needs_confirmation') {
    return prepared;
  }

  const confirmed = await confirmDiscard(prepared.dirtyDrafts);
  if (!confirmed) {
    return { status: 'cancelled' };
  }

  return confirmGuardedUpdateReload({ controller, gates, abortIfBannerDismissed });
}
