import { useCallback, useRef, useState } from 'react';

/**
 * Tracks per-task in-flight toggle mutations with reference counting so rapid
 * or overlapping toggles disable only the affected task's controls until every
 * request for that task settles.
 */
export function usePendingTaskToggleIDs() {
  const countsRef = useRef<Map<string, number>>(new Map());
  const [pendingToggleTaskIDs, setPendingToggleTaskIDs] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const runWithPendingToggle = useCallback(
    async <T>(taskID: string, fn: () => Promise<T>): Promise<T> => {
      const prevCount = countsRef.current.get(taskID) ?? 0;
      countsRef.current.set(taskID, prevCount + 1);
      if (prevCount === 0) {
        setPendingToggleTaskIDs(new Set(countsRef.current.keys()));
      }
      try {
        return await fn();
      } finally {
        const nextCount = (countsRef.current.get(taskID) ?? 1) - 1;
        if (nextCount <= 0) {
          countsRef.current.delete(taskID);
          setPendingToggleTaskIDs(new Set(countsRef.current.keys()));
        } else {
          countsRef.current.set(taskID, nextCount);
        }
      }
    },
    [],
  );

  return { pendingToggleTaskIDs, runWithPendingToggle };
}
