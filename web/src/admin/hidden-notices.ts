/*
 * Notices hidden "until the next sign-in": kept in sessionStorage (and in
 * memory when storage is unavailable), and cleared by forgetHiddenNotices on
 * sign-in and sign-out.
 */
import { useSyncExternalStore } from 'react';

const hiddenPrefix = 'outpost.notice-hidden.';
const listeners = new Set<() => void>();
const memoryHidden = new Set<string>();

function readHidden(key: string) {
  try {
    return sessionStorage.getItem(hiddenPrefix + key) === '1';
  } catch {
    return false;
  }
}

export function hideNotice(key: string) {
  try {
    sessionStorage.setItem(hiddenPrefix + key, '1');
  } catch {
    // Without storage it stays hidden until the page reloads.
  }
  memoryHidden.add(key);
  listeners.forEach((listener) => listener());
}

/** Brings hidden notices back; called on sign-in and sign-out. */
export function forgetHiddenNotices() {
  memoryHidden.clear();
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(hiddenPrefix)) sessionStorage.removeItem(key);
    }
  } catch {
    // Nothing stored.
  }
}

export function useHiddenNotice(key: string) {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => memoryHidden.has(key) || readHidden(key),
  );
}
