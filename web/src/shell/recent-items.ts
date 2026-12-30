import { useSyncExternalStore } from 'react';
import { isPersistentBrowserStorageAllowed, workspaceSessionHost } from '../session/host';

export const MAX_RECENT_ITEMS = 15;
const MAX_ID_LENGTH = 256;
const MAX_TITLE_LENGTH = 256;
const MAX_SUBTITLE_LENGTH = 256;
const MAX_TASK_REF_LENGTH = 32;

export const RECENT_ITEM_KINDS = ['email', 'event', 'note', 'file', 'contact', 'task'] as const;
export type RecentItemKind = (typeof RECENT_ITEM_KINDS)[number];

const KIND_SET = new Set<string>(RECENT_ITEM_KINDS);

export interface RecentItem {
  kind: RecentItemKind;
  id: string;
  title: string;
  subtitle?: string;
  taskRef?: string;
  openedAt: number;
}

export interface RecentItemInput {
  kind: RecentItemKind;
  id: string;
  title: string;
  subtitle?: string;
  taskRef?: string;
  openedAt?: number;
}

export function isRecentItemKind(value: unknown): value is RecentItemKind {
  return typeof value === 'string' && KIND_SET.has(value);
}

export function recentItemsStorageKey(userID: string): string {
  return `outpost.recent.items.${userID}`;
}

function itemKey(kind: RecentItemKind, id: string): string {
  return `${kind}\0${id}`;
}

function cleanText(raw: unknown, maxLength: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLength);
}

function cleanTimestamp(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

function buildEntry(input: {
  kind?: unknown;
  id?: unknown;
  title?: unknown;
  subtitle?: unknown;
  taskRef?: unknown;
  openedAt?: unknown;
}): RecentItem | null {
  if (!isRecentItemKind(input.kind)) return null;
  const id = cleanText(input.id, MAX_ID_LENGTH);
  const title = cleanText(input.title, MAX_TITLE_LENGTH);
  if (!id || !title) return null;
  const subtitle = cleanText(input.subtitle, MAX_SUBTITLE_LENGTH);
  const taskRef = cleanText(input.taskRef, MAX_TASK_REF_LENGTH);
  const openedAt = cleanTimestamp(input.openedAt);
  return {
    kind: input.kind,
    id,
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(taskRef ? { taskRef } : {}),
    openedAt,
  };
}

export function normalizeRecentItems(raw: unknown): RecentItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RecentItem[] = [];
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== 'object') continue;
    const entry = buildEntry(candidate as Record<string, unknown>);
    if (!entry) continue;
    const key = itemKey(entry.kind, entry.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= MAX_RECENT_ITEMS) break;
  }
  return out;
}

export function addRecentItemEntry(
  entries: readonly RecentItem[],
  input: RecentItemInput,
): RecentItem[] {
  const entry = buildEntry({
    ...input,
    openedAt: input.openedAt ?? Date.now(),
  });
  if (!entry) return [...entries];
  const targetKey = itemKey(entry.kind, entry.id);
  return [
    entry,
    ...entries.filter((existing) => itemKey(existing.kind, existing.id) !== targetKey),
  ].slice(0, MAX_RECENT_ITEMS);
}

function normalizeTaskRef(raw: string): string | null {
  const match = /^t-0*([1-9]\d*)$/i.exec(raw.trim());
  if (!match) return null;
  return `T-${match[1]}`;
}

export function removeRecentItemEntry(
  entries: readonly RecentItem[],
  kind: RecentItemKind,
  id: string,
): RecentItem[] {
  const trimmed = id.trim();
  const targetKey = itemKey(kind, trimmed);
  const targetTaskRef = kind === 'task' ? normalizeTaskRef(trimmed) : null;
  return entries.filter((entry) => {
    if (itemKey(entry.kind, entry.id) === targetKey) return false;
    if (
      targetTaskRef &&
      entry.kind === 'task' &&
      entry.taskRef &&
      normalizeTaskRef(entry.taskRef) === targetTaskRef
    ) {
      return false;
    }
    return true;
  });
}

const listeners = new Map<string, Set<() => void>>();
const cache = new Map<string, { raw: string | null; entries: RecentItem[] }>();
const memoryEntries = new Map<string, RecentItem[]>();
const EMPTY: RecentItem[] = [];

function notify(userID: string) {
  listeners.get(userID)?.forEach((listener) => listener());
}

workspaceSessionHost.registerStorageParticipant({
  clearMemory(userID) {
    cache.delete(recentItemsStorageKey(userID));
    memoryEntries.delete(userID);
    notify(userID);
  },
});

export function readRecentItems(userID: string): RecentItem[] {
  if (!userID) return EMPTY;
  if (!isPersistentBrowserStorageAllowed(userID)) {
    return memoryEntries.get(userID) ?? EMPTY;
  }
  if (typeof localStorage === 'undefined') return EMPTY;
  const key = recentItemsStorageKey(userID);
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return EMPTY;
  }
  const cached = cache.get(key);
  if (cached && cached.raw === raw) return cached.entries;
  let entries: RecentItem[] = EMPTY;
  if (raw) {
    try {
      entries = normalizeRecentItems(JSON.parse(raw));
    } catch {
      entries = EMPTY;
    }
  }
  cache.set(key, { raw, entries });
  return entries;
}

function writeRecentItems(userID: string, entries: RecentItem[]) {
  if (!userID) return;
  if (!isPersistentBrowserStorageAllowed(userID)) {
    if (entries.length) memoryEntries.set(userID, entries);
    else memoryEntries.delete(userID);
    notify(userID);
    return;
  }
  if (typeof localStorage === 'undefined') return;
  const key = recentItemsStorageKey(userID);
  const raw = entries.length ? JSON.stringify(entries) : null;
  try {
    if (raw) localStorage.setItem(key, raw);
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage quota or private-mode errors.
  }
  cache.set(key, { raw, entries });
  notify(userID);
}

export function recordRecentItem(userID: string, input: RecentItemInput): void {
  if (!userID) return;
  const current = readRecentItems(userID);
  const next = addRecentItemEntry(current, input);
  if (
    next.length === current.length &&
    next[0]?.kind === current[0]?.kind &&
    next[0]?.id === current[0]?.id &&
    next[0]?.title === current[0]?.title &&
    next[0]?.subtitle === current[0]?.subtitle &&
    next[0]?.taskRef === current[0]?.taskRef
  ) {
    return;
  }
  writeRecentItems(userID, next);
}

export function removeRecentItem(userID: string, kind: RecentItemKind, id: string): void {
  if (!userID) return;
  const current = readRecentItems(userID);
  const next = removeRecentItemEntry(current, kind, id);
  if (next.length === current.length) return;
  writeRecentItems(userID, next);
}

export function clearRecentItems(userID: string): void {
  if (!userID) return;
  writeRecentItems(userID, EMPTY);
}

export function useRecentItems(userID: string): RecentItem[] {
  return useSyncExternalStore(
    (onStoreChange) => {
      if (!userID) return () => {};
      let set = listeners.get(userID);
      if (!set) {
        set = new Set();
        listeners.set(userID, set);
      }
      set.add(onStoreChange);
      const storageKey = recentItemsStorageKey(userID);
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
    () => readRecentItems(userID),
    () => EMPTY,
  );
}
