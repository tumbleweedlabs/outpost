import { useCallback, useEffect, useRef, useState, type Ref } from 'react';

/**
 * Returns a callback ref that attaches a bubbling DOM `keydown` listener for
 * composite keyboard navigation or shortcuts originating from focusable
 * descendants of a semantic container (`<ul>`, `<form>`, dialog body, etc.).
 *
 * Listens on `node.ownerDocument` rather than `node` itself so React's
 * root-delegated `onKeyDown` handlers on inner controls (inputs, popovers,
 * menus) always run first and can call `event.preventDefault()` to claim the
 * key before the container handler runs.
 */
export function useContainerKeyDown<T extends HTMLElement>(
  handler: ((event: KeyboardEvent, container: T) => void) | undefined,
  existingRef?: Ref<T>,
): (node: T | null) => void {
  const [node, setNode] = useState<T | null>(null);
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  }, [handler]);
  const forwardedRef = useRef(existingRef);
  useEffect(() => {
    forwardedRef.current = existingRef;
  }, [existingRef]);

  const setRef = useCallback((el: T | null) => {
    setNode(el);
    const target = forwardedRef.current;
    if (typeof target === 'function') target(el);
    else if (target) target.current = el;
  }, []);

  const active = Boolean(handler);
  useEffect(() => {
    if (!node || !active) return;
    const target: EventTarget = node.ownerDocument ?? node;
    const listener = (event: Event) => {
      if (!(event instanceof KeyboardEvent)) return;
      if (event.defaultPrevented) return;
      if (target !== node && (!(event.target instanceof Node) || !node.contains(event.target))) {
        return;
      }
      latest.current?.(event, node);
    };
    target.addEventListener('keydown', listener);
    return () => target.removeEventListener('keydown', listener);
  }, [node, active]);

  return setRef;
}
