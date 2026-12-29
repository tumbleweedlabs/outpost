import type { QueryClient } from '@tanstack/react-query';
import type { components } from '../api/schema';
import type { CacheApp, UserCacheStore } from './types';

export type CoreWarmupApp = 'mail' | 'calendar' | 'contacts' | 'tasks' | 'notes' | 'drive';

export const CORE_WARMUP_APPS: readonly CoreWarmupApp[] = [
  'mail',
  'calendar',
  'contacts',
  'tasks',
  'notes',
  'drive',
] as const;

export const MAX_WARMUP_CONCURRENCY = 2;

export type WarmupTaskKind = 'metadata' | 'body';

export interface NetworkConnectionLike {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
}

export interface ConnectionNavigatorLike {
  readonly connection?: NetworkConnectionLike;
}

export interface IdleWindowLike {
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
  requestIdleCallback?: (cb: IdleRequestCallback, options?: IdleRequestOptions) => number;
  cancelIdleCallback?: (id: number) => void;
  setTimeout: (cb: () => void, ms?: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  addEventListener?: (type: 'online', listener: () => void) => void;
  removeEventListener?: (type: 'online', listener: () => void) => void;
}

export interface VisibilityDocumentLike {
  readonly hidden: boolean;
  addEventListener?: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener?: (type: 'visibilitychange', listener: () => void) => void;
}

export interface WarmupCachePatchNotice {
  readonly app?: CacheApp;
  readonly queryHashes?: readonly string[];
  readonly kind?: 'warmup';
}

export interface WarmupDispatcherLike {
  isLeader(): boolean;
  subscribeRole(listener: () => void): () => void;
  broadcastCachePatch?(patch: WarmupCachePatchNotice): void;
}

export type CapabilitiesData = components['schemas']['CapabilityOutputBody'];
export type PreferencesData = components['schemas']['Preferences'];

export interface CommitQueryOptions {
  readonly response?: Response;
  readonly responseSeq?: bigint;
  /** Skip broadcasting this query hash to follower tabs (e.g. derived detail keys). */
  readonly skipBroadcast?: boolean;
}

export interface WarmupTask {
  readonly id: string;
  readonly app: CoreWarmupApp;
  readonly kind: WarmupTaskKind;
  /** Lower number runs earlier within the same (app-priority, kind) bucket. */
  readonly order: number;
  readonly run: (ctx: WarmupTaskContext) => Promise<void>;
}

export interface WarmupTaskContext {
  readonly userID: string;
  readonly queryClient: QueryClient;
  readonly signal: AbortSignal;
  getStore(): UserCacheStore | null;
  getCapabilities(): CapabilitiesData | undefined;
  getPreferences(): PreferencesData | undefined;
  hasCapability(name: string): boolean;
  isBodyPrewarmAllowed(): boolean;
  /**
   * Executes one HTTP request under the scheduler's hard max-2 concurrency cap
   * and aborts immediately when navigation or loss of leadership interrupts.
   */
  runRequest<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** Enqueues a follow-up task onto the priority queue (deduplicated by task id). */
  enqueue(task: WarmupTask): void;
  /**
   * Commits warmed data into TanStack Query only if no newer SSE/delta-sync
   * invalidation or higher server `X-Outpost-Latest-Seq` superseded the query
   * while the warm-up request was in flight. Returns true if committed.
   */
  commitQueryData<T>(
    app: CacheApp,
    queryKey: readonly unknown[],
    data: T,
    options?: CommitQueryOptions,
  ): boolean;
  /** Marks a QueryClient query key as warmed so follower tabs can hydrate it from IDB. */
  noteWarmedQueryKey(app: CacheApp, queryKey: readonly unknown[]): void;
}

export type WarmupRequestGate = <T>(
  signal: AbortSignal,
  fn: (signal: AbortSignal) => Promise<T>,
) => Promise<T>;

const activeRequestGates = new Map<string, WarmupRequestGate>();

export function registerWarmupRequestGate(userID: string, gate: WarmupRequestGate): () => void {
  activeRequestGates.set(userID, gate);
  return () => {
    if (activeRequestGates.get(userID) === gate) {
      activeRequestGates.delete(userID);
    }
  };
}

export function getWarmupRequestGate(userID: string): WarmupRequestGate | undefined {
  return activeRequestGates.get(userID);
}

export function isConstrainedNetwork(
  nav: ConnectionNavigatorLike | undefined = typeof navigator !== 'undefined'
    ? (navigator as Navigator & ConnectionNavigatorLike)
    : undefined,
): boolean {
  const conn = nav?.connection;
  if (!conn) return false;
  if (conn.saveData === true) return true;
  if (conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g') return true;
  return false;
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { name?: unknown }).name === 'AbortError';
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    const err = new Error('Warmup aborted');
    err.name = 'AbortError';
    throw err;
  }
}

/**
 * Returns true when `queryClient` already holds a successful, non-invalidated
 * entry for `queryKey` or has an active non-invalidated fetch in flight so
 * warm-up never duplicates data the active App is already loading on frame 1.
 */
export function hasFreshCachedQuery(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
): boolean {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (!query || query.state.isInvalidated) return false;
  if (query.state.fetchStatus === 'fetching') return true;
  return query.state.status === 'success' && query.state.data !== undefined;
}
