import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { requireData } from '../api/result';
import { LATEST_SEQ_HEADER, parseLatestSeq } from './events';

export interface DriveQuerySeqTarget {
  readonly client: QueryClient;
  readonly queryKey: QueryKey;
  readonly isNextPage?: boolean;
  readonly signal?: AbortSignal;
}

type DriveQuerySeqListener = (queryKey: QueryKey, observedSeq: bigint) => void;

interface ClientDriveSeqState {
  readonly byQueryHash: Map<string, bigint>;
  readonly listeners: Set<DriveQuerySeqListener>;
}

const clientStates = new WeakMap<QueryClient, ClientDriveSeqState>();

function getClientState(client: QueryClient): ClientDriveSeqState {
  let state = clientStates.get(client);
  if (state) return state;
  state = {
    byQueryHash: new Map(),
    listeners: new Set(),
  };
  clientStates.set(client, state);
  client.getQueryCache().subscribe((event) => {
    if (event.type === 'removed') {
      state!.byQueryHash.delete(event.query.queryHash);
    }
  });
  return state;
}

/**
 * Records the Workspace change sequence observed by a Drive query response.
 * For paginated queries, page 1 establishes the baseline sequence and later
 * pages retain the minimum sequence across loaded pages so a stale page 1 is
 * never masked by a newer page 2.
 */
export function recordDriveQuerySeqValue(
  client: QueryClient,
  queryKey: QueryKey,
  seq: bigint,
  options?: { isNextPage?: boolean; signal?: AbortSignal },
): void {
  if (options?.signal?.aborted) return;
  const state = getClientState(client);
  const hash = hashKey(queryKey);
  let effectiveSeq: bigint;
  if (options?.isNextPage) {
    const existing = state.byQueryHash.get(hash);
    if (existing === undefined || seq >= existing) return;
    effectiveSeq = seq;
    state.byQueryHash.set(hash, effectiveSeq);
  } else {
    effectiveSeq = seq;
    state.byQueryHash.set(hash, seq);
  }
  for (const listener of [...state.listeners]) {
    if (state.listeners.has(listener)) {
      listener(queryKey, effectiveSeq);
    }
  }
}

export function recordDriveQuerySeq(
  response: Response,
  target: DriveQuerySeqTarget,
): void {
  const seq = parseLatestSeq(response.headers.get(LATEST_SEQ_HEADER));
  if (seq === undefined) return;
  recordDriveQuerySeqValue(target.client, target.queryKey, seq, {
    isNextPage: target.isNextPage,
    signal: target.signal,
  });
}

export function requireDriveData<T>(
  result: { response: Response; error?: unknown; data?: T },
  target?: DriveQuerySeqTarget,
): T {
  const data = requireData(result);
  if (target) {
    recordDriveQuerySeq(result.response, target);
  }
  return data;
}

export function getDriveQuerySeq(client: QueryClient, queryHash: string): bigint | undefined {
  return clientStates.get(client)?.byQueryHash.get(queryHash);
}

export function subscribeDriveQuerySeq(
  client: QueryClient,
  listener: DriveQuerySeqListener,
): () => void {
  const state = getClientState(client);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}
