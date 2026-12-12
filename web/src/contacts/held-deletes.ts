/*
 * Leftover readers from the held Contact delete, which Trash replaced: a
 * deleted Contact now goes to Trash at once, so nothing is held any more and
 * these always report no held Contacts and nothing off any count.
 *
 * They stay only because the sidebar, the Group list, search and the list
 * still read them. Remove the file together with those reads.
 */
import { useSyncExternalStore } from 'react';

const none: ReadonlySet<string> = new Set();
const zeroHeldCount = (_list: string) => 0;

export function subscribeHeldDeletes(_listener: () => void) {
  return () => {};
}

export function getHeldDeletes(): ReadonlySet<string> {
  return none;
}

/** The Contacts whose delete is waiting on its toast, to leave out of every list. */
export function useHeldDeletes() {
  return useSyncExternalStore(subscribeHeldDeletes, getHeldDeletes);
}

/** How many Contacts held deletes take off a list's count: list is 'book:<id>' or 'group:<id>'. */
export function useHeldCount() {
  return zeroHeldCount;
}
