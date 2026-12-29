import { useCallback, useEffect, useRef, useState } from 'react';
import { APIError } from '../api/result';
import type { components } from '../api/schema';

type TrashImpact = components['schemas']['TrashImpact'];

export type TrashImpactPreflightOutcome =
  | { readonly kind: 'proceed' }
  | { readonly kind: 'confirm'; readonly impact?: TrashImpact }
  | { readonly kind: 'abort'; readonly status: number; readonly message: string };

/**
 * Classifies the `POST /api/v1/drive/trash/impact` preflight check shared by
 * Drive and Notes before moving items to Trash.
 */
export async function runTrashImpactPreflight(
  fetchImpact: () => Promise<TrashImpact>,
): Promise<TrashImpactPreflightOutcome> {
  try {
    const impact = await fetchImpact();
    if (impact.active_share_count > 0) {
      return { kind: 'confirm', impact };
    }
    return { kind: 'proceed' };
  } catch (error) {
    const status =
      error instanceof APIError
        ? error.status
        : typeof (error as { status?: unknown })?.status === 'number'
          ? (error as { status: number }).status
          : undefined;
    if (status === 404 || status === 422) {
      const message = error instanceof Error ? error.message : 'Item cannot be moved to Trash.';
      return { kind: 'abort', status, message };
    }
    // Degrade gracefully when the preflight impact check is temporarily unavailable.
    return { kind: 'confirm', impact: undefined };
  }
}

export interface ResolvableTrashWarning {
  readonly resolve?: (trashed: boolean) => void;
}

/**
 * Pure FIFO queue helpers for Share Link trash confirmations so rapid swipes on
 * multiple shared items queue cleanly instead of cancelling each other.
 */
export function enqueueTrashWarning<T extends ResolvableTrashWarning>(
  queue: readonly T[],
  entry: T,
): readonly T[] {
  return [...queue, entry];
}

export function shiftTrashWarning<T extends ResolvableTrashWarning>(
  queue: readonly T[],
  settleHeadAsFalse: boolean,
): { readonly head: T | undefined; readonly rest: readonly T[] } {
  const [head, ...rest] = queue;
  if (settleHeadAsFalse) {
    head?.resolve?.(false);
  }
  return { head, rest };
}

export function clearTrashWarnings<T extends ResolvableTrashWarning>(
  queue: readonly T[],
): readonly T[] {
  for (const entry of queue) {
    entry.resolve?.(false);
  }
  return [];
}

/**
 * Manages a FIFO queue of Share Link trash confirmation dialogs and settles any
 * remaining entries with `false` on unmount so pending callers never hang.
 */
export function useTrashWarningQueue<T extends ResolvableTrashWarning>() {
  const [queue, setQueue] = useState<readonly T[]>([]);
  const queueRef = useRef(queue);
  queueRef.current = queue;

  const enqueue = useCallback((entry: T) => {
    const next = enqueueTrashWarning(queueRef.current, entry);
    queueRef.current = next;
    setQueue(next);
  }, []);

  const shift = useCallback((settleHeadAsFalse: boolean): T | undefined => {
    const { head, rest } = shiftTrashWarning(queueRef.current, settleHeadAsFalse);
    queueRef.current = rest;
    setQueue(rest);
    return head;
  }, []);

  const clear = useCallback(() => {
    if (queueRef.current.length === 0) return;
    const cleared = clearTrashWarnings(queueRef.current);
    queueRef.current = cleared;
    setQueue(cleared);
  }, []);

  useEffect(
    () => () => {
      clearTrashWarnings(queueRef.current);
      queueRef.current = [];
    },
    [],
  );

  return {
    head: queue[0],
    queue,
    enqueue,
    shift,
    clear,
  };
}
