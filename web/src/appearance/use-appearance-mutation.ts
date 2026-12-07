import {
  useMutation,
  useQuery,
  useQueryClient,
  type MutationOptions,
  type QueryClient,
} from '@tanstack/react-query';
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { themeIDs, type Appearance, type ModePref } from './theme';
import { applyAppearance, readAppliedAppearance } from './use-appearance';

export type { Appearance, ModePref } from './theme';

type Preferences = components['schemas']['Preferences'];
type PreferencePatchResult = {
  response: Response;
  data?: Preferences;
  error?: unknown;
};

export interface AppearanceMutationDeps {
  patchPreferences?: (input: {
    ifMatch?: string;
    body: Partial<Appearance>;
  }) => Promise<PreferencePatchResult>;
  apply?: (appearance: Appearance) => void;
  readApplied?: () => Appearance;
  onError?: (message: string) => void;
}

export interface AppearanceQueueSnapshot {
  readonly pending: Readonly<Partial<Appearance>>;
  readonly error: string | undefined;
}

interface UserAppearanceQueue {
  unsaved: Partial<Appearance>;
  error: string | undefined;
  lastConfirmed: Preferences | undefined;
  rollbackAppearance: Appearance | undefined;
  snapshot: AppearanceQueueSnapshot;
  listeners: Set<() => void>;
}

const CONFLICT_MESSAGE = 'Appearance changed in another session. Try again.';
const EMPTY_SNAPSHOT: AppearanceQueueSnapshot = Object.freeze({
  pending: Object.freeze({}),
  error: undefined,
});

const queues = new Map<string, UserAppearanceQueue>();

export function appearanceMutationKey(userID: string) {
  return ['settings', 'appearance', userID] as const;
}

export function appearanceMutationScope(userID: string) {
  return { id: appearanceMutationKey(userID).join(':') };
}

export function normalizeAppearance(
  prefs: Pick<Preferences, 'theme' | 'mode' | 'surface'>,
): Appearance {
  const theme: Appearance['theme'] = themeIDs.includes(prefs.theme)
    ? (prefs.theme as Appearance['theme'])
    : 'graphite';
  const mode: ModePref =
    prefs.mode === 'light' || prefs.mode === 'dark' ? prefs.mode : 'system';
  const surface: Appearance['surface'] =
    prefs.surface === 'hybrid' || prefs.surface === 'flat'
      ? prefs.surface
      : 'inset';
  return { theme, mode, surface };
}

function getOrCreateQueue(userID: string): UserAppearanceQueue {
  let queue = queues.get(userID);
  if (!queue) {
    queue = {
      unsaved: {},
      error: undefined,
      lastConfirmed: undefined,
      rollbackAppearance: undefined,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
    };
    queues.set(userID, queue);
  }
  return queue;
}

function maybePruneQueue(userID: string) {
  const queue = queues.get(userID);
  if (!queue) return;
  if (
    queue.listeners.size === 0
    && Object.keys(queue.unsaved).length === 0
    && queue.error === undefined
    && queue.lastConfirmed === undefined
    && queue.rollbackAppearance === undefined
  ) {
    queues.delete(userID);
  }
}

function publishQueue(queue: UserAppearanceQueue) {
  queue.snapshot = {
    pending: { ...queue.unsaved },
    error: queue.error,
  };
  for (const listener of [...queue.listeners]) {
    if (queue.listeners.has(listener)) listener();
  }
}

export function getAppearanceQueueSnapshot(userID: string): AppearanceQueueSnapshot {
  return queues.get(userID)?.snapshot ?? EMPTY_SNAPSHOT;
}

export function subscribeAppearanceQueue(userID: string, listener: () => void): () => void {
  const queue = getOrCreateQueue(userID);
  queue.listeners.add(listener);
  return () => {
    queue.listeners.delete(listener);
    maybePruneQueue(userID);
  };
}

export function resetAppearanceMutationStoreForTests() {
  queues.clear();
}

async function defaultPatchPreferences({
  ifMatch,
  body,
}: {
  ifMatch?: string;
  body: Partial<Appearance>;
}): Promise<PreferencePatchResult> {
  return apiClient.PATCH('/api/v1/me/preferences', {
    ...(ifMatch ? { params: { header: { 'If-Match': ifMatch } } } : {}),
    body,
  });
}

export function resolveChosenAppearance(
  prefs: Pick<Preferences, 'theme' | 'mode' | 'surface'> | undefined,
  pending: Readonly<Partial<Appearance>>,
  readApplied: () => Appearance = readAppliedAppearance,
): Appearance {
  const base = prefs ? normalizeAppearance(prefs) : readApplied();
  return { ...base, ...pending };
}

export function queueAppearancePick(
  queryClient: QueryClient,
  userID: string,
  patch: Partial<Appearance>,
  mutate: () => void,
  deps?: Pick<AppearanceMutationDeps, 'apply' | 'readApplied'>,
) {
  const apply = deps?.apply ?? applyAppearance;
  const readApplied = deps?.readApplied ?? readAppliedAppearance;
  const { queryKey } = preferencesQuery(userID);
  const queue = getOrCreateQueue(userID);
  const prefs = queryClient.getQueryData<Preferences>(queryKey);
  const base = prefs ? normalizeAppearance(prefs) : readApplied();

  if (Object.keys(queue.unsaved).length === 0) {
    queue.rollbackAppearance = base;
  }
  const next: Appearance = { ...base, ...queue.unsaved, ...patch };
  queue.unsaved = { ...queue.unsaved, ...patch };
  queue.error = undefined;
  publishQueue(queue);
  apply(next);
  void queryClient.cancelQueries({ queryKey });
  mutate();
}

export function createAppearanceMutationOptions(
  queryClient: QueryClient,
  userID: string,
  deps?: AppearanceMutationDeps,
): MutationOptions<Preferences | undefined, Error, void> {
  const patchPreferences = deps?.patchPreferences ?? defaultPatchPreferences;
  const apply = deps?.apply ?? applyAppearance;
  const { queryKey } = preferencesQuery(userID);
  const mutationKey = appearanceMutationKey(userID);
  const scope = appearanceMutationScope(userID);

  return {
    mutationKey,
    scope,
    mutationFn: async () => {
      const queue = getOrCreateQueue(userID);
      const body: Partial<Appearance> = { ...queue.unsaved };
      const keys = Object.keys(body) as (keyof Appearance)[];
      if (keys.length === 0) {
        return queryClient.getQueryData<Preferences>(queryKey);
      }

      const cached = queryClient.getQueryData<Preferences>(queryKey);
      const ifMatch = cached?.etag ?? queue.lastConfirmed?.etag;
      await queryClient.cancelQueries({ queryKey });

      const result = await patchPreferences({ ifMatch, body });
      if (result.response.status === 412) {
        await queryClient.invalidateQueries({ queryKey });
        throw new Error(CONFLICT_MESSAGE);
      }
      const preferences = requireData(result);
      queue.lastConfirmed = preferences;

      for (const key of keys) {
        if (queue.unsaved[key] === body[key]) {
          delete queue.unsaved[key];
        }
      }
      publishQueue(queue);

      await queryClient.cancelQueries({ queryKey });
      // Keep any newer optimistic choices made while this save was in flight
      // so the shell's preference effect does not flash an older value.
      const nextCached =
        Object.keys(queue.unsaved).length > 0
          ? { ...preferences, ...queue.unsaved }
          : preferences;
      queryClient.setQueryData(queryKey, nextCached);
      return preferences;
    },
    onError(error) {
      const queue = getOrCreateQueue(userID);
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'Could not save appearance. Try again.';
      queue.unsaved = {};
      queue.error = message;
      if (queue.lastConfirmed) {
        queryClient.setQueryData(queryKey, queue.lastConfirmed);
      }
      publishQueue(queue);
      void queryClient.invalidateQueries({ queryKey });
      deps?.onError?.(message);
    },
    onSettled() {
      const queue = queues.get(userID);
      if (
        queryClient.isMutating({ mutationKey }) > 1
        || (queue && Object.keys(queue.unsaved).length > 0)
      ) {
        return;
      }
      const latest = queryClient.getQueryData<Preferences>(queryKey);
      const settled = latest
        ? normalizeAppearance(latest)
        : queue?.rollbackAppearance;
      if (settled) {
        apply(settled);
      }
      if (queue) {
        queue.lastConfirmed = undefined;
        queue.rollbackAppearance = undefined;
      }
      maybePruneQueue(userID);
    },
  };
}

export function useAppearanceMutation(
  userID: string,
  options?: { onError?: (message: string) => void },
) {
  const queryClient = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const onErrorRef = useRef(options?.onError);
  onErrorRef.current = options?.onError;

  const subscribe = useCallback(
    (listener: () => void) => subscribeAppearanceQueue(userID, listener),
    [userID],
  );
  const getSnapshot = useCallback(
    () => getAppearanceQueueSnapshot(userID),
    [userID],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const { mutate, isPending } = useMutation(
    createAppearanceMutationOptions(queryClient, userID, {
      onError: (message) => onErrorRef.current?.(message),
    }),
  );

  const pick = useCallback(
    (patch: Partial<Appearance>) => {
      queueAppearancePick(queryClient, userID, patch, () => mutate());
    },
    [mutate, queryClient, userID],
  );

  const appearance = resolveChosenAppearance(prefs, snapshot.pending);

  return {
    appearance,
    pick,
    error: snapshot.error,
    isPending,
  };
}
