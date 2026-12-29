import { useEffect, useRef, type RefObject } from 'react';

/**
 * Focuses an element via effect when `enabled` is true (default), replacing
 * the JSX `autoFocus` attribute while preserving keyboard and dialog focus.
 */
export function useAutoFocus<T extends HTMLElement>(
  enabled = true,
  existingRef?: RefObject<T | null>,
): RefObject<T | null> {
  const internalRef = useRef<T | null>(null);
  const ref = existingRef ?? internalRef;

  useEffect(() => {
    if (!enabled) return;
    ref.current?.focus();
  }, [enabled, ref]);

  return ref;
}
