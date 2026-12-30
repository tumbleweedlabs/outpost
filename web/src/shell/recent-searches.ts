import { useSyncExternalStore } from 'react';
import { isPersistentBrowserStorageAllowed, workspaceSessionHost } from '../session/host';
import { isSearchPillar, type SearchPillar } from './search-entries';

export const MAX_RECENT_SEARCHES = 6;
const MAX_QUERY_LENGTH = 256;

export interface RecentSearchEntry {
  query: string;
  scope?: SearchPillar;
}

export function recentSearchesStorageKey(userID: string): string {
  return `outpost.search.recent.${userID}`;
}

function entryKey(query: string, scope?: SearchPillar): string {
  return `${scope ?? ''}\0${query.toLowerCase()}`;
}

function cleanQuery(raw: string): string {
  const trimmed = raw.trim().slice(0, MAX_QUERY_LENGTH);
  if (!trimmed || trimmed.startsWith('>')) return '';
  return trimmed;
}

export function normalizeRecentSearches(raw: unknown): RecentSearchEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RecentSearchEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as { query?: unknown; scope?: unknown };
    if (typeof candidate.query !== 'string') continue;
    const query = cleanQuery(candidate.query);
    if (!query) continue;
    const scope = isSearchPillar(candidate.scope) ? candidate.scope : undefined;
    const key = entryKey(query, scope);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(scope ? { query, scope } : { query });
    if (out.length >= MAX_RECENT_SEARCHES) break;
  }
  return out;
}

export function addRecentSearchEntry(
  entries: readonly RecentSearchEntry[],
  rawQuery: string,
  scope?: SearchPillar,
): RecentSearchEntry[] {
  const query = cleanQuery(rawQuery);
  if (!query) return [...entries];
  const validScope = isSearchPillar(scope) ? scope : undefined;
  const targetKey = entryKey(query, validScope);
  const next: RecentSearchEntry = validScope ? { query, scope: validScope } : { query };
  return [
    next,
    ...entries.filter((entry) => entryKey(entry.query, entry.scope) !== targetKey),
  ].slice(0, MAX_RECENT_SEARCHES);
}

export function removeRecentSearchEntry(
  entries: readonly RecentSearchEntry[],
  query: string,
  scope?: SearchPillar,
): RecentSearchEntry[] {
  const targetKey = entryKey(query.trim(), scope);
  return entries.filter((entry) => entryKey(entry.query, entry.scope) !== targetKey);
}

const listeners = new Map<string, Set<() => void>>();
const cache = new Map<string, { raw: string | null; entries: RecentSearchEntry[] }>();
const memoryEntries = new Map<string, RecentSearchEntry[]>();
const EMPTY: RecentSearchEntry[] = [];

function notify(userID: string) {
  listeners.get(userID)?.forEach((listener) => listener());
}

workspaceSessionHost.registerStorageParticipant({
  clearMemory(userID) {
    cache.delete(recentSearchesStorageKey(userID));
    memoryEntries.delete(userID);
    notify(userID);
  },
});

export function readRecentSearches(userID: string): RecentSearchEntry[] {
  if (!isPersistentBrowserStorageAllowed(userID)) {
    return memoryEntries.get(userID) ?? EMPTY;
  }
  if (typeof localStorage === 'undefined') return EMPTY;
  const key = recentSearchesStorageKey(userID);
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return EMPTY;
  }
  const cached = cache.get(key);
  if (cached && cached.raw === raw) return cached.entries;
  let entries: RecentSearchEntry[] = EMPTY;
  if (raw) {
    try {
      entries = normalizeRecentSearches(JSON.parse(raw));
    } catch {
      entries = EMPTY;
    }
  }
  cache.set(key, { raw, entries });
  return entries;
}

function writeRecentSearches(userID: string, entries: RecentSearchEntry[]) {
  if (!isPersistentBrowserStorageAllowed(userID)) {
    if (entries.length) memoryEntries.set(userID, entries);
    else memoryEntries.delete(userID);
    notify(userID);
    return;
  }
  if (typeof localStorage === 'undefined') return;
  const key = recentSearchesStorageKey(userID);
  const raw = entries.length ? JSON.stringify(entries) : null;
  try {
    if (raw) localStorage.setItem(key, raw);
    else localStorage.removeItem(key);
  } catch {
    // Ignore quota/storage errors.
  }
  cache.set(key, { raw, entries });
  notify(userID);
}

export function recordRecentSearch(userID: string, query: string, scope?: SearchPillar) {
  const current = readRecentSearches(userID);
  const next = addRecentSearchEntry(current, query, scope);
  if (
    next.length === current.length &&
    next.every((item, i) => item.query === current[i]?.query && item.scope === current[i]?.scope)
  ) {
    return;
  }
  writeRecentSearches(userID, next);
}

export function clearRecentSearches(userID: string) {
  writeRecentSearches(userID, EMPTY);
}

export function useRecentSearches(userID: string): RecentSearchEntry[] {
  return useSyncExternalStore(
    (onStoreChange) => {
      let set = listeners.get(userID);
      if (!set) {
        set = new Set();
        listeners.set(userID, set);
      }
      set.add(onStoreChange);
      const storageKey = recentSearchesStorageKey(userID);
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === storageKey) {
          cache.delete(storageKey);
          onStoreChange();
        }
      };
      window.addEventListener('storage', onStorage);
      return () => {
        set?.delete(onStoreChange);
        if (set?.size === 0) listeners.delete(userID);
        window.removeEventListener('storage', onStorage);
      };
    },
    () => readRecentSearches(userID),
    () => EMPTY,
  );
}
