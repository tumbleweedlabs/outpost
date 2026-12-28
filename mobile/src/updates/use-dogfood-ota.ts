import { useCallback, useSyncExternalStore } from 'react';

import type { DogfoodOtaController, DogfoodOtaSnapshot } from './dogfood-ota-controller';

/**
 * Subscribes a React component to a `DogfoodOtaController`'s immutable snapshot
 * via `useSyncExternalStore`. Returns `null` when no controller is mounted.
 */
export function useDogfoodOtaSnapshot(
  controller: DogfoodOtaController | null | undefined,
): DogfoodOtaSnapshot | null {
  const subscribe = useCallback(
    (listener: () => void) => (controller ? controller.subscribe(listener) : () => undefined),
    [controller],
  );
  const getSnapshot = useCallback(
    () => (controller ? controller.getSnapshot() : null),
    [controller],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
